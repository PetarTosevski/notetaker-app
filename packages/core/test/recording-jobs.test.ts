import { describe, expect, it } from "vitest";
import { errorCode, FakeJobTranscriber, NotetakerError, transcribeRecordingByJobs, turnsOf, type ClipLog, type DoneClip, type JobBook, type JobPart, type TranscribeByJobsOptions } from "../src/index.js";
import { describeJobTranscriberContract } from "../src/testing/index.js";

class MemoryLog implements ClipLog {
  done: DoneClip[] = [];
  load = () => Promise.resolve([...this.done]);
  append = (clip: DoneClip) => Promise.resolve(void this.done.push(clip));
}
class MemoryBook implements JobBook {
  jobs = new Map<string, string>();
  get = (id: string) => Promise.resolve(this.jobs.get(id));
  set = (id: string, job: string | undefined) => Promise.resolve(void (job === undefined ? this.jobs.delete(id) : this.jobs.set(id, job)));
}

describeJobTranscriberContract("fake", {
  make: () => new FakeJobTranscriber(),
  makeFailing: () => Object.assign(new FakeJobTranscriber(), { failing: new Set([1]) }),
  audio: new Blob(["audio"]),
  audioMs: 1_000,
});

const parts: JobPart[] = [
  { id: "p1", channel: "mic", startMs: 0, durationMs: 60_000 },
  { id: "p2", channel: "mic", startMs: 100_000, durationMs: 30_000 },
];
function setup(t = new FakeJobTranscriber((n) => [{ text: `A${n}`, startMs: 1_000, endMs: 2_000, speaker: "1" }, { text: `B${n}`, startMs: 3_000, endMs: 4_000, speaker: "2" }, { text: `C${n}`, startMs: 5_000, endMs: 6_000, speaker: "1" }])) {
  const log = new MemoryLog();
  const jobs = new MemoryBook();
  const phases: string[] = [];
  const warned: string[] = [];
  const options: TranscribeByJobsOptions = { parts, file: (p) => Promise.resolve(new Blob([p.id.repeat(10)])), transcriber: t, log, jobs, languages: ["mk"], glossary: ["Никта"], wait: () => Promise.resolve(), onProgress: (s) => phases.push(`${s.phase} ${s.doneMs}/${s.totalMs}`), warn: (m) => warned.push(m) };
  return { t, log, jobs, phases, warned, options, run: (over: Partial<TranscribeByJobsOptions> = {}) => transcribeRecordingByJobs({ ...options, ...over }) };
}

