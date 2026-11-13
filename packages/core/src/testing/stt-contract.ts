/**
 * The behaviour every SttEngine must have (rule A4: substitutable engines).
 * Each engine package runs this suite against its own engine, so the session
 * can swap engines without special cases.
 *
 * ```ts
 * describeSttEngineContract("whisper-local", {
 *   makeEngine: () => new WhisperEngine(...),
 *   speech: loadFixtureFrames("hello.wav"),
 * });
 * ```
 */
import { describe, expect, it } from "vitest";
import type { Channel } from "@notetaker/protocol";
import type { AudioFrame, SttEngine, SttResult, SttStreamOptions } from "../stt.js";

export interface SttContractFixture {
  makeEngine(): SttEngine | Promise<SttEngine>;
  /** Frames containing at least one spoken sentence. */
  speech: AudioFrame[];
  sampleRate?: number;
  languages?: string[];
}

async function run(fixture: SttContractFixture) {
  const engine = await fixture.makeEngine();
  const channels = [...new Set(fixture.speech.map((f) => f.channel))] as Channel[];
  const options: SttStreamOptions = { sampleRate: fixture.sampleRate ?? 16_000, channels, languages: fixture.languages ?? [] };
  const results: SttResult[] = [];
  const errors: Error[] = [];
  const stream = await engine.open(options, {
    onResult: (r) => results.push(r),
    onError: (e) => errors.push(e),
  });
  for (const frame of fixture.speech) stream.push(frame);
  await stream.flush();
  await stream.close();
  return { engine, channels, results, errors };
}

export function describeSttEngineContract(name: string, fixture: SttContractFixture): void {
  describe(`SttEngine contract: ${name}`, () => {
    it("has a non-empty id", async () => {
      const engine = await fixture.makeEngine();
      expect(engine.id).toMatch(/\S/);
    });

    it("produces at least one final result for speech, with no errors", async () => {
      const { results, errors } = await run(fixture);
      expect(errors).toEqual([]);
      expect(results.some((r) => r.isFinal && r.text.trim() !== "")).toBe(true);
    });

    it("reports only channels it was opened with, and sane time ranges", async () => {
      const { results, channels } = await run(fixture);
      for (const r of results) {
        expect(channels).toContain(r.channel);
        expect(r.startMs).toBeGreaterThanOrEqual(0);
        expect(r.endMs).toBeGreaterThanOrEqual(r.startMs);
        if (r.confidence !== undefined) {
          expect(r.confidence).toBeGreaterThanOrEqual(0);
          expect(r.confidence).toBeLessThanOrEqual(1);
        }
      }
    });

    it("emits finals in start-time order per channel", async () => {
      const { results } = await run(fixture);
      const last = new Map<Channel, number>();
      for (const r of results.filter((x) => x.isFinal)) {
        expect(r.startMs).toBeGreaterThanOrEqual(last.get(r.channel) ?? 0);
        last.set(r.channel, r.startMs);
      }
    });

    it("emits nothing after close", async () => {
      const engine = await fixture.makeEngine();
      const channels = [...new Set(fixture.speech.map((f) => f.channel))] as Channel[];
      let after = 0;
      let closed = false;
      const stream = await engine.open(
        { sampleRate: fixture.sampleRate ?? 16_000, channels, languages: fixture.languages ?? [] },
        { onResult: () => void (closed && after++), onError: () => void (closed && after++) },
      );
      await stream.close();
      closed = true;
      for (const frame of fixture.speech) {
        try {
          stream.push(frame);
        } catch {
          // Throwing on push after close is allowed; emitting is not.
        }
      }
      expect(after).toBe(0);
    });
  });
}
