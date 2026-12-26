/** Watches a running recording for the case that everybody left and nobody
 *  pressed Stop. */
export interface ForgottenConfig {
  /** Quiet for this long: ask whether it is still going on. */
  remindMs: number;
  /** Quiet for this long: stop. */
  stopMs: number;
  /** The computer slept for this long: the session was over. */
  sleptMs: number;
}

export const FORGOTTEN_DEFAULTS: ForgottenConfig = { remindMs: 15 * 60_000, stopMs: 45 * 60_000, sleptMs: 20 * 60_000 };

export type ForgottenAction = "none" | "remind" | "stop-quiet" | "stop-slept";

/** Loudness is judged in stretches of this length. */
const STRETCH_MS = 60_000;
/** Lively stretches needed before quiet means anything: a session that is
 *  only starting must not be stopped. */
const KNOWN = 5;
/** Same rule as for cutting dead time: this much quieter than usual. */
const QUIETER_DB = 8;
/** Never "talking", however quiet the session is. */
const FLOOR_DB = -50;

/**
 * Feed it the peak level a few times a second, and it says when to remind
 * and when to stop. Compares with how loud this session usually is, so a
 * fan or a distant TV doesn't count as people talking.
 */
export class ForgottenWatch {
  private lastAt: number;
  private quietSince: number;
  private stretchStart: number;
  private levels: number[] = [];
  /** Loudness of earlier lively stretches, newest last. */
  private usual: number[] = [];
  private reminded = false;

  constructor(
    now: number,
    private readonly config: ForgottenConfig = FORGOTTEN_DEFAULTS,
  ) {
    this.lastAt = this.quietSince = this.stretchStart = now;
  }

  /** The user said it is still going on, or resumed: quiet starts over. */
  stillHere(now: number): void {
    this.lastAt = this.quietSince = this.stretchStart = now;
    this.levels = [];
    this.reminded = false;
  }

  level(peak: number, now: number): ForgottenAction {
    const slept = now - this.lastAt;
    this.lastAt = now;
    if (slept >= this.config.sleptMs) return "stop-slept";
    // A short sleep is no quiet that anybody heard.
    if (slept >= STRETCH_MS) this.quietSince += slept;

    this.levels.push(20 * Math.log10(Math.max(peak, 1e-5)));
    if (now - this.stretchStart >= STRETCH_MS) this.closeStretch(now);
    if (this.usual.length < KNOWN) return "none";

    const quiet = now - this.quietSince;
    if (quiet >= this.config.stopMs) return "stop-quiet";
    if (quiet >= this.config.remindMs && !this.reminded) {
      this.reminded = true;
      return "remind";
    }
    return "none";
  }

  /** People are talking again after a reminder. */
  get quiet(): boolean {
    return this.reminded;
  }

  private closeStretch(now: number): void {
    const sorted = this.levels.sort((a, b) => a - b);
    // Reached a tenth of the time: talking, not one slammed door.
    const loud = sorted[Math.floor(sorted.length * 0.9)] ?? -100;
    this.levels = [];
    this.stretchStart = now;
    const known = [...this.usual].sort((a, b) => a - b);
    const normal = known.length >= KNOWN ? known[Math.floor(known.length * 0.75)]! : -Infinity;
    if (loud < Math.max(FLOOR_DB, normal - QUIETER_DB)) return;
    this.usual.push(loud);
    if (this.usual.length > 240) this.usual.shift();
    this.quietSince = now;
    this.reminded = false;
  }
}