describe("transcribeRecordingByJobs", () => {
  it("sends each file once, puts the lines on the timeline and numbers the speakers by who speaks first", async () => {
    const s = setup();
    const lines = await s.run();
    expect(s.t.submitted).toEqual([
      { name: "p1.webm", bytes: 20, languages: ["mk"], glossary: ["Никта"] },
      { name: "p2.webm", bytes: 20, languages: ["mk"], glossary: ["Никта"] },
    ]);
    expect(lines.map((l) => [l.text, l.startMs, l.channel, l.speaker])).toEqual([
      ["A1", 1_000, "mic", 1],
      ["B1", 3_000, "mic", 2],
      ["C1", 5_000, "mic", 1],
      // Another file: its labels are other people as far as anyone knows.
      ["A2", 101_000, "mic", 3],
      ["B2", 103_000, "mic", 4],
      ["C2", 105_000, "mic", 3],
    ]);
    expect(turnsOf(lines)[1]).toEqual({ channel: "mic", startMs: 3_000, endMs: 4_000, speaker: 2 });
    expect(s.phases).toEqual(["upload 0/90000", "wait 0/90000", "upload 60000/90000", "wait 60000/90000"]);
    // Nothing stays at the service or in the book.
    expect(s.t.discarded).toEqual(["job-1", "job-2"]);
    expect(s.jobs.jobs.size).toBe(0);
    expect(s.log.done.map((c) => [c.partId, c.startMs, c.endMs, c.lines.length])).toEqual([["p1", 0, 60_000, 3], ["p2", 0, 30_000, 3]]);
  });

  it("asks a job that was handed over before for its result instead of sending the file again", async () => {
    const s = setup();
    s.t.looksNeeded = 2;
    let waits = 0;
    const stopped = s.run({ wait: () => (++waits === 2 ? Promise.reject(new Error("stopped")) : Promise.resolve()) });
    await expect(stopped).rejects.toThrow("stopped");
    expect(s.jobs.jobs.get("p1")).toBe("job-1");
    expect(s.t.discarded).toEqual([]);

    const lines = await s.run();
    expect(s.t.submitted.map((x) => x.name)).toEqual(["p1.webm", "p2.webm"]);
    expect(lines).toHaveLength(6);
    // A finished file is not asked about at all the next time.
    const again = await s.run();
    expect(again).toEqual(lines);
    expect(s.t.submitted).toHaveLength(2);
  });

  it("goes on asking when the way to the service is lost for a while, and gives up after long", async () => {
    const s = setup();
    s.t.onLook = (job, look) => {
      if (job === "job-1" && look <= 3) throw new Error("offline");
    };
    expect(await s.run()).toHaveLength(6);

    const never = setup();
    never.t.onLook = () => {
      throw new Error("offline");
    };
    await expect(never.run()).rejects.toThrow("offline");
    // Still in the book: the next run asks again.
    expect(never.jobs.jobs.get("p1")).toBe("job-1");
    expect(never.t.discarded).toEqual([]);
  });

  it("sends a file once more when the service gave up on it, then passes the failure on", async () => {
    const once = setup();
    once.t.failing = new Set([1]);
    expect(await once.run()).toHaveLength(6);
    expect(once.t.submitted.map((x) => x.name)).toEqual(["p1.webm", "p1.webm", "p2.webm"]);
    expect(once.t.discarded).toEqual(["job-1", "job-2", "job-3"]);
    expect(once.warned).toHaveLength(1);

    const twice = setup();
    twice.t.failing = new Set([1, 2]);
    expect(errorCode(await twice.run().catch((e: unknown) => e))).toBe("STT_JOB_FAILED");
    expect(twice.t.discarded).toEqual(["job-1", "job-2"]);
    expect(twice.jobs.jobs.size).toBe(0);
  });

  it("passes on a refusal with a code at once and keeps the job", async () => {
    const s = setup();
    s.t.onLook = () => {
      throw new NotetakerError("STT_NO_CREDIT");
    };
    expect(errorCode(await s.run().catch((e: unknown) => e))).toBe("STT_NO_CREDIT");
    expect(s.t.submitted).toHaveLength(1);
    expect(s.jobs.jobs.get("p1")).toBe("job-1");
  });

  it("returns only the lines of the chosen stretch, and keeps all of them in the log", async () => {
    const s = setup();
    const lines = await s.run({ keep: { startMs: 3_000, endMs: 103_000 } });
    expect(lines.map((l) => [l.text, l.speaker])).toEqual([["B1", 1], ["C1", 2], ["A2", 3]]);
    expect(s.log.done.flatMap((c) => c.lines)).toHaveLength(6);
    // Another stretch needs no new job.
    expect(await s.run({ keep: { startMs: 0, endMs: 2_000 } })).toHaveLength(1);
    expect(s.t.submitted).toHaveLength(2);
  });

  it("leaves the mic's echo of a call out", async () => {
    const t = new FakeJobTranscriber(() => [{ text: "the same sentence on both channels", startMs: 1_000, endMs: 4_000, speaker: "1" }]);
    const s = setup(t);
    const both: JobPart[] = [{ id: "room", channel: "mic", startMs: 0, durationMs: 10_000 }, { id: "call", channel: "system", startMs: 0, durationMs: 10_000 }];
    expect((await s.run({ parts: both })).map((l) => l.channel)).toEqual(["system"]);
  });
});
