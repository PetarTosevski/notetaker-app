import { describe, expect, it } from "vitest";
import { minuteLevels, suggestTrim, type MinuteLevel } from "../src/index.js";

const MIN = 60_000;
const levels = (db: number[], startMs = 0): MinuteLevel[] => db.map((d, i) => ({ startMs: startMs + i * MIN, endMs: startMs + (i + 1) * MIN, db: d }));
const of = (n: number, db: number) => Array<number>(n).fill(db);

describe("suggestTrim", () => {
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
