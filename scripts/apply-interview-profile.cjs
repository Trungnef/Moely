/**
 * Apply (or restore) an interview "context pack" to the local Natively app state.
 *
 * A pack is a folder with a profile.json manifest (see data/<pack>/profile.json):
 * a dedicated Mode (custom instructions + reference files — .md/.txt, a CV / JD
 * as .pdf/.docx, slides as .pptx), custom notes, STT / answer languages, auto-answer settings and
 * STT keyterms, saved as an interview preset. Before changing the active setup the
 * script writes a backup that --restore can put back. presetKind "company" makes it a
 * job profile (Job tab) that answers from its own Mode, not the CV / JD uploaded in the app.
 *
 * The app must be CLOSED (it caches credentials/settings in memory and would
 * overwrite these changes on exit). Requires `npm run build:electron` first.
 * `npm run interview:apply -- <packDir>` wraps this (see scripts/interview-pack.cjs).
 *
 *   npx electron scripts/apply-interview-profile.cjs data/mext_interview
 *   npx electron scripts/apply-interview-profile.cjs --no-activate data/<pack>   (add/update only)
 *   npx electron scripts/apply-interview-profile.cjs --restore data/mext_interview/backup-<ts>.json
 *
 * (From a VS Code terminal unset ELECTRON_RUN_AS_NODE first, or Electron runs as plain Node.)
 */
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const userData = path.join(process.env.APPDATA || path.join(require('os').homedir(), '.config'), 'natively');
app.setPath('userData', userData);

const args = process.argv.slice(process.argv.findIndex(a => a.endsWith('apply-interview-profile.cjs')) + 1);
const restoreIdx = args.indexOf('--restore');

function fail(msg) {
    console.error(`\n✖ ${msg}`);
    app.exit(1);
}

function appIsRunning() {
    // Electron's single-instance lock is keyed by the userData dir, so this detects the
    // app however it was started (packaged Natively.exe or `npm start` → electron.exe).
    if (!app.requestSingleInstanceLock()) return true;
    if (process.platform !== 'win32') return false;
    try {
        const out = execSync('tasklist /FO CSV /NH', { encoding: 'utf8' });
        return /"Natively\.exe"/i.test(out);
    } catch { return false; }
}

function load(rel) {
    return require(path.join(repoRoot, 'dist-electron', 'electron', rel));
}

