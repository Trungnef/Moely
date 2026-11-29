/**
 * Runs scripts/apply-interview-profile.cjs under Electron for `npm run interview:apply`.
 *
 * VS Code terminals export ELECTRON_RUN_AS_NODE=1, which makes Electron run as plain
 * Node (no `app`), so it is removed here. dist-electron is built first if missing.
 *
 *   npm run interview:apply -- data/mext_interview                 apply a profile pack and make it active
 *   npm run interview:apply -- --no-activate data/<other_pack>     add / update it, keep the current setup
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const run = (cmd, args, env) => spawnSync(cmd, args, { cwd: repoRoot, stdio: 'inherit', shell: process.platform === 'win32', env });

if (!fs.existsSync(path.join(repoRoot, 'dist-electron', 'electron', 'main.js'))) {
    const build = run('npm', ['run', 'build:electron'], process.env);
    if (build.status !== 0) process.exit(build.status ?? 1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const electron = require(path.join(repoRoot, 'node_modules', 'electron'));
const result = spawnSync(electron, [path.join(__dirname, 'apply-interview-profile.cjs'), ...process.argv.slice(2)], {
    cwd: repoRoot,
    stdio: 'inherit',
    env,
});
process.exit(result.status ?? 1);
