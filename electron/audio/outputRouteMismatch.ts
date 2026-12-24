// Windows: the meeting is playing on an output device the system-audio loopback
// is not bound to.
//
// Ported from upstream electron/audio/outputRouteMismatch.mjs (754d27e2) as
// TypeScript, since this tree compiles electron/ to CommonJS.
//
// WASAPI loopback captures ONE render endpoint. Teams/Zoom/Discord play on the
// eCommunications default by default, and any meeting app can be pointed at a
// specific device in its own settings; when that differs from the endpoint we
// loop back, the interviewer's audio never reaches us and the capture looks
// exactly like a quiet meeting. main.ts polls each endpoint's output peak
// (native probeOutputRoutes) once a second and feeds it to this detector.
//
// Evidence required before acting — this is what keeps a quiet meeting, a
// notification sound or a short clip on another device from moving the capture:
//   - the captured endpoint itself is not playing (if it is, the fault is not
//     routing), AND
//   - one other endpoint was playing in at least HITS_REQUIRED of the last
//     WINDOW_MS of observations, AND
//   - our captured stream has carried no real signal for long enough:
//       QUIET_MS if it has NEVER carried signal — the meeting was on another
//         device from the start, the case this exists for;
//       QUIET_AFTER_SIGNAL_MS if it has — it was demonstrably the right device,
//         and an interviewer is routinely silent for longer than QUIET_MS while
//         the candidate answers, so a ringtone or a clip elsewhere in that gap
//         should not move it.
//
// What it does with that evidence:
//   - 'switch' when the output device is Automatic: main.ts re-targets the
//     capture to the device that is playing, whichever it is (a headset picked
//     inside Teams/Zoom is often not a Windows default). Moving away from a
//     device that had worked remembers it as home, and going back home only
//     needs QUIET_MS: a wrong move costs seconds, not the rest of the question.
//   - 'warn' when the user picked an output device in Settings: that choice is
//     honored; main.ts shows a banner naming both devices.
// A 'switch' to a device is not repeated for SWITCH_COOLDOWN_MS (no ping-pong;
// going home is exempt); a 'warn' for a device is shown once per meeting.

export const MIN_PEAK = 0.02; // ≈ -34 dBFS: speech or music, not meter noise
export const QUIET_MS = 3_000;
export const QUIET_AFTER_SIGNAL_MS = 15_000;
export const WINDOW_MS = 5_000;
export const HITS_REQUIRED = 3;
export const SWITCH_COOLDOWN_MS = 60_000;

export interface OutputRouteObservation {
  nowMs: number;
  /** 0 = unknown (no chunk yet) — never acts. */
  quietSinceMs: number;
  /** This capture has carried real signal at least once. */
  heardSignal: boolean;
  capturedId: string;
  /** The user picked an output device in Settings. */
  explicit: boolean;
  peaks: { id: string; peak: number }[];
}

export type OutputRouteDecision =
  | { type: 'none' }
  | { type: 'switch' | 'warn'; deviceId: string };

export class OutputRouteMismatchDetector {
  /** device id -> times it was seen playing */
  private hits = new Map<string, number[]>();
  /** device id -> last 'switch' time */
  private switchedAt = new Map<string, number>();
  /** devices already warned about this meeting */
  private warned = new Set<string>();
  /** the device that had carried the meeting before the last 'switch' */
  private home: string | null = null;

  reset(): void {
    this.hits = new Map();
    this.switchedAt = new Map();
    this.warned = new Set();
    this.home = null;
  }

  observe(s: OutputRouteObservation): OutputRouteDecision {
    const none: OutputRouteDecision = { type: 'none' };
    const since = s.nowMs - WINDOW_MS;
    for (const p of s.peaks) {
      if (p.id === s.capturedId || !(p.peak >= MIN_PEAK)) continue;
      const times = (this.hits.get(p.id) ?? []).filter((t) => t > since);
      times.push(s.nowMs);
      this.hits.set(p.id, times);
    }

    const quietMs = s.quietSinceMs > 0 ? s.nowMs - s.quietSinceMs : 0;
    const capturedPlaying = (s.peaks.find((p) => p.id === s.capturedId)?.peak ?? 0) >= MIN_PEAK;
    if (quietMs < QUIET_MS || !s.capturedId || capturedPlaying) return none;

    let best: { id: string; recent: number } | null = null;
    for (const [id, times] of this.hits) {
      const recent = times.filter((t) => t > since).length;
      if (recent >= HITS_REQUIRED && (!best || recent > best.recent)) best = { id, recent };
    }
    if (!best) return none;
    const goingHome = !s.explicit && best.id === this.home;
    if (s.heardSignal && !goingHome && quietMs < QUIET_AFTER_SIGNAL_MS) return none;

    if (!s.explicit) {
      const last = this.switchedAt.get(best.id);
      if (!goingHome && last !== undefined && s.nowMs - last < SWITCH_COOLDOWN_MS) return none;
      this.home = !goingHome && s.heardSignal ? s.capturedId : null;
      this.switchedAt.set(best.id, s.nowMs);
      this.hits.delete(best.id);
      return { type: 'switch', deviceId: best.id };
    }
    if (this.warned.has(best.id)) return none;
    this.warned.add(best.id);
    return { type: 'warn', deviceId: best.id };
  }
}
