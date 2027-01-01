import { describe, expect, it } from "vitest";
import { about, dollars, estimateCopy } from "../src/renderer/estimate.js";

const way = { id: "local", title: "On this laptop", cloud: false, model: "large" };

describe("estimates before transcribing", () => {
  it("rounds time to what an estimate can honestly say", () => {
    expect(about(20_000)).toBe("about a minute");
    expect(about(4 * 60_000 + 20_000)).toBe("about 4 minutes");
    expect(about(89 * 60_000)).toBe("about 89 minutes");
    expect(about(190 * 60_000)).toBe("about 3 h 10 min");
  });

  it("shows cents, and says when it is less than one", () => {
    expect(dollars(0.408)).toBe("$0.41");
    expect(dollars(0.004)).toBe("less than $0.01");
  });

  it("gives no sentence without audio to go by", () => {
    expect(estimateCopy({ ...way, speed: 2 }, undefined, undefined)).toEqual([]);
    expect(estimateCopy({ ...way, speed: 2 }, 0, 0)).toEqual([]);
    expect(estimateCopy({ ...way, cloud: true, usdPerHour: 0.1 }, undefined, undefined)).toEqual([]);
  });

  it("uses the stretch for a way on this laptop and the whole recording for a service", () => {
    expect(estimateCopy({ ...way, speed: 2 }, 600_000, 6_000_000)).toEqual(["Takes about 20 minutes, going by earlier transcriptions here."]);
    expect(estimateCopy({ ...way, cloud: true, speed: 0.1, usdPerHour: 0.1 }, 600_000, 6_000_000)).toEqual(["Takes about 10 minutes, going by earlier transcriptions here.", "Costs about $0.17 at $0.10 per hour (an estimate)."]);
    // Without the whole length, the stretch is all there is to go by.
    expect(estimateCopy({ ...way, cloud: true, usdPerHour: 0.1 }, 3_600_000, undefined)).toEqual(["Costs about $0.10 at $0.10 per hour (an estimate)."]);
  });
});
