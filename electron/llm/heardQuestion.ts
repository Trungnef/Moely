// electron/llm/heardQuestion.ts
//
// Ported from upstream #777 (fea57cfa): keep an interviewer's question about
// the user's side heard as theirs.
//
// What to Answer answered "how long is your sprint typically?" as if the user
// had asked it, turned it back on the interviewer ("I'd want to understand how
// your team runs them") and invented the user's own facts. Two parts here:
//
// - Echo gate: a mic line that REPEATS the interviewer's question while the
//   candidate thinks ("Like, how long is your sprint? We... Our sprint") is not
//   a question of the user's own (isEchoOfOtherPartyQuestion).
// - The newest heard question goes to the model in a <current_turn> block
//   (the prompts already know that block), with a note saying who "I"/"you"
//   mean in it and, for a question put to the user, that it is answered for
//   the user's side: never asked back, nothing about that side invented.
//
// Upstream's claim verifier / answer polish / prompt composer infrastructure
// does not exist in this fork and is not ported.

// ─── Echo gate ──────────────────────────────────────────────────────────────

// Spoken fillers that sit between the words of a repeated question ("Like, how
// long is your sprint?"). Dropped from both sides before the comparison.
const ECHO_FILLER = new Set(['like', 'um', 'umm', 'uh', 'uhh', 'erm', 'hmm', 'so', 'okay', 'ok', 'well', 'yeah', 'and']);
// Words a question is built from. A shared run made only of these ("do you have
// any", "how long is") says nothing about WHAT is asked, so it never makes an echo.
const ECHO_FRAME = new Set([
    'what', 'which', 'how', 'who', 'whom', 'when', 'where', 'why', 'long', 'many', 'much', 'often',
    'be', 'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'would', 'should', 'will', 'not',
    'a', 'an', 'the', 'any', 'some', 'of', 'to', 'in', 'on', 'for', 'at', 'with', 'about', 'from', 'or', 'but',
    'poss', 'you', 'i', 'we', 'they', 'he', 'she', 'it', 'me', 'us', 'them', 'this', 'that', 'there', 'these', 'those',
]);
const ECHO_QUESTION_START = /^(?:what|which|how|who|whom|when|where|why|do|does|did|is|are|was|were|can|could|would|should|will|have|has)\b/;

/**
 * Words of one spoken line, normalised so a question said back in the
 * speaker's own way still matches: "what's" = "what is", is/are/was/were are one
 * word, "your"/"our"/"my"/"their" are one word ("how long is OUR sprint" said
 * back to "how long is YOUR sprint"), and a plural matches its singular.
 */
