// electron/llm/overlappingTurns.ts
//
// Ported from upstream #775 (e1174756): two channels heard the same moment.
//
// The interviewer channel's final ("connect with the services from the Java
// code? What kind of certainly needed") arrived and a microphone final with
// different words for the same moment ("What kind of certificate may be
// needed?") landed 251 ms later. Treated as the user's own line, it steered
// the answer to certificates instead of the interviewer's question.
//
// A user final that lands sooner after the other party's final than it takes
// to say it was spoken while the other party was still talking: crosstalk, or
// the other party's words picked up by the mic and transcribed differently.
// The word-overlap echo filter (IntelligenceEngine.isLikelyEcho) cannot see a
// differently-transcribed echo; this timing rule can. Arrival times are the
// main process's Date.now() at each final.

/** Fast conversational speech is ~4 words a second; 200 ms a word leaves room for faster talkers. */
export const MIN_MS_PER_SPOKEN_WORD = 200;

/** Fewer words than this on the other side is a backchannel ("okay", "mm-hmm, right"), not a line to protect. */
const MIN_OTHER_PARTY_WORDS = 3;

export interface TimedLine {
    text: string;
    timestamp: number;
}

function wordCount(text: string): number {
    return String(text || '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/**
 * True when `userLine` was spoken over `otherPartyLine`: its final arrived
 * after the other party's, but sooner than the user could have said it from
 * the moment the other party's final arrived.
 */
export function wasSpokenOverOtherParty(userLine: TimedLine, otherPartyLine: TimedLine | null | undefined): boolean {
    if (!userLine || !otherPartyLine) return false;
    if (!Number.isFinite(userLine.timestamp) || !Number.isFinite(otherPartyLine.timestamp)) return false;
    if (userLine.timestamp < otherPartyLine.timestamp) return false;
    if (wordCount(otherPartyLine.text) < MIN_OTHER_PARTY_WORDS) return false;
    const userWords = wordCount(userLine.text);
    if (userWords === 0) return false;
    const gapMs = userLine.timestamp - otherPartyLine.timestamp;
    return gapMs < userWords * MIN_MS_PER_SPOKEN_WORD;
}

/**
 * Turns without the user lines in `leaveOut` (same words, final within 1 s).
 * The session keeps those lines; only one answer's transcript drops them.
 */
export function turnsWithoutUserLines<T extends { role: string; text: string; timestamp: number }>(
    turns: T[],
    leaveOut: ReadonlyArray<TimedLine>,
): T[] {
    if (!leaveOut.length) return turns;
    return turns.filter((t) => !(
        t.role === 'user'
        && leaveOut.some((l) => String(t.text || '').trim() === String(l.text || '').trim()
            && Math.abs(t.timestamp - l.timestamp) <= 1000)
    ));
}
