import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
// Load only the manager so a test never touches the user's Electron profile or SQLite store.
const { code } = transformSync(readFileSync(new URL('../InterviewPresetManager.ts', import.meta.url), 'utf8'), {
    loader: 'ts', format: 'cjs',
});

function setup() {
    const store = new Map();
    const modes = [{ id: 'general', templateType: 'general' }, { id: 'academic', templateType: 'scholarship' }];
    let documents = {};
    const services = {
        DatabaseManager: {
            getAppState: key => store.get(key),
            setAppState: (key, value) => store.set(key, value),
            saveCustomNotes: value => store.set('notes', value),
        },
        CredentialsManager: { setSttLanguage() {}, setSttLanguageInterviewer() {}, setAiResponseLanguage() {} },
        SettingsManager: { set: (key, value) => store.set(key, value) },
        ModesManager: {
            getModes: () => modes,
            setActiveMode: id => store.set('mode', id),
            getActiveMode: () => modes.find(m => m.id === store.get('mode')),
        },
        PersonaEngine: {
            exportState: () => documents,
            importState: value => { documents = value; },
        },
    };
    const module = { exports: {} };
    runInNewContext(code, {
        module,
        require(id) {
            const name = id.split('/').pop();
            return services[name] ? { [name]: { getInstance: () => services[name] } } : require(id);
        },
    });
    const manager = module.exports.InterviewPresetManager.getInstance();
    const job = manager.save({
        kind: 'company', name: 'Job', modeId: 'general', useProfile: true, customNotes: 'Job notes',
        persona: { 'persona:resume': 'job CV' },
    });
    const scholarship = manager.save({
        kind: 'scholarship', name: 'Academic', modeId: 'academic', customNotes: 'Panel notes',
        useProfile: true, // Old profiles can have the wrong flag.
    });
    return { manager, job, scholarship, store, documents: () => documents };
}

test('scholarship mode never enables job documents, including for a legacy profile', () => {
    const { manager, job, scholarship, store } = setup();
    manager.apply(job.id);
    assert.equal(store.get('persona:mode'), '1');
    manager.apply(scholarship.id);
    assert.equal(manager.isScholarshipActive(), true);
    assert.equal(store.get('mode'), 'academic');
    assert.equal(store.get('notes'), 'Panel notes');
    assert.equal(store.get('persona:mode'), '0');
    assert.equal(store.get('knowledgeMode'), false);
    assert.equal(manager.list().find(p => p.id === scholarship.id).persona, undefined);
});

test('a job remembers its document toggle and notes after editing another profile and switching back', () => {
    const { manager, job, scholarship, store, documents } = setup();
    manager.apply(job.id);
    store.set('persona:mode', '0');
    manager.snapshotActiveJobPersona();
    manager.save({ id: scholarship.id, customNotes: 'Edited panel notes' });
    assert.equal(store.get('notes'), 'Job notes');
    manager.apply(scholarship.id);
    assert.equal(store.get('notes'), 'Edited panel notes');
    manager.save({ id: job.id, name: 'Renamed job' });
    manager.apply(job.id);
    assert.equal(manager.isScholarshipActive(), false);
    assert.equal(store.get('persona:mode'), '0');
    assert.equal(store.get('notes'), 'Job notes');
    assert.equal(documents()['persona:resume'], 'job CV');
});

test('a blank job starts without the previous job CV or scholarship notes', () => {
    const { manager, job, scholarship, store, documents } = setup();
    manager.apply(job.id);
    manager.apply(scholarship.id);
    const other = manager.createJob({ name: 'Another job' }, null);
    manager.apply(other.id);
    assert.equal(store.get('notes'), '');
    assert.equal(documents()['persona:resume'], undefined);
    manager.apply(job.id);
    assert.equal(documents()['persona:resume'], 'job CV');
});
