import { describe, expect, it } from "vitest";
import { minuteLevels, trimOptions, type MinuteLevel } from "../src/index.js";

const MIN = 60_000;
const levels = (db: number[], startMs = 0): MinuteLevel[] => db.map((d, i) => ({ startMs: startMs + i * MIN, endMs: startMs + (i + 1) * MIN, db: d }));
const of = (n: number, db: number) => Array<number>(n).fill(db);

/** The recommended cut; undefined when that is the whole recording. */
const suggestTrim = (l: readonly MinuteLevel[]) => trimOptions(l).find((o) => o.recommended)!.trim ?? undefined;

describe("trimOptions", () => {
  const talk = (n: number) => of(n, -15);
  const summary = (l: MinuteLevel[]) => trimOptions(l).map((o) => [o.trim ? o.trim.endMs / MIN : "all", o.quietMs === undefined ? undefined : o.quietMs / MIN, o.recommended]);

  it("offers a cut at an hour's break, but recommends the entire session", () => {
    expect(summary(levels([...talk(100), ...of(60, -50), ...talk(90)]))).toEqual([[101, 60, false], ["all", undefined, true]]);
  });

  it("recommends the cut where nobody talked for three hours, even if somebody does later", () => {
    const night = [...levels(talk(200)), ...levels(talk(10), (200 + 185) * MIN)];
    expect(summary(night)).toEqual([[201, 185, true], ["all", undefined, false]]);
  });

  it("offers both a break and the end, and counts only recorded audio", () => {
    const l = levels([...talk(100), ...of(30, -50), ...talk(90), ...of(40, -50)]);
    expect(summary(l)).toEqual([[101, 30, false], [221, 40, true], ["all", undefined, false]]);
    const slept = [...levels(talk(100)), ...levels(of(20, -50), 500 * MIN)];
    expect(trimOptions(slept).map((o) => o.audioMs / MIN)).toEqual([100, 120]);
  });

  it("cuts the quiet home time after a game, as on 2026-12-24", () => {
    const home = [-50, -27, -35, -45, -40, -44, -46, -45, -46, -54, -36, -39, -28, -30, -24, -23, -22, -29, -29, -27, -31, -33, -33, -26, -23, -26, -34, -29];
    const game = Array.from({ length: 244 }, (_, i) => (i % 50 === 7 ? -30 : -15 + (i % 3)));
    const trim = suggestTrim([...levels(game), ...levels(home, 282 * MIN)]);
    expect(trim).toEqual({ startMs: 0, endMs: 245 * MIN });
  });

  it("cuts a quiet lead-in, and keeps a break in the middle", () => {
    expect(suggestTrim(levels([...of(20, -50), ...of(60, -15), ...of(25, -50), ...of(60, -15)]))).toEqual({ startMs: 19 * MIN, endMs: 165 * MIN });
  });

  it("isn't fooled by one loud minute in a quiet night", () => {
    const night = of(100, -60);
    night[60] = -5;
    expect(suggestTrim(levels([...of(120, -15), ...night]))).toEqual({ startMs: 0, endMs: 121 * MIN });
  });

  it("suggests nothing when there is nothing worth cutting", () => {
    expect(suggestTrim(levels(of(60, -20)))).toBeUndefined();
    expect(suggestTrim(levels([...of(60, -20), ...of(4, -60)]))).toBeUndefined();
    expect(suggestTrim(levels(of(3, -20)))).toBeUndefined();
  });
});

describe("minuteLevels", () => {
  it("measures each minute on the session's timeline", async () => {
    async function* audio() {
      yield { offsetMs: 0, samples: new Int16Array(16_000 * 5) };
      yield { offsetMs: 30_000, samples: new Int16Array(16_000 * 5).fill(3_277) };
      yield { offsetMs: 60_000, samples: new Int16Array(16_000 * 5) };
    }
    const out = await minuteLevels({ startMs: 5_000, durationMs: 90_000 }, audio());
    expect(out.map((l) => [l.startMs, l.endMs])).toEqual([[5_000, 65_000], [65_000, 95_000]]);
    expect(out[0]!.db).toBeCloseTo(-20, 1);
    expect(out[1]!.db).toBe(-100);
  });
});