app.whenReady().then(async () => {
    try {
        if (appIsRunning()) return fail('Natively is running. Quit it completely, then run this script again.');
        if (!fs.existsSync(path.join(repoRoot, 'dist-electron', 'electron', 'main.js'))) {
            return fail('dist-electron not found. Run `npm run build:electron` first.');
        }

        const { DatabaseManager } = load('db/DatabaseManager.js');
        const { ModesManager } = load('services/ModesManager.js');
        const { CredentialsManager } = load('services/CredentialsManager.js');
        const { SettingsManager } = load('services/SettingsManager.js');

        const db = DatabaseManager.getInstance();
        const modes = ModesManager.getInstance();
        const creds = CredentialsManager.getInstance();
        creds.init();
        const settings = SettingsManager.getInstance();

        if (restoreIdx !== -1) {
            const file = args[restoreIdx + 1];
            if (!file || !fs.existsSync(file)) return fail('Usage: --restore <backup.json>');
            const b = JSON.parse(fs.readFileSync(file, 'utf8'));
            modes.setActiveMode(b.activeModeId ?? null);
            db.setAppState('persona:mode', b.personaMode ?? '0');
            db.saveCustomNotes(b.customNotes ?? '');
            creds.setSttLanguage(b.sttLanguage || 'english-us');
            creds.setSttLanguageInterviewer(b.sttLanguageInterviewer || '');
            creds.setAiResponseLanguage(b.aiResponseLanguage || 'auto');
            for (const [k, v] of Object.entries(b.settings || {})) settings.set(k, v === null ? undefined : v);
            console.log(`\n✔ Restored state from ${file}`);
            console.log('  (The interview Mode itself is kept; delete it in Settings → Modes if you no longer need it.)');
            return app.exit(0);
        }

        const noActivate = args.includes('--no-activate');
        const packArg = args.find(a => !a.startsWith('--'));
        const packDir = path.resolve(packArg || '');
        const manifestPath = path.join(packDir, 'profile.json');
        if (!packArg || !fs.existsSync(manifestPath)) return fail('Usage: apply-interview-profile.cjs [--no-activate] <packDir with profile.json>');
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const read = (f) => fs.readFileSync(path.join(packDir, f), 'utf8').trim();

        // Reference files may be a CV / JD as PDF or Word: store their text, as the
        // in-app "Add reference file" button does.
        async function readReference(f) {
            const file = path.join(packDir, f);
            if (!fs.existsSync(file)) throw new Error(`Reference file not found: ${file}`);
            const ext = path.extname(f).toLowerCase();
            let text;
            if (ext === '.pdf') {
                const { PDFParse } = require(path.join(repoRoot, 'node_modules', 'pdf-parse'));
                text = (await new PDFParse({ data: fs.readFileSync(file) }).getText()).text;
                text = text.replace(/^-- \d+ of \d+ --$/gm, '');
            } else if (ext === '.docx') {
                const mammoth = require(path.join(repoRoot, 'node_modules', 'mammoth'));
                text = (await mammoth.extractRawText({ path: file })).value;
            } else if (ext === '.pptx') {
                text = await load('utils/pptxText.js').extractPptxText(fs.readFileSync(file));
            } else {
                text = fs.readFileSync(file, 'utf8');
            }
            return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        }
        const references = [];
        for (const f of m.referenceFiles || []) references.push({ fileName: f, content: await readReference(f) });

        // ── Backup (only when this pack becomes the active setup) ───────────
        let backupPath = null;
        if (!noActivate) {
            const settingKeys = Object.keys(m.settings || {}).concat('sttKeyterms');
            const backup = {
                createdAt: new Date().toISOString(),
                activeModeId: modes.getActiveMode()?.id ?? null,
                personaMode: db.getAppState('persona:mode'),
                customNotes: db.getCustomNotes(),
                sttLanguage: creds.getSttLanguage(),
                sttLanguageInterviewer: creds.getSttLanguageInterviewerOverride(),
                aiResponseLanguage: creds.getAiResponseLanguage(),
                settings: Object.fromEntries(settingKeys.map(k => [k, settings.get(k) ?? null])),
            };
            backupPath = path.join(packDir, `backup-${backup.createdAt.replace(/[:.]/g, '-')}.json`);
            fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2));
        }

        // ── Mode: create or update in place (idempotent by name; previousModeNames renames) ──
        const names = [m.modeName, ...(m.previousModeNames || [])];
        let mode = modes.getModes().find(x => x.name === m.modeName) || modes.getModes().find(x => names.includes(x.name));
        if (!mode) mode = modes.createMode({ name: m.modeName, templateType: m.templateType || 'looking-for-work' });
        modes.updateMode(mode.id, {
            name: m.modeName,
            templateType: m.templateType || 'looking-for-work',
            customContext: m.customInstructionsFile ? read(m.customInstructionsFile) : '',
        });
        for (const f of modes.getReferenceFiles(mode.id)) modes.deleteReferenceFile(f.id);
        for (const r of references) modes.addReferenceFile({ modeId: mode.id, fileName: r.fileName, content: r.content });

        // ── Interview preset (switchable from Profile → Interview presets) ──
        // Built from the manifest, so a pack can be updated without becoming active.
        // Profile Mode injects the globally stored resume/JD/company dossier; a pack that
        // carries its own CV/JD as reference files turns it off.
        const { InterviewPresetManager } = load('services/InterviewPresetManager.js');
        const presets = InterviewPresetManager.getInstance();
        const presetName = m.presetName || m.modeName;
        const existing = presets.list().find(p => p.name === presetName);
        const kind = m.presetKind || 'other';
        const preset = presets.save({
            id: existing?.id,
            name: presetName,
            kind,
            modeId: mode.id,
            // A new job pack answers from its own documents: it starts with no CV / JD of
            // its own instead of taking over those of the job profile in use. Other packs
            // (e.g. English) keep the CV / JD in effect: an empty one would replace it when
            // applied, and with no job profile active that CV / JD is saved nowhere else.
            ...(kind === 'company' && !existing ? { persona: {} } : {}),
            useProfile: m.disableProfileMode ? false : (m.useProfile ?? db.getAppState('persona:mode') === '1'),
            customNotes: typeof m.customNotes === 'string' ? m.customNotes : db.getCustomNotes(),
            sttLanguage: m.sttLanguage || creds.getSttLanguage(),
            sttLanguageInterviewer: m.sttLanguageInterviewer !== undefined ? m.sttLanguageInterviewer : creds.getSttLanguageInterviewerOverride(),
            aiResponseLanguage: m.aiResponseLanguage || creds.getAiResponseLanguage(),
            sttKeyterms: Array.isArray(m.sttKeyterms) ? m.sttKeyterms : (settings.get('sttKeyterms') || []),
        });
        if (!noActivate) {
            for (const [k, v] of Object.entries(m.settings || {})) settings.set(k, v);
            // Activates the mode and sets Profile Mode, notes, languages and keyterms.
            presets.apply(preset.id);
        }

        // ── Verify by reading back ──────────────────────────────────────────
        const MAX_FILE_CHARS = 12000, MAX_TOTAL_CHARS = 40000; // ModesManager limits
        // The 40000 budget covers the documents only; the instructions are sent apart from it.
        const files = modes.getReferenceFiles(mode.id);
        const total = files.reduce((n, f) => n + f.content.trim().length, 0);
        const instructionChars = m.customInstructionsFile ? read(m.customInstructionsFile).length : 0;
        console.log(`\n✔ ${noActivate ? 'Updated' : 'Applied'} pack "${m.modeName}"`);
        console.log(`  Mode            : ${m.modeName} (${m.templateType || 'looking-for-work'})${noActivate ? '  — not activated' : '  — active'}`);
        console.log(`  Reference files : ${files.map(f => `${f.fileName} (${f.content.length} chars${f.content.length > MAX_FILE_CHARS ? ' ⚠ will be cut at 12000' : ''})`).join(', ')}`);
        console.log(`  Context size    : ${total} chars of documents${total > MAX_TOTAL_CHARS ? '  ⚠ over the 40000 limit, later files are cut' : ''}, plus ${instructionChars} chars of instructions`);
        console.log(`  STT language    : mic=${preset.sttLanguage}  interviewer=${preset.sttLanguageInterviewer || 'same as mic'}`);
        console.log(`  Answer language : ${preset.aiResponseLanguage}`);
        console.log(`  Profile mode    : ${preset.useProfile ? 'on' : 'off'}`);
        console.log(`  STT keyterms    : ${preset.sttKeyterms.length}`);
        console.log(`  Preset          : "${preset.name}" (${preset.kind}) ${noActivate ? 'saved' : 'saved and active'}`);
        if (!noActivate) {
            console.log(`  Auto-answer     : ${settings.get('autoReplyOnFinal') !== false ? 'on' : 'off'}, early answers: ${settings.get('speculativeAnswers') ? 'on' : 'off'}`);
            console.log(`  Backup          : ${backupPath}`);
        }
        app.exit(0);
    } catch (err) {
        fail(err && err.stack || String(err));
    }
});
