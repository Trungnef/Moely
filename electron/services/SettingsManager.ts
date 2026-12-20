import { app } from 'electron';
import fs from 'fs';
import path from 'path';

export interface AppSettings {
    // Only boot-critical or non-encrypted settings should live here.
    // In the future, other non-secret data like 'language' or 'theme'
    // can be moved here from CredentialsManager to allow early boot access.
    isUndetectable?: boolean;
    keepTrayIconInUndetectable?: boolean;
    disguiseMode?: 'terminal' | 'settings' | 'activity' | 'none';
    verboseLogging?: boolean;
    actionButtonMode?: 'recap' | 'brainstorm';
    groqFastTextMode?: boolean;
    codexCliEnabled?: boolean;
    codexCliPath?: string;
    codexCliModel?: string;
    codexCliFastModel?: string;
    codexCliTimeoutMs?: number;
    codexCliSandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
    knowledgeMode?: boolean;
    // Auto-answer once the interviewer finishes a question (end-of-turn detection). Default true.
    autoReplyOnFinal?: boolean;
    // Start generating on stable interim text before the turn ends (lower latency,
    // may answer half a question). Default false. Only applies with autoReplyOnFinal.
    speculativeAnswers?: boolean;
    // Domain terms boosted by streaming STT (Deepgram nova-3 keyterm prompting): names, acronyms, jargon.
    sttKeyterms?: string[];
    phoneMirrorEnabled?: boolean;
    phoneMirrorExposeOnLan?: boolean;
    localWhisperModel?: string;
    // Per-channel model overrides for local Whisper. When
    // localWhisperPerChannelEnabled is true, the two LocalWhisperSTT instances
    // pick their own model (mic / system) instead of sharing localWhisperModel.
    // Use case: tiny model for the user's own voice (predictable, fast) + a
    // larger one for system audio (varied accents / jargon).
    localWhisperPerChannelEnabled?: boolean;
    localWhisperModelMic?: string;
    localWhisperModelSystem?: string;
    // Settings › General › Answer length (electron/llm/answerLength.ts).
    // Absent = Smart (the app's default lengths, unchanged).
    answerLength?: 'shorter' | 'smart' | 'longer';
    // Set once the built-in English mode was added (ModesManager.ensureSeeded),
    // so a user who deletes it does not get it back on the next launch.
    englishModeSeeded?: boolean;
}

export class SettingsManager {
    private static instance: SettingsManager;
    private settings: AppSettings = {};
    private settingsPath: string;

    private constructor() {
        if (!app.isReady()) {
            throw new Error('[SettingsManager] Cannot initialize before app.whenReady()');
        }
        this.settingsPath = path.join(app.getPath('userData'), 'settings.json');
        this.loadSettings();
    }

    public static getInstance(): SettingsManager {
        if (!SettingsManager.instance) {
            SettingsManager.instance = new SettingsManager();
        }
        return SettingsManager.instance;
    }

    public get<K extends keyof AppSettings>(key: K): AppSettings[K] {
        return this.settings[key];
    }

    public set<K extends keyof AppSettings>(
        key: K,
        value: AppSettings[K],
        options: { requirePersistence?: boolean } = {},
    ): void {
        const settings = { ...this.settings, [key]: value };
        try {
            const tmpPath = this.settingsPath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2));
            fs.renameSync(tmpPath, this.settingsPath);
        } catch (error) {
            console.error('[SettingsManager] Failed to save settings:', error);
            if (options.requirePersistence) throw error;
        }
        this.settings = settings;
    }

    private loadSettings(): void {
        try {
            if (fs.existsSync(this.settingsPath)) {
                const data = fs.readFileSync(this.settingsPath, 'utf8');
                try {
                    const parsed = JSON.parse(data);
                    // Minimal validation to ensure it's an object before assigning
                    if (typeof parsed === 'object' && parsed !== null) {
                        this.settings = parsed;
                        console.log('[SettingsManager] Settings loaded successfully:', JSON.stringify(this.settings));
                    } else {
                        throw new Error('Settings JSON is not a valid object');
                    }
                } catch (parseError) {
                    console.error('[SettingsManager] Failed to parse settings.json. Continuing with empty settings. Error:', parseError);
                    this.settings = {};
                }
                console.log('[SettingsManager] Settings loaded');
            }
        } catch (e) {
            console.error('[SettingsManager] Failed to read settings file:', e);
            this.settings = {};
        }
    }
}
