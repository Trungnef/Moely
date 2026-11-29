// electron/utils/systemCertificates.ts
//
// Node's TLS trusts the operating system's certificate store too.
// Ported from upstream c1b49060 + 3e3b5155 (#759), with a fallback for the
// Node 20 this fork's Electron 33 ships.
//
// WHY: Node ships its own copy of Mozilla's root list and, unlike Chromium,
// never reads the OS store. Antivirus "HTTPS scanning" (Kaspersky, ESET,
// Avast, Bitdefender…) and corporate TLS inspection (Zscaler, Netskope…)
// re-sign every connection with a root they install only in the Windows
// certificate store or the macOS keychain. Chromium accepts it, so the
// renderer kept working, while every main-process socket — the transcription
// websockets (`ws`), Deepgram, Soniox, the REST/axios providers, Node `fetch`
// for the LLMs, gRPC for Google — failed with UNABLE_TO_VERIFY_LEAF_SIGNATURE /
// SELF_SIGNED_CERT_IN_CHAIN until the user turned their antivirus off.
//
// WHAT: add the OS store's roots to the CA list Node uses for every
// connection that does not pass its own `ca`. Connections that pin their own
// `ca` are untouched.
//   - Node 22.19+/24 (a later Electron): `tls.getCACertificates('system')` +
//     `tls.setDefaultCACertificates`, exactly as upstream.
//   - Node 20 (Electron 33, this fork): those APIs do not exist. The roots are
//     read from the OS (Windows: Cert:\CurrentUser\Root and
//     Cert:\LocalMachine\Root through PowerShell; macOS: the System keychain
//     through `security`) and added to every secure context Node creates
//     without its own `ca`, by wrapping `tls.createSecureContext` (which
//     tls.connect, https, `ws`, undici/fetch and gRPC all go through).
//
// ONLY USABLE ROOTS (upstream 3e3b5155, #759): the store returns more than
// roots. Windows adds its "Intermediate Certification Authorities"
// (cross-signatures, issuing CAs) and certificates that expired years ago.
// BoringSSL/OpenSSL treat every entry in the CA list as a trusted issuer and
// can pick an expired twin of a certificate the server sends (an old
// cross-signature has the same name and key) over the valid one, failing the
// handshake with CERT_HAS_EXPIRED. Only self-signed certificates that have not
// expired are added; an antivirus or corporate root is one, and a chain can
// only end at one.
//
// SCOPE: per thread. main.ts calls it at startup (non-blocking on Node 20:
// the store is read in the background, before any meeting connects), and each
// worker that can download models calls it with `{ blocking: true }` at the
// top of its entry file.
//
// ESCAPE HATCH: NATIVELY_SYSTEM_CA=0 keeps Node's bundled list only.

import * as nodeTls from 'tls';
import { X509Certificate } from 'crypto';
import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

type CaApi = {
  getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => string[];
  setDefaultCACertificates?: (certs: ReadonlyArray<string | Buffer>) => void;
};

export interface SystemCertificateDeps {
  tls?: CaApi;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  /**
   * Node 20 fallback only: read the OS store synchronously (worker threads,
   * which download a model right after start). The main process leaves this
   * off so startup is not held up by the store read.
   */
  blocking?: boolean;
}

export interface SystemCertificateResult {
  /** True when the default CA list now includes the system certificates. */
  applied: boolean;
  /** Certificates read from the OS store. */
  systemCount: number;
  /** Of those, how many were not already in the default list. */
  addedCount: number;
  /** Node 20 fallback started reading the store in the background. */
  pending?: boolean;
  reason?: 'disabled' | 'unsupported' | 'read-failed' | 'nothing-new' | 'set-failed';
}

function pemKey(pem: string): string {
  return pem.replace(/\s+/g, '');
}

function isUsableRoot(pem: string, now: number): boolean {
  try {
    const cert = new X509Certificate(pem);
    // validToDate only exists from Node 22.10; validTo is a date string.
    const validTo = (cert as any).validToDate instanceof Date
      ? (cert as any).validToDate.getTime()
      : new Date(cert.validTo).getTime();
    return cert.subject === cert.issuer && Number.isFinite(validTo) && validTo > now;
  } catch {
    return false;
  }
}

/** System PEMs that are usable roots and not already among `defaults`. */
function selectAdditions(defaults: string[], system: string[], now: number): string[] {
  const known = new Set(defaults.map(pemKey));
  return system.filter((pem) => {
    const key = pemKey(pem);
    if (known.has(key) || !isUsableRoot(pem, now)) return false;
    known.add(key);
    return true;
  });
}

export function trustSystemCertificates(deps: SystemCertificateDeps = {}): SystemCertificateResult {
  const tls: CaApi = deps.tls ?? (nodeTls as unknown as CaApi);
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((message: string) => console.log(message));

  if (env.NATIVELY_SYSTEM_CA === '0') {
    return { applied: false, systemCount: 0, addedCount: 0, reason: 'disabled' };
  }
  if (typeof tls.getCACertificates !== 'function' || typeof tls.setDefaultCACertificates !== 'function') {
    // Node 20: no system-store API. Only the real tls module can be wrapped;
    // an injected test double without the API just reports unsupported.
    if (deps.tls) return { applied: false, systemCount: 0, addedCount: 0, reason: 'unsupported' };
    return trustSystemCertificatesLegacy(log, !!deps.blocking);
  }

  let defaults: string[];
  let system: string[];
  try {
    defaults = tls.getCACertificates('default');
    system = tls.getCACertificates('system');
  } catch (err) {
    log(`[SystemCA] Could not read the system certificate store: ${(err as Error)?.message ?? err}`);
    return { applied: false, systemCount: 0, addedCount: 0, reason: 'read-failed' };
  }

  const added = selectAdditions(defaults, system, Date.now());
  if (added.length === 0) {
    return { applied: false, systemCount: system.length, addedCount: 0, reason: 'nothing-new' };
  }

  try {
    tls.setDefaultCACertificates([...defaults, ...added]);
  } catch (err) {
    log(`[SystemCA] Could not apply the system certificates: ${(err as Error)?.message ?? err}`);
    return { applied: false, systemCount: system.length, addedCount: 0, reason: 'set-failed' };
  }
  log(`[SystemCA] Trusting ${added.length} certificate(s) from the system store (${system.length} read)`);
  return { applied: true, systemCount: system.length, addedCount: added.length };
}

