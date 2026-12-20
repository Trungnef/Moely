// IntelligenceEngine.ts
// LLM mode routing and orchestration.
// Extracted from IntelligenceManager to decouple LLM logic from state management.

import { endsMidSentence, latestInterviewerQuestion, MID_SENTENCE_MAX_GAP_MS } from './llm/splitQuestionJoin';
import { wasSpokenOverOtherParty, turnsWithoutUserLines } from './llm/overlappingTurns';
import { userAskedOwnQuestionLast } from './llm/heardQuestion';
import { EventEmitter } from 'events';
import { LLMHelper } from './LLMHelper';
import { SessionTracker, TranscriptSegment, SuggestionTrigger, ContextItem } from './SessionTracker';
import {
    AnswerLLM, AssistLLM, BrainstormLLM, ClarifyLLM, CodeHintLLM, FollowUpLLM, RecapLLM,
    FollowUpQuestionsLLM, WhatToAnswerLLM,
    prepareTranscriptForWhatToAnswer, buildTemporalContext,
    AssistantResponse as LLMAssistantResponse, classifyIntent
} from './llm';

// Mode types
export type IntelligenceMode = 'idle' | 'assist' | 'what_to_say' | 'follow_up' | 'recap' | 'clarify' | 'manual' | 'follow_up_questions' | 'code_hint' | 'brainstorm';

// Refinement intent detection (refined to avoid false positives)
function detectRefinementIntent(userText: string): { isRefinement: boolean; intent: string } {
    const lowercased = userText.toLowerCase().trim();
    const refinementPatterns = [
        { pattern: /make it longer|expand on this|elaborate more/i, intent: 'expand' },
        { pattern: /rephrase that|say it differently|put it another way/i, intent: 'rephrase' },
        { pattern: /give me an example|provide an instance/i, intent: 'add_example' },
        { pattern: /make it more confident|be more assertive|sound stronger/i, intent: 'more_confident' },
        { pattern: /make it casual|be less formal|sound relaxed/i, intent: 'more_casual' },
        { pattern: /make it formal|be more professional|sound professional/i, intent: 'more_formal' },
        { pattern: /simplify this|make it simpler|explain specifically/i, intent: 'simplify' },
    ];

    for (const { pattern, intent } of refinementPatterns) {
        if (pattern.test(lowercased)) {
            return { isRefinement: true, intent };
        }
    }

    return { isRefinement: false, intent: '' };
}

// Events emitted by IntelligenceEngine
export interface IntelligenceModeEvents {
    'assist_update': (insight: string) => void;
    'suggested_answer': (answer: string, question: string, confidence: number) => void;
    'suggested_answer_token': (token: string, question: string, confidence: number) => void;
    'refined_answer': (answer: string, intent: string) => void;
    'refined_answer_token': (token: string, intent: string) => void;
    'recap': (summary: string) => void;
    'recap_token': (token: string) => void;
    'clarify': (clarification: string) => void;
    'clarify_token': (token: string) => void;
    'follow_up_questions_update': (questions: string) => void;
    'follow_up_questions_token': (token: string) => void;
    'manual_answer_started': () => void;
    'manual_answer_result': (answer: string, question: string) => void;
    'mode_changed': (mode: IntelligenceMode) => void;
    'error': (error: Error, mode: IntelligenceMode) => void;
    // ARCHITECTURE: dedicated channel for live negotiation coaching payloads.
    // Previously the coaching JSON was multiplexed into the suggested_answer
    // / suggested_answer_token streams as a sentinel-string, which forced the
    // renderer to JSON.parse every streaming token to detect the marker.
    // Splitting the channel removes that hack and gives coaching its own
    // typed payload.
    'negotiation_coaching': (payload: unknown) => void;
}

export class IntelligenceEngine extends EventEmitter {
    // Mode state
    private activeMode: IntelligenceMode = 'idle';

    // Mode-specific LLMs
    private answerLLM: AnswerLLM | null = null;
    private assistLLM: AssistLLM | null = null;
    private clarifyLLM: ClarifyLLM | null = null;
    private followUpLLM: FollowUpLLM | null = null;
    private recapLLM: RecapLLM | null = null;
    private followUpQuestionsLLM: FollowUpQuestionsLLM | null = null;
    private whatToAnswerLLM: WhatToAnswerLLM | null = null;
    private codeHintLLM: CodeHintLLM | null = null;
    private brainstormLLM: BrainstormLLM | null = null;

    // Concurrency tracking
    private assistCancellationToken: AbortController | null = null;
    private currentGenerationId: number = 0;

    // Keep reference to LLMHelper for client access
    private llmHelper: LLMHelper;

    // Reference to SessionTracker for context
    private session: SessionTracker;

    // Timestamps for tracking
    private lastTranscriptTime: number = 0;
    private lastTriggerTime: number = 0;
    private readonly triggerCooldown: number = 3000; // 3 seconds

    // Speculative inference: start LLM on high-confidence interviewer partials
    private speculativeTimer: ReturnType<typeof setTimeout> | null = null;
    private speculativeText: string | null = null;
    // epoch ms after which speculativeText is stale; Infinity while stream is still running
    private speculativeTextExpiry: number = Infinity;
    private readonly SPECULATIVE_DEBOUNCE_MS = 350;
    private readonly SPECULATIVE_MIN_WORDS = 7;
    private readonly SPECULATIVE_MIN_CONFIDENCE = 0.75;
    private readonly SPECULATIVE_SIMILARITY_THRESHOLD = 0.8;
    // How long a completed speculative answer stays eligible to be reused by the end-of-turn trigger
    private readonly SPECULATIVE_REUSE_WINDOW_MS = 15000;

    // End-of-turn detection: interviewer finals are aggregated into one question and
    // auto-answered once the interviewer stops talking.
    private turnFinals: string[] = [];
    private turnConfidences: number[] = [];
    private turnTimer: ReturnType<typeof setTimeout> | null = null;
    private lastUserSpeechTime = 0;
    private lastAutoQuestion = '';
    private lastAutoQuestionTime = 0;
    // Silence after the last interviewer final before we call the turn finished
    // (providers without endpoint events: Google, REST, local Whisper, ...).
    private readonly END_OF_TURN_SILENCE_MS = 1200;
    // Shorter grace when the provider already reported trailing silence (speech_final).
    private readonly END_OF_TURN_AFTER_SPEECH_FINAL_MS = 700;
    // Don't auto-answer while the user is already talking (barge-in / answering).
    private readonly USER_SPEAKING_SUPPRESS_MS = 1500;
    // 2 so that short panel questions ("Why Japan?") still fire; "Thank you." is
    // filtered by the prompt check, not the length check.
    private readonly AUTO_ANSWER_MIN_WORDS = 2;
    // Consecutive interviewer turns closer than this (and with no user speech between)
    // are treated as one question split by pauses.
    private turnChain: Array<{ text: string; endedAt: number; answered: boolean; midSentence?: boolean }> = [];
    private turnStartedAt = 0; // first interim/final of the turn being collected
    private readonly TURN_CHAIN_GAP_MS = 5000;
    private readonly TURN_CHAIN_MAX = 6;
    // Extra wait before answering a comment-style prompt (no question signal).
    private statementTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly STATEMENT_GRACE_MS = 1500;
    // A fragment the STT provider cut off mid-sentence ("... Can you") waits this long
    // for the rest of the sentence before it is answered as it stands (#773).
    private readonly MID_SENTENCE_GRACE_MS = 2500;
    // Interviewer words heard recently — used to recognise speaker→mic echo.
    private recentInterviewerWords: Array<{ words: Set<string>; at: number }> = [];
    private readonly ECHO_WINDOW_MS = 8000;
    // Echo reaches the mic while the interviewer is talking; the user's own reply starts
    // after they stop. A mic utterance that starts later than this after the interviewer's
    // last word is the user, even when it reuses the question's words.
    private readonly ECHO_START_GRACE_MS = 1000;
    private lastInterviewerSpeechAt = 0;
    private micUtteranceStartedAt = 0;
    // An auto-answer held back because the user was talking (e.g. the interviewer cut in
    // with "which datasets?"): it fires once the user pauses, unless they kept talking.
    private readonly DEFERRED_ANSWER_MAX_MS = 10000;
    private deferredAutoAnswer: { question: string; confidences: number[]; reason: string; at: number } | null = null;
    private deferredAutoAnswerTimer: ReturnType<typeof setInterval> | null = null;
    // Mic lines said over the interviewer (#775): the newest interviewer final, the user's
    // speech time from before the current mic utterance (restored when that utterance turns
    // out to be echo / crosstalk), and the overlapped lines kept out of answer transcripts.
    private lastInterviewerFinal: { text: string; timestamp: number } | null = null;
    private userUtteranceOpen = false;
    private userSpeechTimeBeforeUtterance = 0;
    // Newest text of the open mic utterance, re-checked as echo when the interviewer's turn ends.
    private openUserUtteranceText = '';
    private overlappedUserLines: Array<{ text: string; timestamp: number }> = [];
    private readonly AUTO_ANSWER_DEDUPE_MS = 20000;

