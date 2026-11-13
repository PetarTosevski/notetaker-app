/**
 * Small interfaces the engine depends on instead of globals (rule A3,
 * dependency inversion). The desktop app's composition root passes real
 * implementations; tests pass deterministic ones.
 */

export interface Clock {
  /** Wall-clock time, ms since the Unix epoch. */
  now(): number;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export const systemClock: Clock = { now: () => Date.now() };

export const randomIds: IdGenerator = {
  next: (prefix) => `${prefix}_${crypto.randomUUID()}`,
};

/** A clock that only moves when told to. */
export class ManualClock implements Clock {
  constructor(private time = 0) {}
  now(): number {
    return this.time;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

/** Ids "prefix_1", "prefix_2", ... per prefix. */
export class SequentialIds implements IdGenerator {
  private readonly counters = new Map<string, number>();
  next(prefix: string): string {
    const n = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, n);
    return `${prefix}_${n}`;
  }
}