// ── Node 20 fallback ────────────────────────────────────────────────────────

const WINDOWS_ROOTS_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue';" +
  "Get-ChildItem -Path Cert:\\CurrentUser\\Root, Cert:\\LocalMachine\\Root | " +
  "ForEach-Object { [Convert]::ToBase64String($_.RawData) }";

const MAC_KEYCHAINS = ['/Library/Keychains/System.keychain'];

const READ_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 16 * 1024 * 1024;

/** The command that lists the OS roots, or null where there is none. */
function storeCommand(): { file: string; args: string[] } | null {
  if (process.platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_ROOTS_SCRIPT],
    };
  }
  if (process.platform === 'darwin') {
    return { file: '/usr/bin/security', args: ['find-certificate', '-a', '-p', ...MAC_KEYCHAINS] };
  }
  return null;
}

/** Windows prints one base64 DER per line; macOS prints PEM blocks. */
function parseStoreOutput(stdout: string): string[] {
  if (process.platform === 'win32') {
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[A-Za-z0-9+/=]{64,}$/.test(line))
      .map((b64) => `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`);
  }
  return stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)?.map((p) => `${p}\n`) ?? [];
}

let legacyExtraCas: string[] = [];
let legacyPatched = false;

function installLegacyCas(additions: string[]): void {
  legacyExtraCas = additions;
  if (legacyPatched) return;
  legacyPatched = true;
  const tlsModule = nodeTls as any;
  const original = tlsModule.createSecureContext;
  tlsModule.createSecureContext = function patchedCreateSecureContext(options?: nodeTls.SecureContextOptions, ...rest: unknown[]) {
    const ctx = original.call(this, options, ...rest);
    // A caller that passes its own `ca` pins it; leave that list alone.
    if (!options || !options.ca) {
      for (const pem of legacyExtraCas) {
        try {
          ctx.context.addCACert(pem);
        } catch {
          // One unparsable certificate must not break the connection.
        }
      }
    }
    return ctx;
  };
}

function applyLegacy(system: string[], log: (message: string) => void): SystemCertificateResult {
  const added = selectAdditions([...nodeTls.rootCertificates], system, Date.now());
  if (added.length === 0) {
    return { applied: false, systemCount: system.length, addedCount: 0, reason: 'nothing-new' };
  }
  try {
    installLegacyCas(added);
  } catch (err) {
    log(`[SystemCA] Could not apply the system certificates: ${(err as Error)?.message ?? err}`);
    return { applied: false, systemCount: system.length, addedCount: 0, reason: 'set-failed' };
  }
  log(`[SystemCA] Trusting ${added.length} certificate(s) from the system store (${system.length} read)`);
  return { applied: true, systemCount: system.length, addedCount: added.length };
}

// The main process shares what it read with the worker threads it starts
// later (they inherit process.env), so each worker does not spend another
// ~1 s starting PowerShell. Public certificates only; every entry is still
// checked as a usable root before it is trusted.
const SHARED_FILE_ENV = 'NATIVELY_SYSTEM_CA_FILE';

function shareWithWorkers(system: string[]): void {
  try {
    const file = path.join(os.tmpdir(), `natively-system-ca-${process.pid}.pem`);
    fs.writeFileSync(file, system.join(''), { encoding: 'utf8', mode: 0o600 });
    process.env[SHARED_FILE_ENV] = file;
    process.once('exit', () => {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
    });
  } catch {
    // Workers fall back to reading the store themselves.
  }
}

function readSharedFile(): string[] | null {
  const file = process.env[SHARED_FILE_ENV];
  if (!file) return null;
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)?.map((p) => `${p}\n`) ?? null;
  } catch {
    return null;
  }
}

function trustSystemCertificatesLegacy(log: (message: string) => void, blocking: boolean): SystemCertificateResult {
  const cmd = storeCommand();
  if (!cmd) return { applied: false, systemCount: 0, addedCount: 0, reason: 'unsupported' };

  if (blocking) {
    const shared = readSharedFile();
    if (shared && shared.length > 0) return applyLegacy(shared, log);
    let stdout: string;
    try {
      stdout = execFileSync(cmd.file, cmd.args, {
        encoding: 'utf8',
        timeout: READ_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (err) {
      log(`[SystemCA] Could not read the system certificate store: ${(err as Error)?.message ?? err}`);
      return { applied: false, systemCount: 0, addedCount: 0, reason: 'read-failed' };
    }
    return applyLegacy(parseStoreOutput(stdout), log);
  }

  execFile(cmd.file, cmd.args, { encoding: 'utf8', timeout: READ_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true }, (err, stdout) => {
    if (err && !stdout) {
      log(`[SystemCA] Could not read the system certificate store: ${err.message}`);
      return;
    }
    const system = parseStoreOutput(String(stdout ?? ''));
    if (applyLegacy(system, log).applied) shareWithWorkers(system);
  });
  return { applied: false, systemCount: 0, addedCount: 0, pending: true };
}
