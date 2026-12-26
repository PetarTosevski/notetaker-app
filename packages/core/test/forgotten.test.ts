import { describe, expect, it } from "vitest";
import { ForgottenWatch, type ForgottenAction } from "../src/index.js";

const MIN = 60_000;
const db = (d: number) => 10 ** (d / 20);

/** Feeds a level every 2 s for some minutes; returns what happened, when. */
function setup() {
  let now = 0;
  const watch = new ForgottenWatch(0);
  const events: [ForgottenAction, number][] = [];
  const feed = (minutes: number, level: number | ((i: number) => number)) => {
    for (let i = 0; i < minutes * 30; i++) {
      now += 2_000;
      const action = watch.level(db(typeof level === "number" ? level : level(i)), now);
      if (action !== "none") events.push([action, Math.round(now / MIN)]);
      if (action.startsWith("stop")) return;
    }
  };
  return { watch, events, feed, sleep: (minutes: number) => void (now += minutes * MIN), at: () => now };
}

describe("ForgottenWatch", () => {
  it("reminds after 15 quiet minutes, once, and stops after 45", () => {
    const s = setup();
    s.feed(60, -15);
    s.feed(60, -40);
    expect(s.events).toEqual([["remind", 75], ["stop-quiet", 105]]);
  });

  it("isn't kept going by a door now and then, or by a TV in the next room", () => {
    const s = setup();
    s.feed(60, -15);
    s.feed(60, (i) => (i % 150 === 0 ? -5 : -26));
    expect(s.events.map((e) => e[0])).toEqual(["remind", "stop-quiet"]);
  });

  it("starts over when people talk again, or say they are still there", () => {
    const s = setup();
    s.feed(30, -15);
    s.feed(40, -45);
    s.feed(5, -16);
    s.feed(40, -45);
    s.watch.stillHere(s.at());
    s.feed(40, -45);
    expect(s.events.map((e) => e[0])).toEqual(["remind", "remind", "remind"]);
  });

  it("doesn't stop a session in which nobody has talked yet", () => {
    const s = setup();
    s.feed(120, -60);
    expect(s.events).toEqual([]);
  });

  it("stops when the laptop wakes after a long sleep, but not after a short one", () => {
    const s = setup();
    s.feed(10, -15);
    s.sleep(10);
    s.feed(5, -15);
    expect(s.events).toEqual([]);
    s.sleep(37); // 2026-12-24: lid closed 00:26, opened at home at 01:03
    s.feed(1, -30);
    expect(s.events).toEqual([["stop-slept", 62]]);
  });
});