    // The what-to-say answer currently streaming into the UI, so a newer generation
    // can close its bubble before streaming its own tokens (otherwise they merge).
    private streamingAnswer: { gen: number; text: string } | null = null;

    constructor(llmHelper: LLMHelper, session: SessionTracker) {
        super();
        this.llmHelper = llmHelper;
        this.session = session;
        this.initializeLLMs();

        // Dedicated channel: LLMHelper invokes this when KnowledgeOrchestrator
        // produces a live-negotiation-coaching payload. We forward it on the
        // typed 'negotiation_coaching' event — no in-band JSON sentinels.
        this.llmHelper.setNegotiationCoachingHandler((payload) => {
            this.emit('negotiation_coaching', payload);
        });
    }

    getLLMHelper(): LLMHelper {
        return this.llmHelper;
    }

    getRecapLLM(): RecapLLM | null {
        return this.recapLLM;
    }

    // ============================================
    // LLM Initialization
    // ============================================

    /**
     * Initialize or Re-Initialize mode-specific LLMs with shared Gemini client and Groq client
     * Must be called after API keys are updated.
     */
    initializeLLMs(): void {
        console.log(`[IntelligenceEngine] Initializing LLMs with LLMHelper`);
        this.answerLLM = new AnswerLLM(this.llmHelper);
        this.assistLLM = new AssistLLM(this.llmHelper);
        this.clarifyLLM = new ClarifyLLM(this.llmHelper);
        this.followUpLLM = new FollowUpLLM(this.llmHelper);
        this.recapLLM = new RecapLLM(this.llmHelper);
        this.followUpQuestionsLLM = new FollowUpQuestionsLLM(this.llmHelper);
        this.whatToAnswerLLM = new WhatToAnswerLLM(this.llmHelper);
        this.codeHintLLM = new CodeHintLLM(this.llmHelper);
        this.brainstormLLM = new BrainstormLLM(this.llmHelper);

        // Sync RecapLLM reference to SessionTracker for epoch compaction
        this.session.setRecapLLM(this.recapLLM);
    }

    reinitializeLLMs(): void {
        this.initializeLLMs();
    }

    // ============================================
    // Transcript Handling (delegates to SessionTracker)
    // ============================================

    private static wordsOf(text: string): Set<string> {
        // Unicode-aware so Vietnamese syllables ("giới", "thiệu") aren't split at diacritics
        return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
    }

    // Pure Jaccard on word sets. Deliberately NOT containment-weighted: a speculative
    // partial like "Can you explain how you would design" is fully contained in
    // "...design a rate limiter", yet its answer never saw "rate limiter".
    private static jaccardSimilarity(a: string, b: string): number {
        const setA = IntelligenceEngine.wordsOf(a);
        const setB = IntelligenceEngine.wordsOf(b);
        if (setA.size === 0 && setB.size === 0) return 1;
        let intersection = 0;
        setA.forEach(w => { if (setB.has(w)) intersection++; });
        return intersection / (setA.size + setB.size - intersection);
    }

    private static hasQuestionSignal(text: string): boolean {
        const t = text.trim();
        if (t.includes('?')) return true;
        if (/\b(what|how|why|where|when|which|who|whom|whose|can you|could you|would you|will you|do you|did you|have you|are you|were you|is there|are there|tell me|tell us|explain|describe|walk me through|walk us through|talk me through|talk about|give me|share|let's discuss|let's talk|please|elaborate|clarify|justify|compare|wonder|wondering|curious|concern|concerns|concerned|worried|worry|doubt|not sure|not convinced|skeptical|unclear|limitation|weakness|risk|your opinion|your thoughts|how about|what about|any idea|is it possible)\b/i.test(t)) return true;
        // Vietnamese (no \b — JS word boundaries don't understand diacritics)
        return /(\s(không|chưa|nhỉ|nhé|à|hả)\s*[.!]?$|gì|nào|tại sao|vì sao|thế nào|ra sao|làm sao|bao nhiêu|bao lâu|ở đâu|khi nào|hãy |kể (cho|về|lại)|giới thiệu|giải thích|mô tả|trình bày|chia sẻ|cho (tôi|mình|chị|anh|em|chúng tôi) biết|có thể|được không)/i.test(t);
    }

    /**
     * End-of-turn prompt test: a question, OR a longer challenge/opinion statement
     * that clearly expects a reply ("I think ContractNLI is quite different from
     * real manuals."). Short acknowledgements ("OK, thank you.") stay silent.
     */
    private static looksLikePrompt(text: string): boolean {
        if (IntelligenceEngine.hasQuestionSignal(text)) return true;
        const words = text.trim().split(/\s+/).filter(Boolean).length;
        // "your proposal/paper/…" also covers questions whose opener STT misheard
        // ("What is the main difference…" heard as "This is the main difference…").
        return words >= 8 && /\b(i think|i feel|i believe|it seems|seems|in my opinion|in my view|similar|different|difference|differs|between|but|however|actually|already|standard|simple|weak|strong|your (proposal|paper|research|plan|method|approach|work|study|results?|controller|experiments?|evaluation|benchmarks?))\b/i.test(text);
    }

    private getSetting<T>(key: string, fallback: T): T {
        try {
            const { SettingsManager } = require('./services/SettingsManager');
            const v = SettingsManager.getInstance().get(key);
            return (v === undefined || v === null) ? fallback : v as T;
        } catch {
            return fallback; // SettingsManager unavailable (tests / before app ready)
        }
    }

    /**
     * Auto-answer when the interviewer finishes a question. Default ON.
     * Off while English mode's Listening is on: the computer audio is then a test
     * recording full of questions, answered from a screenshot on request instead.
     */
    private isAutoReplyEnabled(): boolean {
        if (this.getSetting<boolean>('autoReplyOnFinal', true) === false) return false;
        return !this.isEnglishListening();
    }

    private isEnglishListening(): boolean {
        try {
            const { isEnglishListeningActive } = require('./services/EnglishExamState');
            return isEnglishListeningActive();
        } catch {
            return false;
        }
    }

    /**
     * English mode + screenshot: the computer audio as a listening transcript
     * (since Listening was switched on, else the last few minutes). null otherwise.
     */
    private buildEnglishExamContext(hasImages: boolean): { listeningTranscript: string } | null {
        if (!hasImages) return null;
        const listeningTranscript = this.getEnglishListeningTranscript();
        return listeningTranscript === null ? null : { listeningTranscript };
    }

