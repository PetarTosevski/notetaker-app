import { describe, expect, it } from "vitest";
import { withoutEcho } from "../src/echo.js";

const line = (channel: "mic" | "system", startMs: number, endMs: number, text: string) => ({ channel, startMs, endMs, text });
const texts = (lines: { channel: string; text: string }[]) => lines.map((l) => `${l.channel}: ${l.text}`);

describe("withoutEcho", () => {
  it("keeps a remote sentence once, as the call's", () => {
    const lines = [
      line("system", 10_000, 14_000, "Ќе го пратам извештајот до петок."),
      // The room's mic hears it half a second later, a little differently.
      line("mic", 10_500, 14_600, "ќе го пратам извештаот до петок"),
    ];
    expect(texts(withoutEcho(lines))).toEqual(["system: Ќе го пратам извештајот до петок."]);
  });

  it("keeps someone in the room who talks over the call", () => {
    const lines = [
      line("system", 10_000, 16_000, "Ќе го пратам извештајот до петок, ако стигнат бројките."),
      line("mic", 11_000, 15_000, "чекај, петок е доцна, ни треба во среда"),
    ];
    expect(withoutEcho(lines)).toHaveLength(2);
  });

  it("keeps a mic line that has the echo and a local voice mixed", () => {
    const lines = [
      line("system", 10_000, 14_000, "ќе го пратам извештајот до петок"),
      line("mic", 10_400, 16_000, "ќе го пратам извештајот не не тоа не е договорено така со нив"),
    ];
    expect(withoutEcho(lines)).toHaveLength(2);
  });

  it("finds an echo that Whisper split differently on the two channels", () => {
    const lines = [
      line("system", 20_000, 23_000, "Прво да ги поминеме задачите"),
      line("system", 23_000, 27_000, "од минатата недела, па потоа буџетот."),
      line("mic", 20_600, 27_500, "прво да ги поминеме задачите од минатата недела па потоа буџетот"),
    ];
    expect(texts(withoutEcho(lines))).toEqual(["system: Прво да ги поминеме задачите", "system: од минатата недела, па потоа буџетот."]);
  });

  it("does not take the same words said at another time for an echo", () => {
    const lines = [line("system", 10_000, 13_000, "се согласувам со тоа"), line("mic", 60_000, 63_000, "се согласувам со тоа")];
    expect(withoutEcho(lines)).toHaveLength(2);
  });

  it("keeps a single short word, which both sides say all the time", () => {
    const lines = [line("system", 10_000, 10_600, "да"), line("mic", 10_300, 10_900, "да")];
    expect(withoutEcho(lines)).toHaveLength(2);
  });

  it("changes nothing without a call channel, and never drops the call's lines", () => {
    const room = [line("mic", 0, 2_000, "добро утро на сите"), line("mic", 2_000, 4_000, "добро утро на сите")];
    expect(withoutEcho(room)).toEqual(room);
    const call = [line("system", 0, 2_000, "добро утро на сите"), line("system", 500, 2_500, "добро утро на сите")];
    expect(withoutEcho(call)).toEqual(call);
  });
});
