/** The behaviour every JobTranscriber must have (rule A4). */
import { describe, expect, it } from "vitest";
import { errorCode } from "../errors.js";
import type { JobLine, JobTranscriber } from "../recording-jobs.js";

export interface JobTranscriberFixture {
  /** A transcriber whose service hears speech in the file. */
  make(): JobTranscriber;
  /** A transcriber whose service gives up on every job. */
  makeFailing(): JobTranscriber;
  audio: Blob;
  /** How long the audio is. */
  audioMs: number;
}

async function lines(t: JobTranscriber, job: string): Promise<JobLine[]> {
  for (let look = 0; look < 50; look++) {
    const result = await t.result(job);
    if (result) return result;
  }
  throw new Error("the job never finished");
}

export function describeJobTranscriberContract(name: string, fixture: JobTranscriberFixture): void {
  describe(`JobTranscriber contract: ${name}`, () => {
    it("names itself and says how much one job takes", () => {
      const t = fixture.make();
      expect(t.id).toMatch(/^.{1,64}$/);
      expect(t.maxJobMs).toBeGreaterThan(0);
    });

    it("names a job with a string that still works on another instance", async () => {
      const job = await fixture.make().submit({ file: fixture.audio, name: "a.webm" }, { languages: [] });
      expect(job).toMatch(/^.{1,500}$/);
      expect(JSON.parse(JSON.stringify(job))).toBe(job);
    });

    it("returns non-empty lines, in order, inside the file, in whole ms", async () => {
      const t = fixture.make();
      const result = await lines(t, await t.submit({ file: fixture.audio, name: "a.webm" }, { languages: ["mk"], glossary: ["Zyxwolf"] }));
      expect(result.length).toBeGreaterThan(0);
      let last = 0;
      for (const l of result) {
        expect(l.text.trim()).toBe(l.text);
        expect(l.text).not.toBe("");
        expect(l.text).not.toMatch(/Zyxwolf/);
        expect(Number.isInteger(l.startMs) && Number.isInteger(l.endMs)).toBe(true);
        expect(l.startMs).toBeGreaterThanOrEqual(last);
        expect(l.endMs).toBeGreaterThanOrEqual(l.startMs);
        expect(l.endMs).toBeLessThanOrEqual(fixture.audioMs);
        if (l.speaker !== undefined) expect(l.speaker).toMatch(/^.{1,16}$/);
        last = l.startMs;
      }
    });

    it("rejects with STT_JOB_FAILED when the service gave up, and discards without complaint", async () => {
      const t = fixture.makeFailing();
      const job = await t.submit({ file: fixture.audio, name: "a.webm" }, { languages: [] });
      expect(errorCode(await lines(t, job).catch((e: unknown) => e))).toBe("STT_JOB_FAILED");
      await expect(t.discard(job)).resolves.toBeUndefined();
      await expect(t.discard(job)).resolves.toBeUndefined();
    });
  });
}
