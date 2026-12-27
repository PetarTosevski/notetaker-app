/** The behaviour every BatchTranscriber must have (rule A4). */
import { describe, expect, it } from "vitest";
import { BATCH_SAMPLE_RATE, type BatchTranscriber } from "../recording-transcription.js";

export interface BatchTranscriberFixture {
  /** A transcriber whose backend hears speech in the clip. */
  make(): BatchTranscriber;
  /** A transcriber whose backend is broken. */
  makeFailing(): BatchTranscriber;
  speech: Int16Array;
}

export function describeBatchTranscriberContract(name: string, fixture: BatchTranscriberFixture): void {
  describe(`BatchTranscriber contract: ${name}`, () => {
    it("names itself", () => {
      expect(fixture.make().id).toMatch(/^.{1,64}$/);
    });

    it("returns non-empty lines, in order, inside the clip, in whole ms", async () => {
      const lines = await fixture.make().transcribe({ samples: fixture.speech, languages: [] });
      expect(lines.length).toBeGreaterThan(0);
      let last = 0;
      for (const l of lines) {
        expect(l.text.trim()).toBe(l.text);
        expect(l.text).not.toBe("");
        expect(Number.isInteger(l.startMs) && Number.isInteger(l.endMs)).toBe(true);
        expect(l.startMs).toBeGreaterThanOrEqual(last);
        expect(l.endMs).toBeGreaterThanOrEqual(l.startMs);
        expect(l.endMs).toBeLessThanOrEqual((fixture.speech.length / BATCH_SAMPLE_RATE) * 1000);
        last = l.startMs;
      }
    });

    it("takes a glossary and earlier text as hints: they are not in the result by themselves", async () => {
      const lines = await fixture.make().transcribe({ samples: fixture.speech, languages: [], glossary: ["Zyxwolf"], previousText: "Qvortex" });
      expect(lines.map((l) => l.text).join(" ")).not.toMatch(/Zyxwolf|Qvortex/);
    });

    it("rejects when the backend fails, instead of returning no text", async () => {
      await expect(fixture.makeFailing().transcribe({ samples: fixture.speech, languages: [] })).rejects.toThrow();
    });
  });
}
