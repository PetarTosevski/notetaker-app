import { describe, expect, it } from "vitest";
import { markFound, searchTranscript, stepMatch } from "../src/renderer/transcript-search.js";

const lines = [
  { id: "a", text: "Го отворам ковчегот.", speaker: "Ана" },
  { id: "b", text: "Наоѓаш сребрен клуч. Клучот е ладен.", speaker: "Speaker 2" },
  { id: "c", text: "The key opens the gate.", speaker: "Ана" },
];

describe("searchTranscript", () => {
  it("finds words whatever their capitals, in Cyrillic too, and says where", () => {
    expect(searchTranscript(lines, "КЛУЧ")).toEqual([{ id: "b", ranges: [[15, 19], [21, 25]] }]);
    expect(searchTranscript(lines, "  key ")).toEqual([{ id: "c", ranges: [[4, 7]] }]);
  });

  it("finds a speaker's lines by their name, with nothing to mark in the words", () => {
    expect(searchTranscript(lines, "ана")).toEqual([
      { id: "a", ranges: [] },
      { id: "c", ranges: [] },
    ]);
    expect(searchTranscript(lines, "speaker 2").map((f) => f.id)).toEqual(["b"]);
  });

  it("finds nothing for an empty search or words that aren't there", () => {
    expect(searchTranscript(lines, "   ")).toEqual([]);
    expect(searchTranscript(lines, "dragon")).toEqual([]);
  });

  it("doesn't count overlapping places twice", () => {
    expect(searchTranscript([{ id: "x", text: "aaaa", speaker: "" }], "aa")).toEqual([{ id: "x", ranges: [[0, 2], [2, 4]] }]);
  });

  it("keeps positions true for letters that change length in lower case", () => {
    // "İ" lower-cases to two characters: that line is compared as written.
    expect(searchTranscript([{ id: "x", text: "İstanbul key", speaker: "" }], "key")).toEqual([{ id: "x", ranges: [[9, 12]] }]);
  });
});

describe("markFound", () => {
  it("cuts the text around the found places", () => {
    expect(markFound("Наоѓаш клуч тука", [[7, 11]])).toEqual([
      { text: "Наоѓаш ", found: false },
      { text: "клуч", found: true },
      { text: " тука", found: false },
    ]);
    expect(markFound("key key", [[0, 3], [4, 7]]).map((p) => (p.found ? `[${p.text}]` : p.text)).join("")).toBe("[key] [key]");
    expect(markFound("nothing", [])).toEqual([{ text: "nothing", found: false }]);
    expect(markFound("", [])).toEqual([{ text: "", found: false }]);
  });
});

describe("stepMatch", () => {
  it("goes round at both ends", () => {
    expect(stepMatch(0, 3, 1)).toBe(1);
    expect(stepMatch(2, 3, 1)).toBe(0);
    expect(stepMatch(0, 3, -1)).toBe(2);
    expect(stepMatch(0, 0, 1)).toBe(0);
  });
});