function echoWords(text: string): string[] {
    return String(text ?? '')
        .toLowerCase()
        .replace(/[’‘]/g, "'")
        .replace(/\b(what|how|who|where|when|that|it|there|here)'s\b/g, '$1 is')
        .replace(/n't\b/g, ' not')
        .replace(/'re\b/g, ' are')
        .replace(/'ve\b/g, ' have')
        .replace(/'ll\b/g, ' will')
        .replace(/'d\b/g, ' would')
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .split(/\s+/)
        .filter((w) => w && !ECHO_FILLER.has(w))
        .map((w) => {
            if (w === 'is' || w === 'are' || w === 'was' || w === 'were' || w === 'am') return 'be';
            if (w === 'your' || w === 'our' || w === 'my' || w === 'their') return 'poss';
            return w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
        })
        .slice(0, 80);
}

/** Sentences of a line, each with whether it was said as a question. */
function echoSentences(text: string): Array<{ words: string[]; asked: boolean }> {
    return (String(text ?? '').match(/[^?.!;\n…]+[?.!;\n…]*/g) ?? [])
        .map((raw) => {
            const words = echoWords(raw);
            return { words, asked: /\?/.test(raw) || ECHO_QUESTION_START.test(words.join(' ')) };
        })
        .filter((s) => s.words.length > 0);
}

/** The longest run of consecutive words two lines share, and its position in `a`. */
function longestSharedRun(a: string[], b: string[]): { length: number; end: number } {
    let best = { length: 0, end: 0 };
    let prev = new Array<number>(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
        const row = new Array<number>(b.length + 1).fill(0);
        for (let j = 1; j <= b.length; j++) {
            if (a[i - 1] === b[j - 1]) {
                row[j] = prev[j - 1] + 1;
                if (row[j] > best.length) best = { length: row[j], end: i };
            }
        }
        prev = row;
    }
    return best;
}

/** Whether one sentence of the user's repeats one sentence of the other party's. */
function sentenceRepeats(user: string[], other: string[]): boolean {
    if (user.length < 3 || other.length < 3) return false;
    const run = longestSharedRun(user, other);
    if (run.length < 3) return false;
    if (user.slice(run.end - run.length, run.end).every((w) => ECHO_FRAME.has(w))) return false;
    return run.length >= 5 || run.length / other.length >= 2 / 3;
}

/**
 * Whether the user's line REPEATS the other party's question rather than
 * asking one of its own. Each question the user asks in the line must repeat a
 * sentence the other party said (`otherPartyText` may hold several of their
 * turns): a shared run of words that holds a real word, not only question
 * frame ("do you have any"), and covers two thirds of that sentence or five
 * words. A line with an echo AND a question of the user's own is not an echo,
 * and neither is a question that only opens the same way.
 */
export function isEchoOfOtherPartyQuestion(userText: string, otherPartyText: string): boolean {
    const other = echoSentences(otherPartyText);
    const userSentences = echoSentences(userText);
    if (!other.length || !userSentences.length) return false;
    const asked = userSentences.filter((s) => s.asked);
    const checked = asked.length ? asked : [{ words: userSentences.flatMap((s) => s.words), asked: false }];
    return checked.every((u) => other.some((o) => sentenceRepeats(u.words, o.words)));
}

/**
 * What the other party said since the user last spoke, before turn `userIndex`
 * (up to four of their turns), plus the question already picked. The question
 * the user may be repeating is not always the other party's LAST turn: "how
 * long is your sprint typically?" can be followed by "take your time".
 */
export function otherPartyLinesBefore(
    turns: ReadonlyArray<{ role: string; text?: unknown }>,
    userIndex: number,
    pickedQuestion?: string | null,
): string {
    const said: string[] = [];
    for (let i = userIndex - 1; i >= 0 && said.length < 4; i--) {
        const t = turns[i];
        if (t.role === 'user') { if (said.length) break; continue; }
        const text = String(t.text ?? '').trim();
        if (t.role === 'interviewer' && text) said.push(text);
    }
    if (String(pickedQuestion ?? '').trim()) said.push(String(pickedQuestion).trim());
    return said.join('\n');
}

// A user line that is the user's OWN question, put after the other party spoke
// (upstream's manual-press rule). A clarification thrown back ("what do you
// mean?") is not one.
const OWN_QUESTION_RE = /\b(?:what|which|how (?:many|much|long|often)|who|whom|when|where|remind (?:me|us)|do we (?:know|have)|does (?:it|the \w+) say|what'?s|(?:did|does|do|has|have|had|is|are|was|were|will|can|could|should|would)\s+(?:anyone|anybody|someone|somebody|we|they|he|she|it|you|i|the\s+\w+|that|this|there))\b/i;
const CLARIFICATION_RE = /\b(?:what do you mean|could you (?:repeat|clarify|rephrase)|say (?:that )?again|sorry,? (?:what|i (?:didn'?t|did not) (?:catch|get)))\b/i;

/**
 * Whether the user asked a question of their own after the interviewer's last
 * turn: question-shaped, not a clarification, and not the interviewer's
 * question said back while thinking (echo gate).
 */
export function userAskedOwnQuestionLast(turns: ReadonlyArray<{ role: string; text: string }>): boolean {
    let ui = -1, ii = -1;
    for (let i = turns.length - 1; i >= 0 && (ui < 0 || ii < 0); i--) {
        const text = String(turns[i].text ?? '').trim();
        if (!text) continue;
        if (turns[i].role === 'user' && ui < 0) ui = i;
        if (turns[i].role === 'interviewer' && ii < 0) ii = i;
    }
    if (ui < 0 || ui < ii) return false;
    const userText = String(turns[ui].text).trim();
    if (userText.length < 12 || !OWN_QUESTION_RE.test(userText) || CLARIFICATION_RE.test(userText)) return false;
    return !(ii >= 0 && isEchoOfOtherPartyQuestion(userText, otherPartyLinesBefore(turns, ui)));
}

// ─── Notes next to the heard question ───────────────────────────────────────

/** Who "I" and "you" are in a question the other person asked aloud. */
export const HEARD_QUESTION_PERSPECTIVE = '(Asked aloud by the other person in the meeting: in it, "I", "me", "my", '
    + '"we" and "our" mean that speaker; "you" and "your" mean the user you are answering for.)';

/**
 * Who the other person IS, per mode (upstream b929c3e0). The transcript labels
 * the other side INTERVIEWER in every mode, so in Recruiting the candidate read
 * as the interviewer. The note now names both roles; General and unknown modes
 * keep the neutral wording.
 */
const HEARD_SPEAKER_BY_MODE: Readonly<Record<string, { speaker: string; user: string }>> = {
    recruiting: { speaker: 'the candidate', user: 'the recruiter (interviewer) you are helping' },
    sales: { speaker: 'the prospect', user: 'the seller you are helping' },
    'looking-for-work': { speaker: 'the interviewer', user: 'the candidate you are answering for' },
    scholarship: { speaker: 'a professor on the interview panel', user: 'the candidate you are answering for' },
    'technical-interview': { speaker: 'the interviewer', user: 'the candidate you are answering for' },
    'team-meet': { speaker: 'a colleague in the meeting', user: 'the user you are answering for' },
    lecture: { speaker: 'the lecturer', user: 'the student you are helping' },
    english: { speaker: 'the examiner', user: 'the test taker you are answering for' },
};

// English mode Speaking: an exam question about the test taker ("Where do you live?")
// is answered with ordinary, believable details; nothing is checked, and an answer
// that refuses to state anything would fail the test. No answer-side note there.
const NO_ANSWER_SIDE_MODES: ReadonlySet<string> = new Set(['english']);

export function heardQuestionPerspective(modeType: string | null | undefined): string {
    const r = modeType ? HEARD_SPEAKER_BY_MODE[modeType] : undefined;
    if (!r) return HEARD_QUESTION_PERSPECTIVE;
    return `(Said aloud by ${r.speaker}, not by the user: in it, "I", "me", "my", "we" and "our" mean ${r.speaker}; `
        + `"you" and "your" mean ${r.user}.)`;
}

// A heard question about the USER's own side is answered for that side: nothing
// about it invented, and never asked back. Upstream measured this next to the
// question on live sessions: asked back 11 -> 0 of 48, a fact made up about
// the user about 20 -> 3 of 48. "Typical, not certain": a typical answer framed
// as typical may be given; a named tool, an exact number or a manager may not
// be stated as the user's fact unless something above states it.
const ANSWER_SIDE_ITEMS = 'no named tool, language or framework they use, no exact headcount, sprint length or schedule, '
    + 'no manager or anyone they report to, and no placeholder';
const ANSWER_SIDE_CLOSE = ' You may say what is typical, framed as typical and hedged, and how the user generally '
    + 'approaches it. Typical means what is common in the field, never the user\'s own record ("where I work", "on my '
    + 'team", "we\'ve always", "the pattern I\'m used to"). The question is about the user, so do not ask about the '
    + 'speaker\'s side or defer to it ("what do you use?", "I\'d want to see how your team runs it first"). '
    + 'WRONG: "We run forty-two services. How many do you have?" RIGHT: "Usually a few dozen, depending on how you '
    + 'count them. I\'d check the exact number and send it over after this.")';
export const HEARD_QUESTION_ANSWER_SIDE = '(It asks about the user\'s own side, and nothing above describes that side. '
    + `Whatever you say will be said aloud, so state nothing about it as certain fact: ${ANSWER_SIDE_ITEMS}.${ANSWER_SIDE_CLOSE}`;
export const HEARD_QUESTION_ANSWER_SIDE_GROUNDED = '(It asks about the user\'s own side. Where something above states '
    + `it, use it. Otherwise state nothing about that side as certain fact: ${ANSWER_SIDE_ITEMS}.${ANSWER_SIDE_CLOSE}`;

const ADDRESSED_TO_USER_RE = /\b(?:you|your|yours|yourself|yourselves)\b/i;

/**
 * The answer-side note for a heard question put to the user ("you", "your").
 * `grounded`: the prompt carries something about the user (profile, mode
 * instructions or reference files, notes), so a stated fact is still used.
 */
export function heardQuestionAnswerSide(question: string, grounded: boolean): string {
    if (!ADDRESSED_TO_USER_RE.test(String(question ?? ''))) return '';
    return grounded ? HEARD_QUESTION_ANSWER_SIDE_GROUNDED : HEARD_QUESTION_ANSWER_SIDE;
}

/**
 * A heard question about the user's OWN LIFE in a mode where nothing records it
 * (upstream 91efbc64): small talk came back with invented facts about the user
 * ("I missed it, honestly" to "did you catch the game?", "I'm not on any
 * medications" to a clinic intake). Restated next to the question WITH
 * claim-free shapes, answers stopped claiming. Job modes are excluded: there
 * the profile may hold the answer, and the answer-side note covers it.
 */
const PERSONAL_LIFE_RE = /\b(?:did you (?:catch|watch|see) (?:the|that|last)|(?:watching|reading|listening to|binging) anything|up to (?:anything|much)|what (?:are|were|have) you (?:been )?(?:up to|watching|reading|listening to)|how (?:was|is|'s) your (?:weekend|day|week|trip|holiday|summer|morning)|where do you see yourself|(?:biggest|greatest|worst) (?:weakness|strength|fear)|are you (?:on|taking) any|any (?:allergies|medications|meds)\b|allergic to|what(?:'s| is) your (?:story|background|deal)|your (?:own )?background|what were you doing before|what did you do before|how long have you been (?:doing|in|at|working)|where (?:are|were) you (?:from|before))\b/i;
const PERSONAL_LIFE_MODES: ReadonlySet<string> = new Set(['general', 'sales', 'team-meet']);
export const PERSONAL_LIFE_NOTICE = '(This asks about the user\'s own life — something only they know. Nothing above records it, so do not answer it for them: '
    + 'no habit, taste, plan, health detail, history, recent activity or feeling of theirs, not even a small aside ("I missed it", "I\'ve been busy", '
    + '"I\'ve been doing this a while"). Reply so it stays true whatever their real answer is. Shapes that work: turn it back '
    + '("Oh, good question. What have you been into lately?"); engage with the topic, not the user ("That final quarter was something. How did it end?"); '
    + 'keep a personal-growth question light and open ("Ha, depends who you ask. What\'s yours?"); for their own plans or experience, offer to talk it through '
    + 'without stating it ("Happy to get into that. What would be most useful to hear?"). A health, legal or official question is theirs to answer: '
    + 'say nothing on their behalf.)';

/** The personal-life note for a heard question in General / Sales / Team Meet; '' otherwise. */
export function personalLifeNotice(question: string, modeType: string | null | undefined): string {
    if (!modeType || !PERSONAL_LIFE_MODES.has(modeType)) return '';
    return PERSONAL_LIFE_RE.test(String(question ?? '')) ? PERSONAL_LIFE_NOTICE : '';
}

export interface CurrentTurnInput {
    /** The heard question being answered (auto-answer chain, or the latest interviewer turn). */
    question: string;
    /** Something about the user is in the prompt (profile / mode context / notes). */
    grounded: boolean;
    /** Coding questions skip the answer-side note: the user's "side" there is the solution. */
    coding?: boolean;
    /** Active mode template type (general, looking-for-work, technical-interview, ...). */
    modeType?: string | null;
}

/**
 * The <current_turn> block appended after the conversation: the newest heard
 * question plus who said it and, for a question about the user, the
 * answer-side note. Empty when there is no question.
 */
export function buildCurrentTurnBlock(input: CurrentTurnInput): string {
    const question = String(input.question ?? '').replace(/\s+/g, ' ').trim();
    if (!question) return '';
    const notes = [heardQuestionPerspective(input.modeType)];
    // The personal-life note hands an own-life question back on purpose ("What's yours?"),
    // so the answer-side note (never ask back) is left out when it applies.
    const ownLife = personalLifeNotice(question, input.modeType);
    if (ownLife) {
        notes.push(ownLife);
    } else if (!input.coding && !(input.modeType && NO_ANSWER_SIDE_MODES.has(input.modeType))) {
        const side = heardQuestionAnswerSide(question, input.grounded);
        if (side) notes.push(side);
    }
    return `<current_turn>\n${question.slice(0, 2000)}\n${notes.join('\n')}\n</current_turn>`;
}
