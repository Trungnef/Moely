import { EventEmitter } from 'events';

/**
 * English mode: the Listening switch.
 *
 * While Listening is on, the computer audio is a test recording, not someone
 * talking to the user: auto-answer stays quiet (the recording is full of
 * questions), and an answer asked for with a screenshot gets the recording's
 * transcript since Listening was switched on. Off = Speaking / normal behaviour.
 * Only takes effect while the active mode is an English mode.
 */
export interface EnglishListeningState {
    listening: boolean;
    /** When Listening was switched on (ms epoch), or null. */
    since: number | null;
}

// The build bundles every electron/*.ts file on its own, so this module can be
// loaded more than once in a process. One switch per process, kept on globalThis.
const INSTANCE_KEY = Symbol.for('natively.englishExamState');

export class EnglishExamState extends EventEmitter {
    private since: number | null = null;

    static getInstance(): EnglishExamState {
        const g = globalThis as any;
        if (!g[INSTANCE_KEY]) g[INSTANCE_KEY] = new EnglishExamState();
        return g[INSTANCE_KEY] as EnglishExamState;
    }

    getState(): EnglishListeningState {
        return { listening: this.since !== null, since: this.since };
    }

    /** Switching on again restarts the recording window (a new Listening part). */
    setListening(on: boolean, now: number = Date.now()): EnglishListeningState {
        this.since = on ? now : null;
        const state = this.getState();
        this.emit('changed', state);
        return state;
    }

    toggle(now: number = Date.now()): EnglishListeningState {
        return this.setListening(this.since === null, now);
    }
}

/** Template type of the active mode, or null (no mode / ModesManager unavailable). */
export function activeModeTemplateType(): string | null {
    try {
        const { ModesManager } = require('./ModesManager');
        return ModesManager.getInstance().getActiveMode()?.templateType ?? null;
    } catch {
        return null;
    }
}

export function isEnglishModeActive(): boolean {
    return activeModeTemplateType() === 'english';
}

/** English mode is active and Listening is switched on. */
export function isEnglishListeningActive(): boolean {
    return EnglishExamState.getInstance().getState().listening && isEnglishModeActive();
}

// Without Listening switched on, a screenshot answer in English mode still gets the
// computer audio of the last few minutes (the user may have forgotten the switch).
export const ENGLISH_DEFAULT_AUDIO_WINDOW_MS = 10 * 60 * 1000;
// Keep the newest part when a recording runs long (~40 min of speech).
export const ENGLISH_MAX_AUDIO_CHARS = 40_000;

export interface AudioLine { text: string; timestamp: number }

/**
 * The listening transcript block for an English screenshot answer. Lines are the
 * computer-audio (system audio) transcript, oldest first. Always returns a block:
 * an empty one tells the model nothing was captured.
 */
export function buildListeningTranscriptBlock(
    lines: ReadonlyArray<AudioLine>,
    opts: { listening: boolean; since: number; now?: number; maxChars?: number },
): string {
    const now = opts.now ?? Date.now();
    const maxChars = opts.maxChars ?? ENGLISH_MAX_AUDIO_CHARS;
    let text = lines
        .map(l => String(l.text ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n');
    let truncated = false;
    if (text.length > maxChars) {
        text = text.slice(text.length - maxChars);
        const nl = text.indexOf('\n');
        if (nl >= 0 && nl < 500) text = text.slice(nl + 1);
        truncated = true;
    }
    const minutes = Math.max(1, Math.round((now - opts.since) / 60000));
    const source = opts.listening
        ? `recording captured since Listening was switched on (${minutes} min ago)`
        : `computer audio from the last ${minutes} min (Listening switch is off)`;
    const body = text || '(no audio captured)';
    return `<listening_audio_transcript source="${source}"${truncated ? ' truncated="oldest part dropped"' : ''}>\n${body}\n</listening_audio_transcript>`;
}
