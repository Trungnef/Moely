// electron/llm/answerLength.ts
//
// The Answer length: Shorter, Smart or Longer. One setting for the whole app
// (Settings › General › Answer length, persisted by SettingsManager as
// `answerLength`). Ported from upstream b2f1fe3a → 98b827c0 → d0705813 →
// 26b5736d, adapted to this codebase, which has no AnswerPlanner: its length
// rules live in the system prompts ("2-4 sentences", "3-4 sentences max").
//
// Smart is the app as it was: no line is added anywhere, so every prompt is
// byte-for-byte what it was before this setting existed. Shorter and Longer add
// one LENGTH line to the turn's user message that moves the target down or up
// and says it replaces the prompt's own sentence counts. They never add a
// length where the app deliberately has none, and never outrank a length the
// user asked for:
//   - code (coding intent or a code ask): the code owns its own length;
//   - "in detail" / step-by-step / walkthrough / system design asks;
//   - "tell me about a time" stories (upstream measured that ANY length line
//     on a story question made small models invent past events);
//   - summaries, recaps, overviews, notes, and drafting (emails, messages);
//   - a length stated in the question itself ("in one sentence", "50 words");
//   - a length stated in the active mode's custom instructions (the mode's
//     Real-time prompt equivalent), which outranks the setting;
//   - Lecture mode (notes-style output).
// This applies to reference-file answers too: the line goes on the turn, not
// on the reference block, so a mode with reference files answers at the chosen
// length, and Smart stays unchanged there as everywhere.
//
// Pure except for the registered provider: ipcHandlers registers the function
// that reads the setting. No provider (unit scripts) reads as Smart.

export type AnswerLength = 'shorter' | 'smart' | 'longer';

export const ANSWER_LENGTHS: readonly AnswerLength[] = ['shorter', 'smart', 'longer'];

export const DEFAULT_ANSWER_LENGTH: AnswerLength = 'smart';

export function isAnswerLength(value: unknown): value is AnswerLength {
  return value === 'shorter' || value === 'smart' || value === 'longer';
}

/** Anything unknown (an old value, a typo, null) reads as Smart. */
export function normalizeAnswerLength(value: unknown): AnswerLength {
  return isAnswerLength(value) ? value : DEFAULT_ANSWER_LENGTH;
}

// ── where the length comes from ─────────────────────────────────────────────
// The slot lives on globalThis so the registration is visible even if this
// module is ever bundled into more than one chunk.

export type AnswerLengthProvider = () => AnswerLength | null | undefined;

const PROVIDER_SLOT = '__nativelyAnswerLengthProviderV1';

/** Register (or, with null, clear) the source of the Answer length. */
export function registerAnswerLengthProvider(provider: AnswerLengthProvider | null): void {
  (globalThis as any)[PROVIDER_SLOT] = provider ?? undefined;
}

/** The Answer length answers use now. Never throws: any failure reads as Smart. */
export function getRegisteredAnswerLength(): AnswerLength {
  const provider = (globalThis as any)[PROVIDER_SLOT] as AnswerLengthProvider | undefined;
  if (typeof provider !== 'function') return DEFAULT_ANSWER_LENGTH;
  try {
    return normalizeAnswerLength(provider());
  } catch {
    return DEFAULT_ANSWER_LENGTH;
  }
}

// ── exemptions ──────────────────────────────────────────────────────────────

// Explicit asks for a long or structured answer (upstream speakability.ts DETAIL_REQUEST_RE).
const DETAIL_REQUEST_RE =
  /\b(in\s+detail|in[- ]depth|walk\s+me\s+through|step[- ]by[- ]step|deep[- ]dive|elaborate|full\s+(?:answer|solution|code)|system\s+design|write\s+(?:the\s+)?code|lecture\s+notes|explain\s+(?:the\s+)?(?:approach|each|every)\b)/i;

