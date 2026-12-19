import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const build = new URL('../../../dist-electron/electron/', import.meta.url);

// Run the Electron bundle with an isolated Windows desktop and no real global hotkeys.
function load(name, electron) {
    const file = new URL(name + '.js', build);
    const module = { exports: {} };
    runInNewContext(readFileSync(file, 'utf8'), {
        module, __dirname: fileURLToPath(new URL('.', file)),
        process: { platform: 'win32', env: {}, execPath: 'electron.exe' },
        require(id) {
            if (id === 'electron') return electron;
            if (id === 'fs') return { existsSync: () => false, writeFileSync() {}, renameSync() {} };
            return require(id);
        },
        setTimeout, clearTimeout, setInterval: () => ({}), clearInterval: () => {},
    }, { filename: fileURLToPath(file) });
    return module.exports;
}

class FakeWindow extends EventEmitter {
    constructor(options) {
        super();
        this.skipTaskbar = options.skipTaskbar;
        this.visible = options.show;
        this.minimized = false;
        this.focusCount = 0;
        this.bounds = options;
        this.webContents = new EventEmitter();
        this.webContents.send = () => {};
    }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    minimize() { this.minimized = true; }
    restore() { this.minimized = false; this.emit('restore'); }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = bounds; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; this.emit('hide'); }
    focus() { this.focusCount++; }
    setSkipTaskbar(value) { this.skipTaskbar = value; }
    setContentProtection(value) { this.protected = value; }
    setAlwaysOnTop() {}
    setOpacity(value) { this.opacity = value; }
    getOpacity() { return this.opacity; }
    async loadURL() {}
    static getAllWindows() { return []; }
}

const getDisplay = () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } });
const desktop = {
    app: { isPackaged: false, getPath: () => fileURLToPath(build) },
    BrowserWindow: FakeWindow,
    screen: { getPrimaryDisplay: getDisplay, getDisplayMatching: getDisplay },
    Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
    globalShortcut: { unregisterAll() {}, register() {}, isRegistered: () => true },
};
const { WindowHelper } = load('WindowHelper', desktop);

function start(enabled) {
    const helper = new WindowHelper({ getDisguise: () => 'none' });
    helper.setUndetectable(enabled);
    helper.createWindow();
    return helper;
}

test('the launcher honors saved Undetectable mode before first show, and only it returns to the taskbar', () => {
    for (const enabled of [true, false]) {
        const helper = start(enabled);
        const launcher = helper.getLauncherWindow();
        const overlay = helper.getOverlayWindow();
        assert.equal(launcher.skipTaskbar, enabled);
        for (const next of [!enabled, enabled, true, false]) {
            helper.setUndetectable(next);
            assert.equal(launcher.skipTaskbar, next);
            assert.equal(overlay.skipTaskbar, true);
            assert.equal(launcher.protected, next);
            assert.equal(overlay.protected, next);
        }
    }
});

test('one toggle restores both app-hidden and Windows-minimized launchers', () => {
    const helper = start(true);
    const launcher = helper.getLauncherWindow();
    helper.showMainWindow(true);
    helper.minimizeWindow();
    assert.equal(helper.isVisible(), false);
    helper.toggleMainWindow();
    assert.equal(helper.isVisible(), true);
    launcher.minimize();
    assert.equal(helper.isVisible(), false);
    helper.toggleMainWindow();
    assert.equal(launcher.isMinimized(), false);
    assert.equal(helper.isVisible(), true);
    launcher.minimize();
    launcher.restore();
    helper.toggleMainWindow();
    assert.equal(helper.isVisible(), false);
});

test('overlay show and hide requests are ignored outside overlay mode', () => {
    const helper = start(false);
    const overlay = helper.getOverlayWindow().webContents;
    assert.equal(helper.isInactiveOverlaySender(overlay), true);
    assert.equal(helper.isInactiveOverlaySender(helper.getLauncherWindow().webContents), false);
    helper.switchToOverlay(true);
    assert.equal(helper.isInactiveOverlaySender(overlay), false);
    helper.switchToLauncher(true);
    assert.equal(helper.isInactiveOverlaySender(overlay), true);
});

test('delayed Windows shows cannot refocus a hidden or replaced window', async () => {
    const helper = start(true);
    const launcher = helper.getLauncherWindow();
    const overlay = helper.getOverlayWindow();
    helper.switchToLauncher();
    helper.hideMainWindow();
    await wait(90);
    assert.equal(launcher.opacity, 0);
    assert.equal(launcher.focusCount, 0);

    helper.switchToOverlay();
    helper.setUndetectable(false);
    helper.switchToLauncher(true);
    await wait(90);
    assert.equal(overlay.opacity, 0);
    assert.equal(overlay.focusCount, 0);
    assert.equal(launcher.opacity, 1);
    assert.equal(launcher.focusCount, 0);
});

test('native minimize during the show delay preserves focus and restores opacity', async () => {
    const helper = start(true);
    const win = helper.getLauncherWindow();
    helper.switchToLauncher();
    win.minimize();
    await wait(90);
    assert.equal(win.focusCount, 0);
    assert.equal(win.opacity, 0);
    win.restore();
    assert.equal(win.opacity, 1);
    helper.switchToLauncher();
    await wait(90);
    assert.equal(win.focusCount, 1);
    assert.equal(win.opacity, 1);
});

test('visibility shortcut reports conflicts, recovery and subsequent loss', () => {
    const active = new Set();
    const toggle = 'CommandOrControl+B';
    let blocked = true;
    const { KeybindManager } = load('services/KeybindManager', {
        ...desktop,
        Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
        globalShortcut: {
            register(key) {
                if (key === toggle && blocked) return false;
                active.add(key);
                return true;
            },
            isRegistered: key => active.has(key),
            unregisterAll: () => active.clear(),
        },
    });
    const manager = KeybindManager.getInstance();
    const updates = [];
    manager.onUpdate(() => updates.push(manager.getVisibilityShortcut().available));
    manager.registerGlobalShortcuts();
    assert.equal(manager.getVisibilityShortcut().available, false);
    blocked = false;
    manager.revalidateShortcuts();
    manager.revalidateShortcuts();
    blocked = true;
    active.delete(toggle);
    manager.revalidateShortcuts();
    assert.deepEqual(updates, [true, false]);
    manager.setKeybind('general:toggle-visibility', 'Control+Alt+V');
    assert.equal(manager.getVisibilityShortcut().accelerator, 'Control+Alt+V');
    assert.equal(manager.getVisibilityShortcut().available, true);
    manager.setKeybind('general:toggle-visibility', '');
    assert.equal(manager.getVisibilityShortcut().available, false);
});
