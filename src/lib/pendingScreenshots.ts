// Screenshots still being taken when the user sends.
// Ported from upstream 3eef9657 / bf2a95ef (src/lib/pendingScreenshots.mjs).
//
// The screenshot shortcut grabs the screen, writes the PNG and builds the tray
// preview before the image reaches the tray. Ctrl/Cmd+Enter or Enter pressed
// inside that gap used to send without it, and the image then landed in the
// tray and rode along with the NEXT question. The send paths now wait for
// captures in flight (capped) and take them along; a capture taken by a send
// is `claimed` the moment it finishes, so its late tray add is skipped.

/** How long a send waits for a capture in flight before going without it. */
export const PENDING_SHOT_WAIT_MS = 1500;

export interface PendingScreenshots<T extends { path: string }> {
    /** Register a capture; resolves to its result (null on failure / none). */
    track: (capture: Promise<T | null | undefined>) => Promise<T | null>;
    inFlight: () => boolean;
    /**
     * Wait for every capture in flight (at most `timeoutMs`) and take the ones
     * that finished meanwhile. Never rejects; resolves at once when none is
     * flying. A capture finishing after the wait goes to the tray instead.
     */
    settle: (timeoutMs?: number) => Promise<T[]>;
    /** Whether a send already took this capture (skip its tray add). */
    claimed: (path: string) => boolean;
}

export function createPendingScreenshots<T extends { path: string }>(): PendingScreenshots<T> {
    const flying = new Set<Promise<T | null>>();
    const taken = new Set<string>();
    // The sends waiting right now, oldest first: each collects the captures
    // that finish while it waits. Claimed inside the capture's own promise, so
    // the capture handler's claimed() check, which runs after, already sees it.
    const waiting = new Set<T[]>();

    return {
        track(capture) {
            const p = Promise.resolve(capture).then(
                (shot) => {
                    const done = shot && (shot as T).path ? (shot as T) : null;
                    const send = waiting.values().next().value as T[] | undefined;
                    if (done && send && !taken.has(done.path)) {
                        taken.add(done.path);
                        send.push(done);
                    }
                    return done;
                },
                () => null,
            );
            flying.add(p);
            p.then(() => flying.delete(p));
            return p;
        },

        inFlight() {
            return flying.size > 0;
        },

        async settle(timeoutMs = PENDING_SHOT_WAIT_MS) {
            if (flying.size === 0) return [];
            const pending = [...flying];
            const shots: T[] = [];
            waiting.add(shots);
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    Promise.all(pending),
                    new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
                waiting.delete(shots);
            }
            return shots;
        },

        claimed(path) {
            return taken.has(path);
        },
    };
}
