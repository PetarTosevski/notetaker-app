import { describe, expect, it } from "vitest";
import {
  builtInProfiles,
  errorCode,
  FakeSummarizer,
  meetingProfile,
  normalizeSections,
  ProfileRegistry,
  ttrpgSessionProfile,
} from "../src/index.js";
import { describeSummarizerContract } from "../src/testing/index.js";

describeSummarizerContract("fake", { makeSummarizer: () => new FakeSummarizer() });

describe("ProfileRegistry", () => {
  it("finds registered profiles and rejects unknown ones by code", () => {
    const registry = new ProfileRegistry(builtInProfiles);
    expect(registry.ids()).toEqual(["meeting", "ttrpg-session"]);
    expect(registry.get("ttrpg-session")).toBe(ttrpgSessionProfile);
    expect(registry.has("standup")).toBe(false);
    let code;
    try {
      registry.get("standup");
    } catch (e) {
      code = errorCode(e);
    }
    expect(code).toBe("SUMMARY_PROFILE_UNKNOWN");
  });

  it("refuses to register the same id twice (a programming error)", () => {
    const registry = new ProfileRegistry([meetingProfile]);
    expect(() => registry.register(meetingProfile)).toThrow(/already registered/);
  });

  it("built-in profiles have unique section keys", () => {
    for (const p of builtInProfiles) {
      const keys = p.sections.map((s) => s.key);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
});

describe("normalizeSections", () => {
  it("keeps only the profile's sections, in profile order, with profile titles", () => {
    const out = normalizeSections(
      meetingProfile,
      [
        { key: "decisions", title: "Whatever", items: [{ text: " Ship on March 3. ", sourceSegmentIds: ["a", "a", "zzz"] }] },
        { key: "jokes", title: "Jokes", items: [{ text: "lol", sourceSegmentIds: [] }] },
        { key: "decisions", title: "Dup", items: [{ text: "   ", sourceSegmentIds: [] }, { text: "Ana owns notes.", sourceSegmentIds: ["b"] }] },
      ],
      new Set(["a", "b"]),
    );
    expect(out.map((s) => s.key)).toEqual(["topics", "decisions", "action-items", "open-questions"]);
    expect(out[1]).toEqual({
      key: "decisions",
      title: "Decisions",
      items: [
        { text: "Ship on March 3.", sourceSegmentIds: ["a"] },
        { text: "Ana owns notes.", sourceSegmentIds: ["b"] },
      ],
    });
    expect(out[0]?.items).toEqual([]);
  });
});