    /**
     * English mode only: the <listening_audio_transcript> block (since Listening was
     * switched on, else the last few minutes of computer audio). null in other modes.
     */
    getEnglishListeningTranscript(): string | null {
        try {
            const exam = require('./services/EnglishExamState');
            if (!exam.isEnglishModeActive()) return null;
            const state = exam.EnglishExamState.getInstance().getState();
            const now = Date.now();
            const since = state.since ?? (now - exam.ENGLISH_DEFAULT_AUDIO_WINDOW_MS);
            const lines = this.session.getSystemAudioLinesSince(since);
            console.log(`[IntelligenceEngine] English mode answer — ${lines.length} audio line(s), listening=${state.listening}`);
            return exam.buildListeningTranscriptBlock(lines, { listening: state.listening, since, now });
        } catch (err: any) {
            console.warn('[IntelligenceEngine] English exam context unavailable:', err?.message);
            return null;
        }
    }

    /** Start answering on stable interim text before the turn ends. Default OFF (can answer half a question). */
    private isSpeculationEnabled(): boolean {
        return this.isAutoReplyEnabled() && this.getSetting<boolean>('speculativeAnswers', false) === true;
    }

    // Fires speculative LLM inference on a stable high-confidence interviewer partial.
    // Debounced so rapid word-by-word partials don't spawn multiple streams.
    private maybeSpeculate(segment: TranscriptSegment): void {
        if (!this.isSpeculationEnabled()) return;
        if (this.activeMode !== 'idle' && this.activeMode !== 'assist') return;

        // Snapshot values now — STT adapters may mutate the same segment object in place.
        const text = segment.text;
        const confidence = segment.confidence ?? 0;
        const words = text.trim().split(/\s+/).filter(Boolean);
        if (
            confidence < this.SPECULATIVE_MIN_CONFIDENCE ||
            words.length < this.SPECULATIVE_MIN_WORDS ||
            !IntelligenceEngine.hasQuestionSignal(text)
        ) return;

        if (this.speculativeTimer !== null) {
            clearTimeout(this.speculativeTimer);
        }

        this.speculativeTimer = setTimeout(() => {
            this.speculativeTimer = null;
            // Re-check mode: a high-priority mode may have started during the debounce window.
            if (this.activeMode !== 'idle' && this.activeMode !== 'assist') return;
            // A completed speculative result that was never claimed by a turn-end
            // trigger must not block speculation forever (previously it did, so
            // speculation only ever worked once per meeting).
            if (this.speculativeText !== null && Date.now() > this.speculativeTextExpiry) {
                this.speculativeText = null;
                this.speculativeTextExpiry = Infinity;
            }
            // Don't overwrite a speculative stream that is already in flight.
            if (this.speculativeText !== null) return;
            if (Date.now() - this.lastTriggerTime < this.triggerCooldown) return;
            console.log(`[IntelligenceEngine] Speculative inference fired on interim: "${text.substring(0, 60)}"`);
            this.runWhatShouldISay(text, confidence || 0.8, undefined, { speculative: true })
                .catch(err => console.error('[IntelligenceEngine] Speculative run error:', err));
        }, this.SPECULATIVE_DEBOUNCE_MS);
    }

    // ============================================
    // End-of-turn detection
    // ============================================

    private clearTurnTimer(): void {
        if (this.turnTimer !== null) {
            clearTimeout(this.turnTimer);
            this.turnTimer = null;
        }
    }

    private scheduleTurnEnd(delayMs: number): void {
        this.clearTurnTimer();
        this.turnTimer = setTimeout(() => {
            this.turnTimer = null;
            this.completeInterviewerTurn('silence');
        }, delayMs);
    }

    /** Provider end-of-utterance event (Deepgram UtteranceEnd, Soniox <end>). */
    handleUtteranceEnd(speaker: string): void {
        if (speaker !== 'interviewer' || this.turnFinals.length === 0) return;
        this.clearTurnTimer();
        this.completeInterviewerTurn('utterance_end');
    }

