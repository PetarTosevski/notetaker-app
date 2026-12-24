/** The behaviour every VoiceAnalyzer must have (rule A4). */
import { describe, expect, it } from "vitest";
import { BATCH_SAMPLE_RATE } from "../recording-transcription.js";
import type { VoiceAnalyzer } from "../speakers.js";

export interface VoiceAnalyzerFixture {
  make(): VoiceAnalyzer | Promise<VoiceAnalyzer>;
  /** Audio with at least one person talking for some seconds. */
  speech: Int16Array;
  timeoutMs?: number;
}

export function describeVoiceAnalyzerContract(name: string, fixture: VoiceAnalyzerFixture): void {
  describe(`VoiceAnalyzer contract: ${name}`, () => {
    it("returns unit embeddings and turns inside the block", { timeout: fixture.timeoutMs ?? 5_000 }, async () => {
      const analyzer = await fixture.make();
      expect(analyzer.id).toMatch(/^.{1,64}$/);
      const { voices, turns } = await analyzer.analyze(fixture.speech);
      expect(voices.length).toBeGreaterThan(0);
      for (const v of voices) {
        expect(Math.hypot(...v.embedding)).toBeCloseTo(1, 3);
        expect(v.embedding).toHaveLength(voices[0]!.embedding.length);
        expect(v.speechMs).toBeGreaterThan(0);
      }
      for (const t of turns) {
        expect(voices[t.voice]).toBeDefined();
        expect(Number.isInteger(t.startMs) && Number.isInteger(t.endMs)).toBe(true);
        expect(t.startMs).toBeGreaterThanOrEqual(0);
        expect(t.endMs).toBeGreaterThanOrEqual(t.startMs);
        expect(t.endMs).toBeLessThanOrEqual((fixture.speech.length / BATCH_SAMPLE_RATE) * 1000);
      }
      const silence = await analyzer.analyze(new Int16Array(BATCH_SAMPLE_RATE * 3));
      expect(silence).toEqual({ voices: [], turns: [] });
    });
  });
}
