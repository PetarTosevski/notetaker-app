import { describe, expect, it } from "vitest";
import type { KnownPerson } from "@notetaker/protocol";
import { linkSpeakers, matchVoices, unit } from "../src/index.js";

const person = (name: string, ...v: number[]): KnownPerson => ({ id: name, name, embedding: unit(v), analyzer: "a", speechMs: 60_000, sessionIds: ["s"], updatedAt: 0 });
const voice = (speechMs: number, ...v: number[]) => ({ embedding: unit(v), speechMs });
const ana = person("Ana", 1, 0, 0);
const boro = person("Boro", 0, 1, 0);

describe("matchVoices", () => {
  it("recognises people, whatever their number is now", () => {
    expect(matchVoices(new Map([[1, voice(60_000, 0.2, 1, 0)], [2, voice(60_000, 1, 0.1, 0.2)]]), [ana, boro])).toEqual([
      { speaker: 1, personId: "Boro", name: "Boro", confident: true },
      { speaker: 2, personId: "Ana", name: "Ana", confident: true },
    ]);
  });

  it("names nobody new, and nobody by a few words", () => {
    expect(matchVoices(new Map([[1, voice(60_000, 0.2, 0.2, 1)], [2, voice(3_000, 1, 0, 0)]]), [ana, boro])).toEqual([]);
  });

  it("gives a name to one speaker only, and says when it isn't sure", () => {
    const two = matchVoices(new Map([[1, voice(60_000, 1, 0.3, 0)], [2, voice(60_000, 1, 0.35, 0)]]), [ana]);
    expect(two).toEqual([{ speaker: 1, personId: "Ana", name: "Ana", confident: false }]);
    expect(matchVoices(new Map([[1, voice(60_000, 1, 0, 1.6)]]), [ana])).toMatchObject([{ confident: false }]);
  });
});

describe("linkSpeakers", () => {
  it("gives each speaker's voice under the number used in the turns", () => {
    const block = { channel: "mic" as const, voices: [voice(9_000, 1, 0), voice(8_000, 0, 1), voice(7_000, 1, 0.1)], turns: [{ startMs: 5_000, endMs: 9_000, voice: 0 }, { startMs: 0, endMs: 4_000, voice: 1 }, { startMs: 10_000, endMs: 12_000, voice: 2 }] };
    const { turns, voices } = linkSpeakers([block], 2);
    expect(turns.map((t) => t.speaker)).toEqual([1, 2, 2]);
    expect(voices.get(1)).toMatchObject({ speechMs: 8_000, embedding: [0, 1] });
    expect(voices.get(2)!.speechMs).toBe(16_000);
  });
});