    private completeInterviewerTurn(reason: string): void {
        const fragment = this.turnFinals.join(' ').replace(/\s+/g, ' ').trim();
        const confidences = this.turnConfidences;
        const startedAt = this.turnStartedAt || Date.now();
        this.turnFinals = [];
        this.turnConfidences = [];
        this.turnStartedAt = 0;
        if (!fragment) return;

        // Slow / non-native speakers pause between clauses long enough to end a "turn"
        // ("In your paper," … "the explanation score improved by two points." … "So how
        // do you know …?"). Chain fragments that follow each other closely, with no user
        // speech in between, so the question answered is the whole question.
        const now = Date.now();
        const last = this.turnChain[this.turnChain.length - 1];
        // A fresh question ("What will you do …?") after an already-answered part of the
        // chain starts a new chain; a continuation ("And not just …?") extends it.
        const startsNewQuestion = /^(what|why|how|when|where|which|who|can|could|would|will|do|does|did|is|are|have|has|tell|please|let me|let's|i have another|another question|next question)\b/i.test(fragment);
        // Gap = silence between the previous fragment's end and this one's first word.
        // A fragment cut off mid-sentence keeps the chain open longer (upstream #773: 8 s).
        const chainGapMs = last?.midSentence ? Math.max(this.TURN_CHAIN_GAP_MS, MID_SENTENCE_MAX_GAP_MS) : this.TURN_CHAIN_GAP_MS;
        if (!last || startedAt - last.endedAt > chainGapMs || this.effectiveUserSpeechTime() > last.endedAt ||
            (startsNewQuestion && this.turnChain.some(f => f.answered))) {
            this.turnChain = [];
        }
        const midSentence = endsMidSentence(fragment);
        this.turnChain.push({ text: fragment, endedAt: now, answered: false, midSentence });
        if (this.turnChain.length > this.TURN_CHAIN_MAX) this.turnChain.shift();
        const question = this.turnChain.map(f => f.text).join(' ');

        if (!this.isAutoReplyEnabled()) return;

        if (midSentence) {
            // The provider ended a final mid-sentence ("...what would be a pseudo code? Can you"
            // | "think of?"). Wait for the rest: new interviewer speech cancels this timer and
            // the chain then carries this fragment into the full sentence. If nothing follows,
            // answer what was said.
            console.log(`[IntelligenceEngine] Turn ended (${reason}) mid-sentence — waiting for the rest: "${fragment.slice(-60)}"`);
            this.clearStatementTimer();
            this.statementTimer = setTimeout(() => {
                this.statementTimer = null;
                this.evaluateChainedTurn(fragment, question, confidences, `${reason}+midsentence`);
            }, this.MID_SENTENCE_GRACE_MS);
            return;
        }
        this.evaluateChainedTurn(fragment, question, confidences, reason);
    }

    /** Decide whether the (chained) turn is a prompt and answer it, now or after the statement grace. */
    private evaluateChainedTurn(fragment: string, question: string, confidences: number[], reason: string): void {
        if (!this.isAutoReplyEnabled()) return;

        if (question.split(/\s+/).filter(Boolean).length < this.AUTO_ANSWER_MIN_WORDS) return;
        // Fire on a fragment that is itself a prompt, or on a continuation of an earlier
        // prompt that has not been answered yet. Once the chain was answered, only a new
        // prompt fragment fires again — a trailing "Okay, great, thanks for that." never does.
        const chainAnswered = this.turnChain.some(f => f.answered);
        const isQuestion = IntelligenceEngine.hasQuestionSignal(fragment) ||
            (!chainAnswered && IntelligenceEngine.hasQuestionSignal(question));
        const isStatementPrompt = !isQuestion && (IntelligenceEngine.looksLikePrompt(fragment) ||
            (!chainAnswered && IntelligenceEngine.looksLikePrompt(question)));
        if (!isQuestion && !isStatementPrompt) {
            console.log(`[IntelligenceEngine] Turn ended (${reason}) without a question signal — not auto-answering: "${fragment.substring(0, 60)}"`);
            return;
        }
        if (isStatementPrompt) {
            // A comment ("…but the accuracy improved only by 0.5.") often leads into the
            // real question. Give the interviewer a moment; new speech cancels this and
            // the chain then carries the comment into the question.
            this.clearStatementTimer();
            this.statementTimer = setTimeout(() => {
                this.statementTimer = null;
                this.fireAutoAnswer(question, confidences, `${reason}+statement`);
            }, this.STATEMENT_GRACE_MS);
            return;
        }
        this.fireAutoAnswer(question, confidences, reason);
    }

    private deferAutoAnswer(question: string, confidences: number[], reason: string): void {
        this.deferredAutoAnswer = { question, confidences, reason, at: Date.now() };
        if (this.deferredAutoAnswerTimer === null) {
            this.deferredAutoAnswerTimer = setInterval(() => this.flushDeferredAutoAnswer(), 300);
        }
    }

    private clearDeferredAutoAnswer(): void {
        this.deferredAutoAnswer = null;
        if (this.deferredAutoAnswerTimer !== null) {
            clearInterval(this.deferredAutoAnswerTimer);
            this.deferredAutoAnswerTimer = null;
        }
    }

    /**
     * Fire a held-back answer once the user pauses. Dropped when the user kept talking
     * past DEFERRED_ANSWER_MAX_MS (they answered it themselves) or the interviewer
     * started a new turn (that turn decides).
     */
    private flushDeferredAutoAnswer(): void {
        const pending = this.deferredAutoAnswer;
        if (!pending) { this.clearDeferredAutoAnswer(); return; }
        if (Date.now() - pending.at > this.DEFERRED_ANSWER_MAX_MS || this.turnFinals.length > 0) {
            this.clearDeferredAutoAnswer();
            return;
        }
        if (Date.now() - this.effectiveUserSpeechTime() < this.USER_SPEAKING_SUPPRESS_MS) return;
        this.clearDeferredAutoAnswer();
        console.log(`[IntelligenceEngine] User paused — answering the held-back question: "${pending.question.substring(0, 60)}"`);
        this.fireAutoAnswer(pending.question, pending.confidences, `${pending.reason}+after-user`);
    }

    private rememberInterviewerSpeech(text: string): void {
        const now = Date.now();
        this.lastInterviewerSpeechAt = now;
        this.recentInterviewerWords.push({ words: IntelligenceEngine.wordsOf(text), at: now });
        this.recentInterviewerWords = this.recentInterviewerWords.filter(e => now - e.at <= this.ECHO_WINDOW_MS);
    }

    /**
     * Mic text that is mostly made of words the interviewer said in the last few
     * seconds is the speakers leaking into the mic, not the user speaking.
     */
    private isLikelyEcho(text: string): boolean {
        const now = Date.now();
        const recent = this.recentInterviewerWords.filter(e => now - e.at <= this.ECHO_WINDOW_MS);
        if (recent.length === 0) return false;
        // The user answering ("My main research question is...") reuses the question's
        // words, but starts after the interviewer stopped; echo starts while they talk.
        const startedAt = this.micUtteranceStartedAt || now;
        if (startedAt - this.lastInterviewerSpeechAt > this.ECHO_START_GRACE_MS) return false;
        const words = Array.from(IntelligenceEngine.wordsOf(text));
        if (words.length === 0) return false;
        const pool = new Set<string>();
        for (const e of recent) e.words.forEach(w => pool.add(w));
        const covered = words.filter(w => pool.has(w)).length / words.length;
        // Very short mic fragments ("okay", "so") are only echo while the interviewer is
        // actually talking; longer ones need most of their words to match.
        if (words.length <= 2) return covered === 1 && now - recent[recent.length - 1].at <= 1500;
        return covered >= 0.6;
    }

    /**
     * The current mic utterance ended. When it was not the user speaking (echo or a
     * line said over the interviewer), its interims must not count as user speech:
     * restore the speech time from before it started.
     */
    private closeUserUtterance(notTheUser: boolean): void {
        if (this.userUtteranceOpen && notTheUser) this.lastUserSpeechTime = this.userSpeechTimeBeforeUtterance;
        this.userUtteranceOpen = false;
        this.openUserUtteranceText = '';
    }

    /**
     * The user's speech time as the interviewer's turn ends. Without headphones the mic
     * can transcribe the interviewer's words before the loopback does, so the first mic
     * interims were not recognised as echo and counted as the user speaking; the mic final
     * that proves it is echo often lands after the turn is already evaluated, which broke
     * the question chain ("Can you" | "explain it in one sentence?"). Re-check the open
     * utterance now that the interviewer's words are known.
     */
    private effectiveUserSpeechTime(): number {
        if (this.userUtteranceOpen && this.openUserUtteranceText && this.isLikelyEcho(this.openUserUtteranceText)) {
            return this.userSpeechTimeBeforeUtterance;
        }
        return this.lastUserSpeechTime;
    }

    private clearStatementTimer(): void {
        if (this.statementTimer !== null) {
            clearTimeout(this.statementTimer);
            this.statementTimer = null;
        }
    }

    private fireAutoAnswer(question: string, confidences: number[], reason: string): void {
        if (!this.isAutoReplyEnabled()) return;
        if (Date.now() - this.effectiveUserSpeechTime() < this.USER_SPEAKING_SUPPRESS_MS) {
            console.log('[IntelligenceEngine] Turn ended while the user is speaking — holding the answer until they pause');
            this.deferAutoAnswer(question, confidences, reason);
            return;
        }
        this.clearDeferredAutoAnswer();
        // Don't interrupt explicit user-driven modes (manual chat, recap, code hint, ...)
        if (this.activeMode !== 'idle' && this.activeMode !== 'assist' && this.activeMode !== 'what_to_say') return;
        // Same question re-finalized / repeated within the dedupe window
        if (Date.now() - this.lastAutoQuestionTime < this.AUTO_ANSWER_DEDUPE_MS &&
            IntelligenceEngine.jaccardSimilarity(this.lastAutoQuestion, question) >= 0.8) {
            // Already answered moments ago — the chain counts as answered.
            for (const f of this.turnChain) f.answered = true;
            return;
        }
        this.lastAutoQuestion = question;
        this.lastAutoQuestionTime = Date.now();
        for (const f of this.turnChain) f.answered = true;

        const confidence = confidences.length
            ? Math.max(0.5, confidences.reduce((a, b) => a + b, 0) / confidences.length)
            : 0.8;
        console.log(`[IntelligenceEngine] Interviewer turn complete (${reason}) — auto-answering: "${question.substring(0, 80)}"`);
        this.handleSuggestionTrigger({ context: '', lastQuestion: question, confidence })
            .catch(err => console.error('[IntelligenceEngine] Auto-answer error:', err));
    }

    /**
     * Process transcript from native audio, and trigger follow-up if appropriate
     */
    handleTranscript(segment: TranscriptSegment, skipRefinementCheck: boolean = false): void {
        if (segment.speaker === 'interviewer' && segment.text.trim()) {
            this.rememberInterviewerSpeech(segment.text);
            if (segment.final) this.lastInterviewerFinal = { text: segment.text.trim(), timestamp: segment.timestamp };
        } else if (segment.speaker === 'user' && segment.text.trim() && this.micUtteranceStartedAt === 0) {
            this.micUtteranceStartedAt = Date.now();
        }
        if (segment.speaker === 'user' && this.isLikelyEcho(segment.text)) {
            // Without headphones the mic re-captures the interviewer from the speakers.
            // Treating that as the user talking blocked every auto-answer (user-speaking
            // suppression) and duplicated the interviewer's words as "ME" in the context.
            if (segment.final) {
                console.log(`[IntelligenceEngine] Ignoring mic echo of interviewer: "${segment.text.substring(0, 60)}"`);
                // Earlier interims of this utterance may not have looked like echo yet.
                this.closeUserUtterance(true);
                this.micUtteranceStartedAt = 0;
            }
            return;
        }

        // Issue #775: a mic final that lands sooner after the interviewer's final than it
        // takes to say it was spoken over them (crosstalk, or their words re-transcribed
        // differently, which the word-overlap echo check above cannot see). It is not the
        // user speaking up: it does not suppress or break the auto-answer chain, is not a
        // follow-up request, and stays out of answer transcripts. The session keeps it.
        let spokenOverInterviewer = false;
        if (segment.speaker === 'user' && segment.text.trim()) {
            if (!this.userUtteranceOpen) {
                this.userUtteranceOpen = true;
                this.userSpeechTimeBeforeUtterance = this.lastUserSpeechTime;
            }
            if (!segment.final) this.openUserUtteranceText = segment.text.trim();
            if (segment.final) {
                spokenOverInterviewer = wasSpokenOverOtherParty(
                    { text: segment.text, timestamp: segment.timestamp },
                    this.lastInterviewerFinal,
                );
                this.closeUserUtterance(spokenOverInterviewer);
                if (spokenOverInterviewer) {
                    console.log(`[IntelligenceEngine] Mic line overlapped the interviewer (${segment.timestamp - (this.lastInterviewerFinal?.timestamp ?? 0)}ms after their final) — not treated as the user's turn: "${segment.text.substring(0, 60)}"`);
                    this.overlappedUserLines.push({ text: segment.text.trim(), timestamp: segment.timestamp });
                    if (this.overlappedUserLines.length > 20) this.overlappedUserLines.shift();
                }
            }
        }

        const result = this.session.handleTranscript(segment);
        this.lastTranscriptTime = Date.now();

        if (segment.speaker === 'interviewer') {
            // Interviewer kept talking after a comment — wait for the real question.
            if (segment.text.trim()) {
                this.clearStatementTimer();
                if (this.turnStartedAt === 0) this.turnStartedAt = Date.now();
            }
            if (!segment.final) {
                // Interviewer is still talking — hold the turn open.
                if (this.turnFinals.length > 0 && segment.text.trim()) this.clearTurnTimer();
                this.maybeSpeculate(segment);
            } else {
                if (this.speculativeTimer !== null) {
                    // Final arrived — cancel debounce; the turn-end trigger does the similarity check
                    clearTimeout(this.speculativeTimer);
                    this.speculativeTimer = null;
                }
                const text = segment.text.trim();
                if (text) {
                    this.turnFinals.push(text);
                    this.turnConfidences.push(segment.confidence ?? 0.8);
                    this.scheduleTurnEnd(segment.speechFinal
                        ? this.END_OF_TURN_AFTER_SPEECH_FINAL_MS
                        : this.END_OF_TURN_SILENCE_MS);
                }
            }
        } else if (segment.speaker === 'user' && segment.text.trim() && !spokenOverInterviewer) {
            this.lastUserSpeechTime = Date.now();
        }
        if (segment.speaker === 'user' && segment.final) this.micUtteranceStartedAt = 0;

        // Check for follow-up intent if user is speaking
        if (result && !skipRefinementCheck && !spokenOverInterviewer && result.role === 'user' && this.session.getLastAssistantMessage()) {
            const { isRefinement, intent } = detectRefinementIntent(segment.text.trim());
            if (isRefinement) {
                this.runFollowUp(intent, segment.text.trim());
            }
        }
    }

    /**
     * Auto-trigger path: called by end-of-turn detection with the aggregated
     * interviewer question. Reuses a matching speculative answer if one exists.
     */
    async handleSuggestionTrigger(trigger: SuggestionTrigger): Promise<void> {
        if (trigger.confidence < 0.5) return;

        // If a speculative stream answered (or is answering) this question, reuse it.
        if (this.speculativeText !== null) {
            const expired = Date.now() > this.speculativeTextExpiry;
            const stale = expired || !trigger.lastQuestion; // empty question — reject conservatively
            if (!stale) {
                const similarity = IntelligenceEngine.jaccardSimilarity(this.speculativeText, trigger.lastQuestion);
                this.speculativeText = null;
                this.speculativeTextExpiry = Infinity;
                if (similarity >= this.SPECULATIVE_SIMILARITY_THRESHOLD) {
                    console.log(`[IntelligenceEngine] Speculative stream accepted (Jaccard=${similarity.toFixed(2)}) — continuing`);
                    this.lastTriggerTime = Date.now();
                    return;
                }
                console.log(`[IntelligenceEngine] Speculative stream rejected (Jaccard=${similarity.toFixed(2)}) — restarting`);
            } else {
                console.log(`[IntelligenceEngine] Speculative result discarded (expired=${expired}, noQuestion=${!trigger.lastQuestion})`);
                this.speculativeText = null;
                this.speculativeTextExpiry = Infinity;
            }
        }

        // The interviewer finished a new question — answer it now even if the previous
        // answer is still streaming (runWhatShouldISay supersedes it).
        await this.runWhatShouldISay(trigger.lastQuestion, trigger.confidence, undefined, { skipCooldown: true });
    }

    // ============================================
    // Mode Executors
    // ============================================

    /**
     * MODE 1: Assist (Passive)
     * Low-priority observational insights
     */
    async runAssistMode(): Promise<string | null> {
        if (this.activeMode !== 'idle' && this.activeMode !== 'assist') {
            return null;
        }

        if (this.assistCancellationToken) {
            this.assistCancellationToken.abort();
        }

        this.assistCancellationToken = new AbortController();
        this.setMode('assist');

        try {
            if (!this.assistLLM) {
                this.setMode('idle');
                return null;
            }

            const context = this.session.getFormattedContext(60);
            if (!context) {
                this.setMode('idle');
                return null;
            }

            const insight = await this.assistLLM.generate(context);

            if (this.assistCancellationToken?.signal.aborted) {
                return null;
            }

            if (insight) {
                this.emit('assist_update', insight);
            }
            this.setMode('idle');
            return insight;

        } catch (error) {
            if ((error as Error).name === 'AbortError') {
                return null;
            }
            this.emit('error', error as Error, 'assist');
            this.setMode('idle');
            return null;
        }
    }

    // Transcript/time window used for answers. SessionTracker keeps at least this much.
    private readonly ANSWER_CONTEXT_SECONDS = 360;

    /**
     * Close the UI bubble of an answer that is being superseded, so the next
     * generation's tokens start a fresh bubble instead of appending to it.
     */
    private closeSupersededAnswer(): void {
        const prev = this.streamingAnswer;
        this.streamingAnswer = null;
        if (prev && prev.text.trim()) {
            this.emit('suggested_answer', prev.text.trimEnd() + ' …', 'superseded', 0);
        }
    }

    /**
     * MODE 2: What Should I Say (Primary)
     * Manual trigger - uses clean transcript pipeline for question inference
     * NEVER returns null - always provides a usable response
     */
    async runWhatShouldISay(question?: string, confidence: number = 0.8, imagePaths?: string[], options?: { speculative?: boolean; skipCooldown?: boolean }): Promise<string | null> {
        const now = Date.now();
        const isSpeculative = options?.speculative === true;
        const skipCooldown = options?.skipCooldown === true;

        // Cooldown bypass: explicit images (user intent), speculative pre-fetch, or test harness.
        const hasImages = imagePaths && imagePaths.length > 0;
        if (!hasImages && !isSpeculative && !skipCooldown && now - this.lastTriggerTime < this.triggerCooldown) {
            return null;
        }

        if (this.assistCancellationToken) {
            this.assistCancellationToken.abort();
            this.assistCancellationToken = null;
        }

        this.setMode('what_to_say');
        // Speculative runs don't stamp lastTriggerTime at start — the cooldown slot
        // is reserved for the real trigger. We stamp it only on successful completion.
        if (!isSpeculative) {
            this.lastTriggerTime = now;
        }
        // Record the question text so handleSuggestionTrigger can do Jaccard comparison.
        // Expiry stays at Infinity while the stream is running — set to a close window only on completion.
        if (isSpeculative) {
            this.speculativeText = question ?? null;
            this.speculativeTextExpiry = Infinity;
        }

        try {
            if (!this.whatToAnswerLLM) {
                if (!this.answerLLM) {
                    if (isSpeculative) { this.speculativeText = null; this.speculativeTextExpiry = Infinity; }
                    this.setMode('idle');
                    return "Please configure your API Keys in Settings to use this feature.";
                }
                const context = this.session.getFormattedContext(this.ANSWER_CONTEXT_SECONDS);
                const answer = await this.answerLLM.generate(question || '', context);
                if (answer) {
                    this.session.addAssistantMessage(answer);
                    this.emit('suggested_answer', answer, question || 'inferred', confidence);
                }
                if (isSpeculative) {
                    this.speculativeText = null;
                    this.speculativeTextExpiry = Infinity;
                    this.lastTriggerTime = Date.now();
                }
                this.setMode('idle');
                return answer || "Could you repeat that? I want to make sure I address your question properly.";
            }

            // Claim a generation id BEFORE any await: a manual click that lands while this
            // run is still classifying intent must supersede it, not the other way round.
            const generationId = ++this.currentGenerationId;
            this.closeSupersededAnswer();

            const contextItems = this.session.getContext(this.ANSWER_CONTEXT_SECONDS);

            // Inject latest interim transcript if available
            const lastInterim = this.session.getLastInterimInterviewer();
            if (lastInterim && lastInterim.text.trim().length > 0) {
                const lastItem = contextItems[contextItems.length - 1];
                const isDuplicate = lastItem &&
                    lastItem.role === 'interviewer' &&
                    (lastItem.text === lastInterim.text || Math.abs(lastItem.timestamp - lastInterim.timestamp) < 1000);

                if (!isDuplicate) {
                    console.log(`[IntelligenceEngine] Injecting interim transcript: "${lastInterim.text.substring(0, 50)}..."`);
                    contextItems.push({
                        role: 'interviewer',
                        text: lastInterim.text,
                        timestamp: lastInterim.timestamp
                    });
                }
            }

            // Mic lines said over the interviewer (#775) stay out of this answer's transcript:
            // kept in, "[ME]: <crosstalk>" still steered answers away from the interviewer's question.
            const transcriptTurns = turnsWithoutUserLines(contextItems.map(item => ({
                role: item.role,
                text: item.text,
                timestamp: item.timestamp
            })), this.overlappedUserLines);

            // 20 turns ≈ the last few Q&A exchanges; older material comes in via the session summary.
            const preparedTranscript = prepareTranscriptForWhatToAnswer(transcriptTurns, 20);

            const temporalContext = buildTemporalContext(
                contextItems,
                this.session.getAssistantResponseHistory(),
                this.ANSWER_CONTEXT_SECONDS
            );

            // Classify the question being answered. For auto/speculative triggers that is
            // the aggregated/partial text; the last *final* turn is often the previous question.
            // Manual press: the latest interviewer turn, rejoined when the STT provider split
            // it mid-sentence ("... Can you" | "think of?", #773).
            const intentSource = (question && question.trim())
                ? question
                : (latestInterviewerQuestion(transcriptTurns) ?? this.session.getLastInterviewerTurn());
            const intentResult = await classifyIntent(
                intentSource,
                preparedTranscript,
                this.session.getAssistantResponseHistory().length
            );

            console.log(`[IntelligenceEngine] Temporal RAG: ${temporalContext.previousResponses.length} responses, tone: ${temporalContext.toneSignals[0]?.type || 'neutral'}, intent: ${intentResult.intent}${imagePaths?.length ? `, with ${imagePaths.length} image(s)` : ''}`);

            let fullAnswer = "";
            let streamAborted = this.currentGenerationId !== generationId;
            if (!streamAborted) this.streamingAnswer = { gen: generationId, text: '' };
            // RC-03 fix: hold a reference to the generator so we can call .return()
            // to properly terminate the network request when a new generation starts.
            const sessionDigest = this.session.getEarlierSessionDigest(this.ANSWER_CONTEXT_SECONDS);
            // The heard question goes to the model as <current_turn> with who said it (#777):
            // "how long is your sprint?" is about the user's side, not asked by the user.
            // Auto-answer / speculation pass the interviewer's question. On a manual press the
            // latest interviewer question is used, unless the user asked a question of their
            // own after it (a repeat of the interviewer's question while thinking does not
            // count) — then nothing is pinned and the model reads the transcript as before.
            // English mode + screenshot: the exercise on screen is the question, and the
            // computer audio is a listening recording, not a question to pin.
            const englishExam = this.buildEnglishExamContext(Boolean(hasImages));
            const heardQuestion = englishExam ? undefined : (question && question.trim())
                ? question
                : (userAskedOwnQuestionLast(transcriptTurns) ? undefined : (intentSource || undefined));
            const stream = streamAborted ? null : this.whatToAnswerLLM.generateStream(
                preparedTranscript, temporalContext, intentResult, imagePaths, intentSource || undefined, sessionDigest,
                heardQuestion, englishExam ?? undefined
            );

            if (stream) {
                for await (const token of stream) {
                    if (this.currentGenerationId !== generationId) {
                        console.log('[IntelligenceEngine] _what_to_say stream aborted by new generation');
                        // RC-03 fix: .return() signals the generator to clean up and stops
                        // the underlying network request (SDK generators honour this).
                        await stream.return(undefined);
                        streamAborted = true;
                        break;
                    }
                    this.emit('suggested_answer_token', token, question || 'inferred', confidence);
                    if (this.streamingAnswer?.gen === generationId) this.streamingAnswer.text += token;
                    fullAnswer += token;
                }
            }

            if (streamAborted) {
                // Aborted — the newer generation already closed our UI bubble and owns
                // the mode, so don't touch either.
                if (isSpeculative) {
                    this.speculativeText = null;
                    this.speculativeTextExpiry = Infinity;
                    // Stamp lastTriggerTime so the real trigger that caused this abort
                    // doesn't allow a rapid second trigger within the cooldown window.
                    this.lastTriggerTime = Date.now();
                }
                return null;
            }
            if (this.streamingAnswer?.gen === generationId) this.streamingAnswer = null;

            if (!fullAnswer || fullAnswer.trim().length < 5) {
                fullAnswer = "Could you repeat that? I want to make sure I address your question properly.";
            }

            this.session.addAssistantMessage(fullAnswer);

            this.session.pushUsage({
                type: 'assist',
                timestamp: Date.now(),
                question: question || 'What to Answer',
                answer: fullAnswer
            });

            // CQ-05 fix: only emit the "complete" event after a non-aborted stream.
            // The renderer already has all tokens — this is for metadata only (e.g. copying, history).
            this.emit('suggested_answer', fullAnswer, question || 'What to Answer', confidence);

            // Speculative stream completed before the real trigger arrived.
            // Stamp lastTriggerTime to block a duplicate re-run when the trigger fires.
            // Set a close expiry window so speculativeText auto-clears if the trigger never arrives.
            if (isSpeculative) {
                this.lastTriggerTime = Date.now();
                this.speculativeTextExpiry = this.lastTriggerTime + this.SPECULATIVE_REUSE_WINDOW_MS;
            }

            this.setMode('idle');
            return fullAnswer;

        } catch (error) {
            if (isSpeculative) { this.speculativeText = null; this.speculativeTextExpiry = Infinity; }
            this.streamingAnswer = null;
            this.emit('error', error as Error, 'what_to_say');
            this.setMode('idle');
            return "Could you repeat that? I want to make sure I address your question properly.";
        }
    }

    /**
     * MODE 3: Follow-Up (Refinement)
     * Modify the last assistant message
     */
    async runFollowUp(intent: string, userRequest?: string): Promise<string | null> {
        console.log(`[IntelligenceEngine] runFollowUp called with intent: ${intent}`);
        const lastMsg = this.session.getLastAssistantMessage();
        if (!lastMsg) {
            console.warn('[IntelligenceEngine] No lastAssistantMessage found for follow-up');
            return null;
        }

        this.setMode('follow_up');

        try {
            if (!this.followUpLLM) {
                console.error('[IntelligenceEngine] FollowUpLLM not initialized');
                this.setMode('idle');
                return null;
            }

            const context = this.session.getFormattedContext(60);
            const refinementRequest = userRequest || intent;

            const generationId = ++this.currentGenerationId;
            let fullRefined = "";
            const stream = this.followUpLLM.generateStream(
                lastMsg,
                refinementRequest,
                context
            );
            let streamAborted = false;

            for await (const token of stream) {
                if (this.currentGenerationId !== generationId) {
                    console.log('[IntelligenceEngine] _follow_up stream aborted by new generation');
                    await stream.return(undefined);
                    streamAborted = true;
                    break;
                }
                this.emit('refined_answer_token', token, intent);
                fullRefined += token;
            }

            if (!streamAborted && fullRefined) {
                this.session.addAssistantMessage(fullRefined);
                this.emit('refined_answer', fullRefined, intent);

                const intentMap: Record<string, string> = {
                    'expand': 'Expand Answer',
                    'rephrase': 'Rephrase Answer',
                    'add_example': 'Add Example',
                    'more_confident': 'Make More Confident',
                    'more_casual': 'Make More Casual',
                    'more_formal': 'Make More Formal',
                    'simplify': 'Simplify Answer'
                };

                const displayQuestion = userRequest || intentMap[intent] || `Refining: ${intent}`;

                this.session.pushUsage({
                    type: 'followup',
                    timestamp: Date.now(),
                    question: displayQuestion,
                    answer: fullRefined
                });
            }

            this.setMode('idle');
            return fullRefined;

        } catch (error) {
            this.emit('error', error as Error, 'follow_up');
            this.setMode('idle');
            return null;
        }
    }

    /**
     * MODE 4: Recap (Summary)
     * Neutral conversation summary
     */
    async runRecap(): Promise<string | null> {
        console.log('[IntelligenceEngine] runRecap called');
        this.setMode('recap');

        try {
            if (!this.recapLLM) {
                console.error('[IntelligenceEngine] RecapLLM not initialized');
                this.setMode('idle');
                return null;
            }

            const context = this.session.getFormattedContext(120);
            if (!context) {
                console.warn('[IntelligenceEngine] No context available for recap');
                this.setMode('idle');
                return null;
            }

            const generationId = ++this.currentGenerationId;
            let fullSummary = "";
            const stream = this.recapLLM.generateStream(context);
            let streamAborted = false;

            for await (const token of stream) {
                if (this.currentGenerationId !== generationId) {
                    console.log('[IntelligenceEngine] _recap stream aborted by new generation');
                    await stream.return(undefined);
                    streamAborted = true;
                    break;
                }
                this.emit('recap_token', token);
                fullSummary += token;
            }

            // Only emit final if not aborted
            if (!streamAborted && fullSummary && this.currentGenerationId === generationId) {
                this.emit('recap', fullSummary);

                // Track recap as an assistant message so "make it shorter" / other
                // refinements can target it via FollowUpLLM (which reads the last
                // assistant message).
                this.session.addAssistantMessage(fullSummary);

                this.session.pushUsage({
                    type: 'chat',
                    timestamp: Date.now(),
                    question: 'Recap Meeting',
                    answer: fullSummary
                });
            }
            if (this.currentGenerationId === generationId) {
                this.setMode('idle');
            }
            return fullSummary;

        } catch (error) {
            this.emit('error', error as Error, 'recap');
            this.setMode('idle');
            return null;
        }
    }

    /**
     * MODE: Clarify
     * Ask a clarifying question to the interviewer
     */
    async runClarify(): Promise<string | null> {
        console.log('[IntelligenceEngine] runClarify called');
        this.setMode('clarify');

        try {
            if (!this.clarifyLLM) {
                console.error('[IntelligenceEngine] ClarifyLLM not initialized');
                this.setMode('idle');
                return null;
            }

            const rawContext = this.session.getFormattedContext(180);
            // If no transcript yet, use a generic prompt — the LLM will ask a scoping question
            const context = rawContext || '[No transcript available yet. The candidate just joined the interview. Generate an opening clarifying question to understand the scope and constraints of the upcoming problem.]';

            const generationId = ++this.currentGenerationId;
            let fullClarification = "";
            const stream = this.clarifyLLM.generateStream(context);
            let streamAborted = false;

            for await (const token of stream) {
                if (this.currentGenerationId !== generationId) {
                    console.log('[IntelligenceEngine] _clarify stream aborted by new generation');
                    await stream.return(undefined);
                    streamAborted = true;
                    break;
                }
                this.emit('clarify_token', token);
                fullClarification += token;
            }

            if (streamAborted) {
                this.setMode('idle');
                return null;
            }

            // Only update history and emit final if not aborted
            if (fullClarification && this.currentGenerationId === generationId) {
                this.emit('clarify', fullClarification);
                this.session.addAssistantMessage(fullClarification);

                this.session.pushUsage({
                    type: 'chat',
                    timestamp: Date.now(),
                    question: 'Clarify Question',
                    answer: fullClarification
                });
            }
            if (this.currentGenerationId === generationId) {
                this.setMode('idle');
            }
            return fullClarification;

        } catch (error) {
            this.emit('error', error as Error, 'clarify');
            this.setMode('idle');
            return null;
        }
    }

    /**
     * MODE 6: Follow-Up Questions
     * Suggest strategic questions for the user to ask
     */
    async runFollowUpQuestions(): Promise<string | null> {
        console.log('[IntelligenceEngine] runFollowUpQuestions called');
        this.setMode('follow_up_questions');

        try {
            if (!this.followUpQuestionsLLM) {
                console.error('[IntelligenceEngine] FollowUpQuestionsLLM not initialized');
                this.setMode('idle');
                return null;
            }

            const context = this.session.getFormattedContext(120);
            if (!context) {
                console.warn('[IntelligenceEngine] No context available for follow-up questions');
                this.setMode('idle');
                return null;
            }

            const generationId = ++this.currentGenerationId;
            let fullQuestions = "";
            const stream = this.followUpQuestionsLLM.generateStream(context);
            let streamAborted = false;

            for await (const token of stream) {
                if (this.currentGenerationId !== generationId) {
                    console.log('[IntelligenceEngine] _follow_up_questions stream aborted by new generation');
                    await stream.return(undefined);
                    streamAborted = true;
                    break;
                }
                this.emit('follow_up_questions_token', token);
                fullQuestions += token;
            }

            if (streamAborted) {
                this.setMode('idle');
                return null;
            }

            if (fullQuestions && this.currentGenerationId === generationId) {
                this.emit('follow_up_questions_update', fullQuestions);
                this.session.pushUsage({
                    type: 'followup_questions',
                    timestamp: Date.now(),
                    question: 'Generate Follow-up Questions',
                    answer: fullQuestions
                });
            }
            if (this.currentGenerationId === generationId) {
                this.setMode('idle');
            }
            return fullQuestions;

        } catch (error) {
            this.emit('error', error as Error, 'follow_up_questions');
            this.setMode('idle');
            return null;
        }
    }

    /**
     * MODE 5: Manual Answer (Fallback)
     * Explicit bypass when auto-detection fails
     */
    async runManualAnswer(question: string): Promise<string | null> {
        this.emit('manual_answer_started');
        this.setMode('manual');

        try {
            if (!this.answerLLM) {
                this.setMode('idle');
                return null;
            }

            const context = this.session.getFormattedContext(120);
            const answer = await this.answerLLM.generate(question, context);

            if (answer) {
                this.session.addAssistantMessage(answer);
                this.emit('manual_answer_result', answer, question);

                this.session.pushUsage({
                    type: 'chat',
                    timestamp: Date.now(),
                    question: question,
                    answer: answer
                });
            }

            this.setMode('idle');
            return answer;

        } catch (error) {
            this.emit('error', error as Error, 'manual');
            this.setMode('idle');
            return null;
        }
    }

    /**
     * MODE 7: Code Hint (Live Code Reviewer)
     * Analyzes a screenshot of partially written code against the detected/provided question
     * and returns a short targeted hint. Question comes from (priority order):
     *   1. problemStatement passed in from ipcHandler (screenshot extraction — highest confidence)
     *   2. session.detectedCodingQuestion (detected from interviewer transcript)
     *   3. transcriptContext (last N seconds of conversation — fallback for inference)
     */
    async runCodeHint(imagePaths?: string[], problemStatement?: string): Promise<string | null> {
        if (this.assistCancellationToken) {
            this.assistCancellationToken.abort();
            this.assistCancellationToken = null;
        }

        this.setMode('code_hint');

        try {
            if (!this.codeHintLLM) {
                this.setMode('idle');
                return "Please configure your API Keys in Settings to use this feature.";
            }

            // Resolve question context from available sources (priority order)
            const sessionQuestion = this.session.getDetectedCodingQuestion();
            const questionContext = problemStatement ?? sessionQuestion.question ?? null;
            const questionSource = problemStatement
                ? 'screenshot'
                : sessionQuestion.source;

            // Pull transcript as fallback context when no question is pinned
            const transcriptContext = questionContext === null
                ? this.session.getFormattedContext(180)
                : null;

            console.log(`[IntelligenceEngine] Code hint — question source: ${questionContext ? (questionSource ?? 'passed') : 'none'}, transcript lines: ${transcriptContext ? transcriptContext.split('\n').length : 0}, images: ${imagePaths?.length ?? 0}`);

            const generationId = ++this.currentGenerationId;
            let fullHint = "";
            const stream = this.codeHintLLM.generateStream(
                imagePaths,
                questionContext ?? undefined,
                questionSource,
                transcriptContext ?? undefined
            );

            for await (const token of stream) {
                if (this.currentGenerationId !== generationId) {
                    console.log('[IntelligenceEngine] code_hint stream aborted by new generation');
                    break;
                }
                this.emit('suggested_answer_token', token, 'Code Hint', 1.0);
                fullHint += token;
            }

            if (!fullHint || fullHint.trim().length < 5) {
                fullHint = "I couldn't detect any code in the screenshot. Try screenshotting your code editor directly.";
            }

            this.session.addAssistantMessage(fullHint);
            this.session.pushUsage({
                type: 'assist',
                timestamp: Date.now(),
                question: 'Code Hint',
                answer: fullHint
            });

            this.emit('suggested_answer', fullHint, 'Code Hint', 1.0);
            this.setMode('idle');
            return fullHint;

        } catch (error) {
            this.emit('error', error as Error, 'code_hint');
            this.setMode('idle');
            return null;
        }
    }

    /**
     * MODE 8: Brainstorm (Strategic Approach Generator)
     * Generates a spoken script outlining 2-3 problem-solving approaches with trade-offs.
     */
    async runBrainstorm(imagePaths?: string[], problemStatement?: string): Promise<string | null> {
        if (this.assistCancellationToken) {
            this.assistCancellationToken.abort();
            this.assistCancellationToken = null;
        }

        this.setMode('brainstorm');

        try {
            if (!this.brainstormLLM) {
                this.setMode('idle');
                return "Please configure your API Keys in Settings to use this feature.";
            }

            let context = this.session.getFormattedContext(180);
            // Prepend the problem statement so the LLM knows exactly what to brainstorm
            const resolvedProblem = problemStatement?.trim() ||
                this.session.getDetectedCodingQuestion().question?.trim();

            if (!context.trim() && !resolvedProblem && (!imagePaths || imagePaths.length === 0)) {
                this.setMode('idle');
                const msg = "There's nothing to brainstorm right now. Make sure your question is visible or spoken aloud, then try again.";
                this.session.addAssistantMessage(msg);
                this.emit('suggested_answer', msg, 'Brainstorming Approaches', 1.0);
                return msg;
            }

            if (resolvedProblem) {
                context = `<problem_statement>\n${resolvedProblem}\n</problem_statement>\n\n${context}`;
            }
            const generationId = ++this.currentGenerationId;
            let fullResult = "";
            const stream = this.brainstormLLM.generateStream(context, imagePaths);
            let streamAborted = false;

            for await (const token of stream) {
                if (this.currentGenerationId !== generationId) {
                    console.log('[IntelligenceEngine] brainstorm stream aborted by new generation');
                    await stream.return(undefined);
                    streamAborted = true;
                    break;
                }
                this.emit('suggested_answer_token', token, 'Brainstorming Approaches', 1.0);
                fullResult += token;
            }

            if (streamAborted) {
                this.setMode('idle');
                return null;
            }

            if (!fullResult || fullResult.trim().length < 5) {
                fullResult = "I couldn't generate brainstorm approaches. Make sure your question is visible and try again.";
            }

            this.session.addAssistantMessage(fullResult);
            this.session.pushUsage({
                type: 'assist',
                timestamp: Date.now(),
                question: 'Brainstorm',
                answer: fullResult
            });

            this.emit('suggested_answer', fullResult, 'Brainstorming Approaches', 1.0);
            this.setMode('idle');
            return fullResult;

        } catch (error) {
            this.emit('error', error as Error, 'brainstorm');
            this.setMode('idle');
            return null;
        }
    }

    // ============================================
    // State Management
    // ============================================

    private setMode(mode: IntelligenceMode): void {
        if (this.activeMode !== mode) {
            this.activeMode = mode;
            this.emit('mode_changed', mode);
        }
    }

    getActiveMode(): IntelligenceMode {
        return this.activeMode;
    }

    /**
     * Reset engine state (cancels any in-flight operations)
     */
    reset(): void {
        this.activeMode = 'idle';
        this.currentGenerationId++; // Increment to break all active LLM streams
        if (this.assistCancellationToken) {
            this.assistCancellationToken.abort();
            this.assistCancellationToken = null;
        }
        if (this.speculativeTimer !== null) {
            clearTimeout(this.speculativeTimer);
            this.speculativeTimer = null;
        }
        this.speculativeText = null;
        this.speculativeTextExpiry = Infinity;
        this.clearTurnTimer();
        this.turnFinals = [];
        this.turnConfidences = [];
        this.turnChain = [];
        this.turnStartedAt = 0;
        this.recentInterviewerWords = [];
        this.lastInterviewerFinal = null;
        this.userUtteranceOpen = false;
        this.userSpeechTimeBeforeUtterance = 0;
        this.openUserUtteranceText = '';
        this.overlappedUserLines = [];
        this.lastInterviewerSpeechAt = 0;
        this.micUtteranceStartedAt = 0;
        this.clearDeferredAutoAnswer();
        this.clearStatementTimer();
        this.lastUserSpeechTime = 0;
        this.lastAutoQuestion = '';
        this.lastAutoQuestionTime = 0;
        this.streamingAnswer = null;
    }
}
