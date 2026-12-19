/**
 * InterviewPresetManager — one-click switching between interview setups
 * (e.g. "Company interview" vs "Scholarship interview").
 *
 * A preset bundles everything that decides how live answers are grounded and
 * how speech is recognised: the active Mode (custom instructions + reference
 * files), whether the stored resume/JD profile is used, the custom notes, the
 * STT languages for both channels, the answer language and STT keyterms.
 *
 * Presets are persisted as JSON in the app_state table. Applying a preset is
 * split in two: persistence here, plus optional live hooks supplied by the
 * main process so running STT / LLM instances pick the change up immediately.
 */

import crypto from 'crypto';
import { DatabaseManager } from '../db/DatabaseManager';
import { CredentialsManager } from './CredentialsManager';
import { SettingsManager } from './SettingsManager';
import { ModesManager } from './ModesManager';
import { PersonaEngine } from './PersonaEngine';

export type InterviewPresetKind = 'company' | 'scholarship' | 'other';

export interface InterviewPreset {
    id: string;
    name: string;
    kind: InterviewPresetKind;
    modeId: string | null;
    useProfile: boolean;          // inject stored resume / JD / company research
    customNotes: string;
    sttLanguage: string;          // mic (user) channel
    sttLanguageInterviewer: string; // '' = same as sttLanguage
    aiResponseLanguage: string;   // 'auto' | 'English' | 'Vietnamese' | ...
    sttKeyterms: string[];
    createdAt: string;
    updatedAt: string;
    lastAppliedAt?: string;       // picks the profile a Mode switch applies (profileForMode)
    /** Job profiles: their own CV, JD and what was derived from them (PersonaEngine.exportState). */
    persona?: Record<string, string | null>;
}

export interface PresetLiveHooks {
    setRecognitionLanguage?: (key: string) => void;
    setInterviewerRecognitionLanguage?: (key: string) => void;
    setAiResponseLanguage?: (language: string) => void;
    setCustomNotes?: (notes: string) => void;
    setSttKeyterms?: (terms: string[]) => void;
    onModeChanged?: (id: string | null, name: string | null) => void;
    onApplied?: (preset: InterviewPreset) => void;
}

const STORE_KEY = 'interview_presets';
const ACTIVE_KEY = 'interview_presets:active';
const PERSONA_MODE_KEY = 'persona:mode';
const MAX_NOTES = 4000;
const MAX_KEYTERMS = 100;
const GENERAL_MODE_ID = 'mode_general_default';

// Starting point for a blank scholarship profile; the user replaces the bracketed parts.
const SCHOLARSHIP_STARTER_INSTRUCTIONS = `SETTING: Live scholarship / graduate-admission interview for [scholarship and university]. A panel of professors questions the candidate, [your name].

VOICE: You are [your name]. Output ONLY the words you say, in first person, in ENGLISH.

LENGTH (read while speaking):
- Default: 3 sentences, 45-70 words (about 25 seconds).
- Deep technical follow-up: at most 4 sentences, 90 words.
- Personal or short questions: 2-3 sentences, under 50 words.
- One paragraph, no bullet points, no markdown.

SENTENCE 1 = the direct answer. Sentences 2-3 = one reason or detail each. Simple spoken English, sentences under 18 words.

HONESTY:
- Only claim facts written in the reference files. Never invent papers, numbers, awards or results.
- The research is a PROPOSAL: say "I plan to", "I expect".
- For a weakness or doubt: accept it briefly, then give one concrete mitigation from the research plan.
- If a fact is missing, answer sincerely and generally without inventing specifics.`;

export class InterviewPresetManager {
    private static instance: InterviewPresetManager;
    private hooks: PresetLiveHooks = {};

    public static getInstance(): InterviewPresetManager {
        if (!InterviewPresetManager.instance) {
            InterviewPresetManager.instance = new InterviewPresetManager();
        }
        return InterviewPresetManager.instance;
    }

    public setLiveHooks(hooks: PresetLiveHooks): void {
        this.hooks = hooks;
    }

    private db() {
        return DatabaseManager.getInstance();
    }

