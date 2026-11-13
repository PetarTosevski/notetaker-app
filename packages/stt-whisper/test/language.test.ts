import { describe, expect, it } from "vitest";
import { AUTO, decideLanguage, initialLanguage, isWhisperLanguage, WHISPER_LANGUAGES } from "../src/index.js";

describe("initialLanguage", () => {
  it("forces a single language, auto-detects otherwise", () => {
    expect(initialLanguage([])).toBe(AUTO);
    expect(initialLanguage(["mk"])).toBe("mk");
    expect(initialLanguage(["mk", "en"])).toBe(AUTO);
  });
});

describe("decideLanguage", () => {
  it("accepts a forced language as is", () => {
    expect(decideLanguage(["mk"], "mk", "sr", { sr: 0.9 })).toEqual({ kind: "accept", language: "mk" });
  });

  it("accepts any detection when no languages are listed", () => {
    expect(decideLanguage([], AUTO, "de", undefined)).toEqual({ kind: "accept", language: "de" });
    expect(decideLanguage([], AUTO, undefined, undefined)).toEqual({ kind: "accept", language: undefined });
  });

  it("accepts a detection inside the list", () => {
    expect(decideLanguage(["mk", "en"], AUTO, "en", undefined)).toEqual({ kind: "accept", language: "en" });
  });

  it("retries as the most likely listed language when detection falls outside", () => {
    const probs = { sr: 0.6, mk: 0.15, en: 0.25 };
    expect(decideLanguage(["mk", "en"], AUTO, "sr", probs)).toEqual({ kind: "retry", language: "en" });
  });

  it("retries as the first listed language without probabilities", () => {
    expect(decideLanguage(["mk", "en"], AUTO, "sr", undefined)).toEqual({ kind: "retry", language: "mk" });
    expect(decideLanguage(["mk", "en"], AUTO, undefined, undefined)).toEqual({ kind: "retry", language: "mk" });
  });
});

describe("WHISPER_LANGUAGES", () => {
  it("knows Whisper's codes", () => {
    expect(Object.keys(WHISPER_LANGUAGES)).toHaveLength(100);
    expect(isWhisperLanguage("mk")).toBe(true);
    expect(isWhisperLanguage("toString")).toBe(false);
    expect(isWhisperLanguage("xx")).toBe(false);
  });
});
