// electron/llm/splitQuestionJoin.ts
//
// MID-SENTENCE SPLIT (ported from upstream #773, c940de98 + e885d7c0).
//
// The speech-to-text provider sometimes ends a final in the middle of the
// interviewer's sentence ("...what would be a pseudo code? Can you" then
// "think of?" 1.5 s later). Taking the newest interviewer turn alone answered
// "think of?" as a general question and lost the ask.
//
// An interviewer turn with no terminal . ? ! whose last word cannot end a
// sentence (an article, a possessive, "of", a conjunction, a modal, or an
// auxiliary + pronoun such as "can you") is joined to the interviewer turn
// right after it, when the two are at most 8 s apart, up to 4 turns back.
// A trailing "..." / "…" is a pause, not an end (Deepgram writes it when the
// speaker trails off). "are you" / "is he" are NOT unfinished: they end real
// questions ("how are you"), so a greeting is never glued to the next ask.
//
// Pure string/timing logic, no LLM calls.

export interface TimedTurn {
    role: string;
    text: string;
    timestamp: number;
}

const MID_SENTENCE_TAIL = /(?:^|\s)(?:(?:a|an|the|my|your|our|their|of|and|or|but|because|whether|than|would|could|should|might|must)|(?:can|could|would|will|should|do|does|did|have|has)\s+(?:you|we|i|they|he|she))$/i;
export const MID_SENTENCE_MAX_GAP_MS = 8_000;
export const MID_SENTENCE_MAX_TURNS_BACK = 4;
const GREETING_ONLY = /^(hi|hello|hey|good (morning|afternoon|evening)|how are you|nice to meet you|thanks?|thank you|welcome|let'?s (get )?started|can you hear me|are you there)[\s!.,?]*$/i;

/** True when `raw` stops where a sentence cannot end ("... Can you", "the", "of the..."). */
export function endsMidSentence(raw: string): boolean {
    const t = String(raw ?? '').trim().replace(/(?:\.{2,}|…|[\s,;:\-–—])+$/, '');
    if (!t || /[.?!]["'”’)]*$/.test(t)) return false;
    if (GREETING_ONLY.test(t)) return false;
    return MID_SENTENCE_TAIL.test(t);
}

/**
 * The interviewer question that ends at `endIdx`, with any earlier interviewer
 * turns the provider split off mid-sentence joined in front of it.
 * `firstIdx` is the first turn of the joined sentence: anything before it is a
 * prior turn; the sentence's own first half is not.
 */
export function joinSplitQuestion(
    turns: ReadonlyArray<TimedTurn>,
    endIdx: number,
): { text: string; firstIdx: number } {
    if (endIdx < 0 || endIdx >= turns.length) return { text: '', firstIdx: endIdx };
    let firstIdx = endIdx;
    for (let j = endIdx - 1; j >= 0 && endIdx - j <= MID_SENTENCE_MAX_TURNS_BACK; j--) {
        const turn = turns[j];
        if (turn.role !== 'interviewer') break;
        if (Math.abs(turns[j + 1].timestamp - turn.timestamp) > MID_SENTENCE_MAX_GAP_MS) break;
        const text = String(turn.text ?? '').trim();
        if (!text || !endsMidSentence(text)) break;
        firstIdx = j;
    }
    const text = turns.slice(firstIdx, endIdx + 1)
        .map((t) => String(t.text ?? '').trim())
        .filter(Boolean)
        .join(' ');
    return { text, firstIdx };
}

/** The latest interviewer question in `turns`, rejoined if it was split mid-sentence. Null when the interviewer never spoke. */
export function latestInterviewerQuestion(turns: ReadonlyArray<TimedTurn>): string | null {
    for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === 'interviewer' && String(turns[i].text ?? '').trim()) {
            return joinSplitQuestion(turns, i).text || null;
        }
    }
    return null;
}

/**
 * The same turns with each mid-sentence interviewer split merged into the
 * interviewer turn that completes it, so the model reads one line
 * ("[INTERVIEWER]: ... Can you think of?") instead of a dangling "think of?".
 * The merged turn keeps the completing turn's timestamp. Input is not mutated.
 */
export function mergeMidSentenceSplits<T extends TimedTurn>(turns: ReadonlyArray<T>): T[] {
    const out: T[] = [];
    let run = 0; // interviewer turns already merged into out[out.length - 1]
    for (const turn of turns) {
        const prev = out[out.length - 1];
        if (prev && prev.role === 'interviewer' && turn.role === 'interviewer'
            && run < MID_SENTENCE_MAX_TURNS_BACK
            && Math.abs(turn.timestamp - prev.timestamp) <= MID_SENTENCE_MAX_GAP_MS
            && endsMidSentence(prev.text)) {
            out[out.length - 1] = { ...turn, text: `${String(prev.text).trim()} ${String(turn.text ?? '').trim()}`.trim() };
            run++;
            continue;
        }
        out.push(turn);
        run = 0;
    }
    return out;
}
