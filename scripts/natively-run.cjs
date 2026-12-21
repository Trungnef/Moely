/**
 * Run Natively from this repo without keeping a terminal open, and quit it.
 *
 *   npm run natively:bg     start it in the background (detached from the terminal)
 *   npm run natively:quit   quit the running app cleanly (same as tray → Quit)
 *   npm run natively:quit -- --force   kill it if it did not quit within 15 s
 *
 * Uses the built app (dist-electron + dist). After code changes run
 * `npm run build:electron` and `npx vite build` first.
 * VS Code terminals export ELECTRON_RUN_AS_NODE=1; it is removed here.
 */
const { spawn, spawnSync, execSync } = require('child_process');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const electron = require(path.join(repoRoot, 'node_modules', 'electron'));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const args = process.argv.slice(2);

/** PIDs of this repo's running Natively main process (not its helper processes). */
function runningPids() {
    if (process.platform !== 'win32') return [];
    try {
        const ps = `$ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | `
            + `Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch '--quit' } | `
            + `ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`;
        // -EncodedCommand: no cmd.exe quoting of |, $ and quotes.
        const encoded = Buffer.from(ps, 'utf16le').toString('base64');
        const out = execSync(`powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const exe = path.normalize(electron).toLowerCase();
        return out.split(/\r?\n/).filter(Boolean)
            .map(l => l.split('|'))
            .filter(([, p]) => p && path.normalize(p).toLowerCase() === exe)
            .map(([pid]) => Number(pid));
    } catch { return []; }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    if (args.includes('--quit')) {
        if (runningPids().length === 0) { console.log('Natively is not running.'); return; }
        spawnSync(electron, ['.', '--quit'], { cwd: repoRoot, env, stdio: 'ignore' });
        for (let i = 0; i < 30; i++) {
            await sleep(500);
            if (runningPids().length === 0) { console.log('✔ Natively quit.'); return; }
        }
        if (args.includes('--force')) {
            for (const pid of runningPids()) execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
            console.log('✔ Natively did not quit in 15 s and was killed (--force).');
        } else {
            console.log('Natively is still running. Use the tray icon → Quit, or: npm run natively:quit -- --force');
            process.exitCode = 1;
        }
        return;
    }

    if (runningPids().length > 0) { console.log('Natively is already running.'); return; }
    const child = spawn(electron, ['.'], { cwd: repoRoot, env, detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    console.log(`✔ Natively started in the background (pid ${child.pid}). Quit: npm run natively:quit`);
})();