// A code ask. The coding intent catches most; this catches typed chat and
// screenshot turns that never went through the intent classifier.
const CODE_REQUEST_RE =
  /```|\b(?:write\s+(?:an?\s+|the\s+|some\s+)?(?:code|function|program|script|query|class|method|test)|implement|coding|code\s+(?:for|to|that)|algorithm|leetcode|big[- ]?o|time\s+complexity|space\s+complexity|debug|refactor|sql\s+query|regex|function\s+(?:that|to|which)|data\s+structure)\b/i;

// A behavioral story ask.
const STORY_RE =
  /\b(?:tell\s+me\s+about\s+a\s+time|describe\s+a\s+(?:time|situation|project|challenge)|give\s+(?:me\s+)?an\s+example\s+of\s+a\s+time|walk\s+me\s+through\s+a\s+time|a\s+time\s+(?:when\s+)?you|have\s+you\s+ever)\b/i;

// Notes-style or drafting asks: never length-capped by this setting.
const SUMMARY_OR_DRAFT_RE =
  /\b(?:summar(?:y|ize|ise)|recap|overview|outline|meeting\s+notes|key\s+points|action\s+items|list\s+(?:all|every)|(?:write|draft|compose)\s+(?:an?\s+|the\s+)?(?:email|e-mail|message|letter|post|essay|reply))\b/i;

// The question sets its own length.
const QUESTION_SETS_LENGTH_RE =
  /\b(?:\d+\s*(?:words?|sentences?|lines?|bullets?|points?|paragraphs?)|(?:one|two|three|a)[- ](?:sentence|line|word|paragraph)s?|in\s+(?:a|one|two|three|few)\s+(?:sentences?|lines?|words?)|briefly|be\s+brief|short\s+answer|in\s+short|in\s+a\s+nutshell|tl;?dr|detailed|thorough(?:ly)?|longer|shorter|expand)\b/i;

// The mode's custom instructions set the length ("answer in 100 words",
// "2-3 sentences", "keep answers short", "be thorough").
const INSTRUCTIONS_SET_LENGTH_RE =
  /\b(?:\d+\s*(?:-|–|to)?\s*\d*\s*(?:words?|sentences?|lines?|paragraphs?|bullets?)|(?:keep|make)\s+(?:it|them|answers?|responses?|replies?)\s+(?:short|brief|concise|long|detailed|thorough)|be\s+(?:concise|brief|succinct|thorough|detailed|verbose)|(?:short|brief|concise|succinct|detailed|long|lengthy|thorough|in-depth)\s+(?:answers?|responses?|replies?)|one[- ](?:liner|sentence)s?)\b/i;

export interface AnswerLengthTurn {
  /** The question being answered (may be empty: then the default band applies). */
  question?: string;
  /** IntentClassifier intent, when the path classified one. */
  intent?: string;
  /** Spoken answer (what-to-answer, voice) vs typed chat: changes only the wording. */
  spoken?: boolean;
  /** Set it directly (tests); otherwise the registered setting is read. */
  answerLength?: AnswerLength;
  /** Override the active mode lookup (tests). */
  mode?: { templateType?: string; customContext?: string } | null;
}

function readActiveMode(): { templateType?: string; customContext?: string } | null {
  try {
    const { ModesManager } = require('../services/ModesManager');
    return ModesManager.getInstance().getActiveMode() ?? null;
  } catch {
    return null;
  }
}

/** Does the active mode's custom prompt set the answer length? Never throws. */
export function activeModeSetsLength(mode?: { customContext?: string } | null): boolean {
  try {
    const m = mode === undefined ? readActiveMode() : mode;
    const text = (m?.customContext || '').trim();
    return text.length > 0 && INSTRUCTIONS_SET_LENGTH_RE.test(text);
  } catch {
    return false;
  }
}

// ── bands (upstream speakability.ts, Shorter / Longer tables) ───────────────

type Band = 'BRIEF' | 'STANDARD' | 'FULLER' | 'FULL';

interface BandTarget { min: number; max: number; seconds: number; ceiling: number; guidance: string }

const SHORTER: Record<Exclude<Band, 'FULL'>, BandTarget> = {
  BRIEF:    { min: 10, max: 20, seconds: 8,  ceiling: 25, guidance: 'one short sentence: the answer and nothing else' },
  STANDARD: { min: 15, max: 35, seconds: 12, ceiling: 45, guidance: 'one or two sentences: the point, no lead-in' },
  FULLER:   { min: 25, max: 40, seconds: 15, ceiling: 50, guidance: 'two sentences: the point and the one reason that matters' },
};

const LONGER: Record<Exclude<Band, 'FULL'>, BandTarget> = {
  BRIEF:    { min: 40, max: 60,  seconds: 22, ceiling: 75,  guidance: 'the answer plus a line of context' },
  STANDARD: { min: 90, max: 140, seconds: 55, ceiling: 175, guidance: 'the point, a reason, and one concrete detail' },
  FULLER:   { min: 140, max: 200, seconds: 80, ceiling: 220, guidance: 'the point, the reasoning, a concrete detail, and the trade-off' },
};

// Fuller spoken answers (multi-part, compare, justify): a cap, not a band.
const FULL_CAP: Record<'shorter' | 'longer', number> = { shorter: 70, longer: 200 };

const BRIEF_QUESTION_RE = /^\s*(?:do|does|did|is|are|was|were|can|could|would|will|should|have|has|had|am)\b/i;
const FACTUAL_LOOKUP_RE = /\b(?:which|who(?:'s| is| are)|when(?:'s| is)|where(?:'s| is)|how many|how much|how long|how old)\b/i;
const DEFINITION_RE = /\bwhat(?:'s| is)\s+(?:a |an |the )?(?:[\w-]+\s+){0,2}[\w-]+\??\s*$/i;
const POSSESSIVE_WHAT_RE = /\bwhat(?:'s| is| are)\s+(?:your|my|our|their|his|her|its)\b/i;
const STORY_OPENER_RE = /\b(?:ever|time\s+(?:you|when)|tell\s+me\s+about|describe\s+a|what\s+happened|walk\s+me\s+through\s+a)\b/i;
const FULLER_QUESTION_RE =
  /\bhow\s+would\s+you\b|\bhow\s+do\s+you\s+(?:approach|decide|handle|think\s+about)\b|\bwhat(?:'s| is)\s+your\s+(?:take|view|opinion|approach|reasoning)\b|\bwhat\s+do\s+you\s+think\b|\bwalk\s+me\s+through\s+(?:your\s+)?(?:thinking|approach|reasoning)\b|\btalk\s+me\s+through\b|\bwhy\b[^?]*\b(?:over|instead\s+of|rather\s+than|versus|vs\.?|not)\b/i;
const MULTI_PART_RE =
  /\b(?:compare|comparison|tradeoffs?|trade[- ]offs?|pros\s+and\s+cons|versus|vs\.?|defend|justify|reconcile|weigh|go\s+deeper|more\s+detail|multiple\s+(?:options|approaches)|several\s+(?:options|approaches))\b/i;

function classifyBand(question: string): Band {
  const q = (question || '').trim();
  if (!q) return 'STANDARD';
  if (MULTI_PART_RE.test(q)) return 'FULL';
  const words = q.split(/\s+/).filter(Boolean).length;
  const looksBrief = (
    (BRIEF_QUESTION_RE.test(q) && words <= 14) ||
    (DEFINITION_RE.test(q) && !POSSESSIVE_WHAT_RE.test(q)) ||
    (FACTUAL_LOOKUP_RE.test(q) && words <= 9)
  ) && !STORY_OPENER_RE.test(q);
  if (FULLER_QUESTION_RE.test(q)) return 'FULLER';
  if (looksBrief) return 'BRIEF';
  return 'STANDARD';
}

const replacesClause = (length: 'shorter' | 'longer'): string => (length === 'shorter'
  ? 'This replaces every longer length target in the instructions above, including sentence counts.'
  : 'This replaces every shorter length target in the instructions above, including sentence counts and any "cut it" rule.');

const codeClause = 'If code is genuinely needed, the code itself does not count toward this.';

/**
 * Why no line is added for this turn ('' when one is due). Exposed for logs
 * and tests; the reasons are the exemptions listed at the top of this file.
 */
export function answerLengthExemption(turn: AnswerLengthTurn): string {
  const q = (turn.question || '').trim();
  if (turn.intent === 'coding') return 'coding';
  if (turn.intent === 'behavioral') return 'story';
  if (q) {
    if (CODE_REQUEST_RE.test(q)) return 'code_request';
    if (DETAIL_REQUEST_RE.test(q)) return 'detail_request';
    if (STORY_RE.test(q)) return 'story';
    if (SUMMARY_OR_DRAFT_RE.test(q)) return 'summary_or_draft';
    if (QUESTION_SETS_LENGTH_RE.test(q)) return 'question_sets_length';
  }
  const mode = turn.mode === undefined ? readActiveMode() : turn.mode;
  if (mode?.templateType === 'lecture') return 'lecture_mode';
  if (activeModeSetsLength(mode)) return 'mode_prompt_sets_length';
  return '';
}

/**
 * The LENGTH line for this turn, or '' (always '' under Smart). Appended to the
 * end of the turn's user message so it sits closest to generation, and so the
 * system prompts (whose identity some routing checks compare) stay untouched.
 */
export function renderAnswerLengthDirective(turn: AnswerLengthTurn): string {
  const length = turn.answerLength ?? getRegisteredAnswerLength();
  if (length === 'smart') return '';
  if (answerLengthExemption(turn)) return '';

  const label = length === 'shorter' ? 'Shorter' : 'Longer';
  const spoken = turn.spoken !== false;
  const band = classifyBand(turn.question || '');

  if (band === 'FULL') {
    const cap = FULL_CAP[length];
    const seconds = Math.round((cap * 60 / 140) / 5) * 5;
    const body = length === 'shorter'
      ? 'Make the one point that matters, then stop.'
      : `Give the whole answer with its reasoning and context, then stop${spoken ? ': stay speakable, no list of every angle' : ''}.`;
    return `LENGTH LIMIT (the user chose ${label} answers): at most ${cap} words${spoken ? ` (~${seconds} seconds spoken)` : ''}, a hard cap, not a target. ${body} ${replacesClause(length)} ${codeClause}`;
  }

  const t = (length === 'shorter' ? SHORTER : LONGER)[band];
  const fit = length === 'shorter'
    ? 'Use fewer if fewer answers it.'
    : `Use the room for substance, never filler or repetition${spoken ? ', and keep it speakable' : ''}.`;
  const aim = spoken
    ? `aim for about ${t.seconds}s spoken, roughly ${t.min} to ${t.max} words`
    : `aim for roughly ${t.min} to ${t.max} words`;
  return `LENGTH (the user chose ${label} answers): ${aim} (${t.guidance}). ${fit} Hard ceiling: never go past ${t.ceiling} words. ${replacesClause(length)} ${codeClause}`;
}

/** Append the turn's LENGTH line to a user message (unchanged when there is none). */
export function withAnswerLengthDirective(message: string, turn: AnswerLengthTurn): string {
  let directive = '';
  try {
    directive = renderAnswerLengthDirective(turn);
  } catch {
    directive = '';
  }
  return directive ? `${message}\n\n${directive}` : message;
}

// Refinement follow-ups that are themselves a length (or content) change: the
// user's ask wins, so the setting adds nothing.
const REFINEMENT_SETS_LENGTH_RE =
  /\b(?:expand|shorten|shorter|longer|simplif(?:y|ied)|add[_\s]+(?:an?\s+)?example|elaborate|more\s+detail|condense|cut|brief|concise|summar)/i;

/**
 * The LENGTH line for a refinement follow-up ("rephrase", "more confident",
 * "more casual", ...), or ''. Length-changing refinements (expand, shorten,
 * simplify, add example) get none: the user asked for that change.
 */
export function renderRefinementLengthDirective(refinementRequest: string, answerLength?: AnswerLength): string {
  const length = answerLength ?? getRegisteredAnswerLength();
  if (length === 'smart') return '';
  if (REFINEMENT_SETS_LENGTH_RE.test(refinementRequest || '')) return '';
  if (activeModeSetsLength()) return '';
  const t = (length === 'shorter' ? SHORTER : LONGER).STANDARD;
  return `LENGTH (the user chose ${length === 'shorter' ? 'Shorter' : 'Longer'} answers): keep the refined answer to roughly ${t.min} to ${t.max} words, never past ${t.ceiling}, unless the previous answer was code. ${replacesClause(length)}`;
}