    public list(): InterviewPreset[] {
        const raw = this.db().getAppState(STORE_KEY);
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.map(p => this.normalize(p)) : [];
        } catch {
            return [];
        }
    }

    public getActiveId(): string | null {
        return this.db().getAppState(ACTIVE_KEY) || null;
    }

    public isScholarshipActive(): boolean {
        const id = this.getActiveId();
        return !!id && this.list().some(p => p.id === id && p.kind === 'scholarship');
    }

    private persist(presets: InterviewPreset[]): void {
        this.db().setAppState(STORE_KEY, JSON.stringify(presets));
    }

    private normalize(p: Partial<InterviewPreset>): InterviewPreset {
        const now = new Date().toISOString();
        const kind: InterviewPresetKind = p.kind === 'company' || p.kind === 'scholarship' ? p.kind : 'other';
        return {
            id: p.id || `preset_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            name: (p.name || 'Untitled preset').trim().slice(0, 80),
            kind,
            modeId: p.modeId ?? null,
            useProfile: kind !== 'scholarship' && p.useProfile !== false,
            customNotes: String(p.customNotes ?? '').slice(0, MAX_NOTES),
            sttLanguage: p.sttLanguage || 'english-us',
            sttLanguageInterviewer: p.sttLanguageInterviewer ?? '',
            aiResponseLanguage: p.aiResponseLanguage || 'auto',
            sttKeyterms: Array.from(new Set((p.sttKeyterms || []).map(t => String(t).trim()).filter(Boolean))).slice(0, MAX_KEYTERMS),
            createdAt: p.createdAt || now,
            updatedAt: p.updatedAt || now,
            ...(p.lastAppliedAt ? { lastAppliedAt: p.lastAppliedAt } : {}),
            ...(p.persona && typeof p.persona === 'object' ? { persona: p.persona } : {}),
        };
    }

    /** Snapshot of the setup currently in effect — the "Save current setup" button. */
    public captureCurrent(): Omit<InterviewPreset, 'id' | 'name' | 'kind' | 'createdAt' | 'updatedAt'> {
        const creds = CredentialsManager.getInstance();
        const keyterms = SettingsManager.getInstance().get('sttKeyterms');
        return {
            modeId: ModesManager.getInstance().getActiveMode()?.id ?? null,
            useProfile: this.db().getAppState(PERSONA_MODE_KEY) === '1',
            customNotes: this.db().getCustomNotes(),
            sttLanguage: creds.getSttLanguage(),
            sttLanguageInterviewer: creds.getSttLanguageInterviewerOverride(),
            aiResponseLanguage: creds.getAiResponseLanguage(),
            sttKeyterms: Array.isArray(keyterms) ? keyterms : [],
        };
    }

    /** Create (no id / unknown id) or update a preset. Returns the stored preset. */
    public save(input: Partial<InterviewPreset>): InterviewPreset {
        const presets = this.list();
        const idx = input.id ? presets.findIndex(p => p.id === input.id) : -1;
        const merged = this.normalize({
            ...(idx >= 0 ? presets[idx] : {}),
            ...input,
            updatedAt: new Date().toISOString(),
        });
        if (idx >= 0) presets[idx] = merged; else presets.push(merged);
        this.persist(presets);
        return merged;
    }

    public delete(id: string): void {
        this.persist(this.list().filter(p => p.id !== id));
        if (this.getActiveId() === id) this.db().deleteAppState(ACTIVE_KEY);
    }

    /**
     * New scholarship profile: its own Mode (answering instructions + reference files)
     * plus a preset pointing at it. Started blank (a starter template) or copied from an
     * existing profile — instructions, reference files, languages, notes and key terms.
     * Scholarship profiles never use the job resume/JD (Profile Mode off).
     */
    public createScholarship(name: string, fromPresetId?: string | null): InterviewPreset {
        const clean = (name || '').trim().slice(0, 80);
        if (!clean) throw new Error('Give the scholarship profile a name.');
        if (this.list().some(p => p.name.toLowerCase() === clean.toLowerCase())) {
            throw new Error(`A profile named "${clean}" already exists.`);
        }
        const modes = ModesManager.getInstance();
        const source = fromPresetId ? this.list().find(p => p.id === fromPresetId) : undefined;
        if (fromPresetId && !source) throw new Error('The profile to copy from was not found.');
        const sourceMode = source?.modeId ? modes.getModes().find(m => m.id === source.modeId) : undefined;

        let modeName = clean;
        for (let n = 2; modes.getModes().some(m => m.name === modeName); n++) modeName = `${clean} (${n})`;
        const mode = modes.createMode({ name: modeName, templateType: sourceMode?.templateType ?? 'scholarship' });
        modes.updateMode(mode.id, { customContext: sourceMode ? sourceMode.customContext : SCHOLARSHIP_STARTER_INSTRUCTIONS });
        if (sourceMode) {
            for (const f of modes.getReferenceFiles(sourceMode.id)) {
                modes.addReferenceFile({ modeId: mode.id, fileName: f.fileName, content: f.content });
            }
        }

        return this.save({
            name: clean,
            kind: 'scholarship',
            modeId: mode.id,
            useProfile: false,
            customNotes: source?.customNotes ?? '',
            sttLanguage: source?.sttLanguage ?? 'english-us',
            sttLanguageInterviewer: source?.sttLanguageInterviewer ?? 'english-us',
            aiResponseLanguage: source?.aiResponseLanguage ?? 'English',
            sttKeyterms: source?.sttKeyterms ?? [],
        });
    }

    /**
     * The profile that owns a Mode — the most recently used one when several share it
     * (job profiles all use General). Switching to a Mode goes through it, so its
     * notes, resume/JD setting and languages come along instead of the last profile's.
     */
    public profileForMode(modeId: string): InterviewPreset | null {
        const owners = this.list().filter(p => p.modeId === modeId);
        if (owners.length === 0) return null;
        return owners.slice().sort((a, b) => (b.lastAppliedAt || '').localeCompare(a.lastAppliedAt || ''))[0];
    }

    /**
     * Keep scholarship profiles in step with Modes: a Mode on the Scholarship template
     * created or switched in Settings → Modes gets a profile (so it shows in Profile
     * Intelligence), and a scholarship profile whose Mode was deleted goes too.
     * Returns true when the list changed.
     */
    public syncScholarshipProfiles(): boolean {
        const modes = ModesManager.getInstance().getModes();
        const modeIds = new Set(modes.map(m => m.id));
        const presets = this.list();
        const kept = presets.filter(p => !(p.kind === 'scholarship' && p.modeId && !modeIds.has(p.modeId)));
        let changed = kept.length !== presets.length;
        for (const mode of modes) {
            if (mode.templateType !== 'scholarship' || kept.some(p => p.modeId === mode.id)) continue;
            let name = mode.name.trim().slice(0, 80) || 'Scholarship';
            for (let n = 2; kept.some(p => p.name.toLowerCase() === name.toLowerCase()); n++) name = `${mode.name.trim()} (${n})`;
            kept.push(this.normalize({
                name,
                kind: 'scholarship',
                modeId: mode.id,
                useProfile: false,
                customNotes: '',
                sttLanguage: 'english-us',
                sttLanguageInterviewer: 'english-us',
                aiResponseLanguage: 'English',
                sttKeyterms: [],
            }));
            changed = true;
        }
        if (changed) {
            this.persist(kept);
            const active = this.getActiveId();
            if (active && !kept.some(p => p.id === active)) this.clearActive();
        }
        return changed;
    }

    /** A Mode was renamed: a scholarship profile named after it follows the new name. */
    public renameWithMode(modeId: string, oldName: string, newName: string): void {
        const clean = newName.trim().slice(0, 80);
        if (!clean || clean === oldName) return;
        const presets = this.list();
        if (presets.some(p => p.name.toLowerCase() === clean.toLowerCase())) return;
        let changed = false;
        const next = presets.map(p => {
            if (p.kind === 'scholarship' && p.modeId === modeId && p.name === oldName) { changed = true; return { ...p, name: clean }; }
            return p;
        });
        if (changed) this.persist(next);
    }

    /**
     * Save the CV / JD material now in effect into the job profile in use. Called before
     * switching away and after every CV / JD / research change in Profile Intelligence.
     */
    public snapshotActiveJobPersona(): void {
        const activeId = this.getActiveId();
        const profiles = this.list();
        const active = activeId ? profiles.find(p => p.id === activeId) : undefined;
        if (!active || active.kind === 'scholarship') return;
        const persona = PersonaEngine.getInstance().exportState();
        // Uploading or removing a CV also changes the live document preference.
        const useProfile = this.db().getAppState(PERSONA_MODE_KEY) === '1';
        this.persist(profiles.map(p => p.id === active.id ? { ...p, persona, useProfile } : p));
    }

    /**
     * Put a job profile's own CV / JD in effect. A profile saved before profiles kept
     * their own material adopts the one in effect now.
     */
    private loadJobPersona(id: string): void {
        const preset = this.list().find(p => p.id === id);
        if (!preset) return;
        const engine = PersonaEngine.getInstance();
        if (preset.persona) engine.importState(preset.persona);
        else this.persist(this.list().map(p => p.id === id ? { ...p, persona: engine.exportState() } : p));
    }

    /**
     * New job profile on the General mode. copyFromId: start with that profile's CV / JD
     * (then replace what differs, e.g. the JD); null: start empty and upload a CV and JD.
     */
    public createJob(input: Partial<InterviewPreset>, copyFromId: string | null): InterviewPreset {
        const name = (input.name || '').trim();
        if (!name) throw new Error('Give the job profile a name.');
        if (this.list().some(p => p.name.toLowerCase() === name.toLowerCase())) throw new Error(`A profile named "${name}" already exists.`);
        this.snapshotActiveJobPersona();
        const source = copyFromId ? this.list().find(p => p.id === copyFromId) : undefined;
        if (copyFromId && !source) throw new Error('The profile to copy from was not found.');
        const persona = source ? (source.persona ?? PersonaEngine.getInstance().exportState()) : {};
        const modes = ModesManager.getInstance().getModes();
        const generalId = modes.find(m => m.id === GENERAL_MODE_ID)?.id ?? modes.find(m => m.templateType === 'general')?.id ?? null;
        return this.save({
            ...input,
            id: undefined,
            name,
            kind: input.kind === 'other' ? 'other' : 'company',
            modeId: generalId,
            useProfile: true,
            persona,
        });
    }

    /** No profile in use (a Mode without a profile was chosen, or none). */
    public clearActive(): void {
        this.db().deleteAppState(ACTIVE_KEY);
    }

    /**
     * Delete a profile. A scholarship profile also deletes its own Mode when no other
     * profile uses it (never the built-in General mode).
     */
    public deleteProfile(id: string): { deletedModeId: string | null } {
        const preset = this.list().find(p => p.id === id);
        if (!preset) throw new Error('Profile not found');
        this.delete(id);
        const modeId = preset.modeId;
        const sharedByAnother = this.list().some(p => p.modeId === modeId);
        if (preset.kind !== 'scholarship' || !modeId || modeId === GENERAL_MODE_ID || sharedByAnother) {
            return { deletedModeId: null };
        }
        const modes = ModesManager.getInstance();
        const mode = modes.getModes().find(m => m.id === modeId);
        if (!mode || mode.templateType === 'general') return { deletedModeId: null };
        modes.deleteMode(modeId);
        return { deletedModeId: modeId };
    }

    /** Apply a preset: persist every setting, then push it into the running app. */
    public apply(id: string): InterviewPreset {
        if (!this.list().some(p => p.id === id)) throw new Error('Preset not found');
        // Keep the CV / JD of the job profile being left (uploads since it was applied).
        this.snapshotActiveJobPersona();
        const preset = this.list().find(p => p.id === id)!;

        const modes = ModesManager.getInstance();
        const modeExists = preset.modeId ? modes.getModes().some(m => m.id === preset.modeId) : false;
        modes.setActiveMode(modeExists ? preset.modeId : null);
        const active = modes.getActiveMode();
        this.hooks.onModeChanged?.(active?.id ?? null, active?.name ?? null);

        this.db().setAppState(PERSONA_MODE_KEY, preset.useProfile ? '1' : '0');
        SettingsManager.getInstance().set('knowledgeMode', preset.useProfile);

        this.db().saveCustomNotes(preset.customNotes);
        this.hooks.setCustomNotes?.(preset.customNotes);

        const creds = CredentialsManager.getInstance();
        if (this.hooks.setRecognitionLanguage) this.hooks.setRecognitionLanguage(preset.sttLanguage);
        else creds.setSttLanguage(preset.sttLanguage);
        if (this.hooks.setInterviewerRecognitionLanguage) this.hooks.setInterviewerRecognitionLanguage(preset.sttLanguageInterviewer);
        else creds.setSttLanguageInterviewer(preset.sttLanguageInterviewer);

        creds.setAiResponseLanguage(preset.aiResponseLanguage);
        this.hooks.setAiResponseLanguage?.(preset.aiResponseLanguage);

        SettingsManager.getInstance().set('sttKeyterms', preset.sttKeyterms);
        this.hooks.setSttKeyterms?.(preset.sttKeyterms);

        this.db().setAppState(ACTIVE_KEY, preset.id);
        this.persist(this.list().map(p => p.id === preset.id ? { ...p, lastAppliedAt: new Date().toISOString() } : p));
        if (preset.kind !== 'scholarship') this.loadJobPersona(preset.id);
        this.hooks.onApplied?.(preset);
        console.log(`[InterviewPresets] Applied "${preset.name}" (mode=${active?.name ?? 'none'}, profile=${preset.useProfile ? 'on' : 'off'}, stt=${preset.sttLanguage}/${preset.sttLanguageInterviewer || 'same'}, answer=${preset.aiResponseLanguage})`);
        return preset;
    }
}
