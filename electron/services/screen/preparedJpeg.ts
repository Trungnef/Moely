// The JPEG a screenshot is uploaded as, made once and ahead of time.
// Ported from upstream 3eef9657 (+ bf2a95ef: encode from the file's bytes).
//
// Every send used to re-read the PNG a capture wrote, decode it, resize it and
// encode it as JPEG before the upload could start, and the Gemini race encoded
// the same file twice in parallel. The bytes for a given file and size are
// always the same, so they are made here once: right after the capture
// (prewarm, in the background while the user types) and reused by the send.
// The Natively API and the built-in vision adapters each ask for their own
// size, so both are kept.
//
// Shared by macOS and Windows: sharp runs off the main thread on both.

import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

export interface JpegSpec {
  /** Longest edge in px; smaller images are never enlarged. */
  edge: number;
  quality: number;
}

/** What streamWithNatively / generateWithNatively upload (Natively API). */
export const NATIVELY_API_JPEG: JpegSpec = { edge: 1920, quality: 85 };
/** What LLMHelper.processImage uploads (the built-in vision adapters). */
export const SCREEN_CAPTURE_JPEG: JpegSpec = { edge: 1536, quality: 80 };

export type JpegEncoder = (filePath: string, spec: JpegSpec) => Promise<Buffer>;

const MAX_ENTRIES = 24;
const entries = new Map<string, Promise<Buffer>>();

// From the file's BYTES, not its path (upstream bf2a95ef): libvips can keep a
// file it opened by path in its operation cache, and on Windows an open file
// cannot be deleted, so the screenshot queue's unlinks would fail quietly.
const resizeToJpeg = (img: sharp.Sharp, { edge, quality }: JpegSpec): Promise<Buffer> =>
  img
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality })
    .toBuffer();

const encodeWithSharp: JpegEncoder = async (filePath, spec) =>
  resizeToJpeg(sharp(await fs.promises.readFile(filePath)), spec);

/** Size + mtime ride in the key, so a file rewritten under the same name is never served stale. */
function keyFor(filePath: string, spec: JpegSpec): string | null {
  try {
    const st = fs.statSync(filePath);
    return `${path.resolve(filePath)}|${st.size}|${st.mtimeMs}|${spec.edge}|${spec.quality}`;
  } catch {
    return null;
  }
}

function remember(key: string, job: Promise<Buffer>): void {
  entries.set(key, job);
  job.catch(() => {
    if (entries.get(key) === job) entries.delete(key);
  });
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * The JPEG for `filePath` at `spec`: the prewarmed one when there is one,
 * otherwise encoded now (and kept). Rejects exactly as an uncached encode
 * would, so callers keep their own fallbacks; a failure is never cached.
 */
export function preparedJpeg(filePath: string, spec: JpegSpec, encode: JpegEncoder = encodeWithSharp): Promise<Buffer> {
  const key = keyFor(filePath, spec);
  if (!key) return encode(filePath, spec);
  const hit = entries.get(key);
  if (hit) {
    entries.delete(key);
    entries.set(key, hit);
    return hit;
  }
  const job = encode(filePath, spec);
  remember(key, job);
  return job;
}

/**
 * Start the upload JPEGs for a fresh capture. Fire-and-forget; errors surface
 * at send time. The multi-megabyte PNG is read from disk once for every size.
 */
export function prewarmPreparedJpeg(
  filePath: string,
  specs: JpegSpec[] = [NATIVELY_API_JPEG, SCREEN_CAPTURE_JPEG],
): void {
  const todo = specs
    .map((spec) => ({ spec, key: keyFor(filePath, spec) }))
    .filter((t): t is { spec: JpegSpec; key: string } => !!t.key && !entries.has(t.key));
  if (todo.length === 0) return;
  const bytes = fs.promises.readFile(filePath);
  for (const { spec, key } of todo) {
    // Each job awaits the same read, then encodes its own size.
    remember(key, bytes.then((buf) => resizeToJpeg(sharp(buf), spec)));
  }
  bytes.catch(() => { /* surfaced by the jobs, which are never cached on failure */ });
}

/** Tests only. */
export function __resetPreparedJpegForTests(): void {
  entries.clear();
}
