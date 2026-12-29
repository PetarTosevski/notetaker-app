import { describe, expect, it } from "vitest";
import { TranscriptRepair, type RepairLogStep, type TranscriptSegment } from "@notetaker/protocol";
import {
  acceptedRepairs,
  FakeTranscriptRepairer,
  ManualClock,
  REPAIR_CHUNK_LINES,
  REPAIR_CONTEXT_LINES,
  repairChunks,
  repairedSegments,
  repairTranscript,
  type RepairLog,
  type SpokenLine,
} from "../src/index.js";

const line = (seq: number, text = `ред ${seq}`): SpokenLine => ({ id: `seg_${seq}`, seq, startMs: seq * 1000, endMs: seq * 1000 + 900, who: "Room", text });
const lines = (n: number) => Array.from({ length: n }, (_, i) => line(i));

function memoryLog(steps: RepairLogStep[] = []): RepairLog & { steps: RepairLogStep[] } {
  return { steps, load: async () => [...steps], append: async (s) => void steps.push(s) };
}

describe("acceptedRepairs", () => {
  const heard = [line(0, "бараф во академска да ги купам лајтновелзот"), line(1, "да"), line(2, "најдов некои ако ги нема сите волюмс")];

  it("takes a corrected line as it is, with tidy spaces", () => {
    expect(acceptedRepairs(heard, [{ id: "seg_0", text: " барав во Академска  да ги купам light novels-от " }])).toEqual([{ id: "seg_0", text: "барав во Академска да ги купам light novels-от" }]);
  });

  it("leaves out lines that aren't in the stretch, come twice, are empty or didn't change", () => {
    const returned = [
      { id: "seg_9", text: "нема таков ред" },
      { id: "seg_2", text: "најдов некои ама ги нема сите volumes" },
      { id: "seg_2", text: "втор обид" },
      { id: "seg_1", text: "  " },
      { id: "seg_0", text: "бараф во академска да ги купам лајтновелзот" },
    ];
    expect(acceptedRepairs(heard, returned)).toEqual([{ id: "seg_2", text: "најдов некои ама ги нема сите volumes" }]);
  });

  it("refuses a line that was rewritten into something much longer or shorter", () => {
    expect(acceptedRepairs(heard, [{ id: "seg_1", text: "да, секако, тоа е точно така како што рече и јас се согласувам" }])).toEqual([]);
    expect(acceptedRepairs(heard, [{ id: "seg_0", text: "барав" }])).toEqual([]);
    // A short line may still become another short word.
    expect(acceptedRepairs(heard, [{ id: "seg_1", text: "не" }])).toEqual([{ id: "seg_1", text: "не" }]);
  });
});

describe("repairTranscript", () => {
  const upper = () => new FakeTranscriptRepairer((l) => (l.seq % 2 === 0 ? l.text.toUpperCase() : undefined));

  it("reads the transcript in stretches, each with the lines before it, and keeps what changed", async () => {
    const all = lines(REPAIR_CHUNK_LINES * 2 + 5);
    const repairer = upper();
    const log = memoryLog();
    const progress: number[] = [];
    const repair = await repairTranscript({ sessionId: "ses_1", lines: all, glossary: ["Ана"], repairer, log, clock: new ManualClock(77), onProgress: (f) => progress.push(f) });

    expect(TranscriptRepair.parse(repair)).toMatchObject({ sessionId: "ses_1", model: "fake-repairer", createdAt: 77 });
    expect(repair.lines).toHaveLength(Math.ceil(all.length / 2));
    expect(repair.lines[0]).toEqual({ id: "seg_0", text: "РЕД 0" });
    // In the transcript's order, whatever order the answers came in.
    expect(repair.lines.map((l) => Number(l.id.slice(4)))).toEqual([...repair.lines.map((l) => Number(l.id.slice(4)))].sort((a, b) => a - b));

    const requests = [...repairer.requests].sort((a, b) => Number(a.ids[0]!.slice(4)) - Number(b.ids[0]!.slice(4)));
    expect(requests.map((r) => r.ids.length)).toEqual([REPAIR_CHUNK_LINES, REPAIR_CHUNK_LINES, 5]);
    expect(requests[0]!.before).toEqual([]);
    expect(requests[1]!.before).toHaveLength(REPAIR_CONTEXT_LINES);
    expect(requests[1]!.before.at(-1)).toBe(`seg_${REPAIR_CHUNK_LINES - 1}`);
    expect(requests.every((r) => r.glossary[0] === "Ана")).toBe(true);
    expect(log.steps.map((s) => s.index).sort()).toEqual([0, 1, 2]);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
  });

  it("goes on after a failure without asking again for what is done", async () => {
    const all = lines(REPAIR_CHUNK_LINES * 3);
    const log = memoryLog();
    const failing = upper();
    failing.failAt = 2;
    await expect(repairTranscript({ sessionId: "ses_1", lines: all, glossary: [], repairer: failing, log, clock: new ManualClock() })).rejects.toThrow("down");
    const kept = log.steps.length;
    expect(kept).toBeGreaterThan(0);

    const again = upper();
    const repair = await repairTranscript({ sessionId: "ses_1", lines: all, glossary: [], repairer: again, log, clock: new ManualClock() });
    expect(again.requests).toHaveLength(3 - kept);
    expect(repair.lines).toHaveLength(all.length / 2);
  });

  it("stops when asked, before the next request", async () => {
    const repairer = upper();
    let asked = 0;
    const beforeStep = async () => {
      if (++asked > 1) throw new Error("stopped");
    };
    await expect(repairTranscript({ sessionId: "s", lines: lines(REPAIR_CHUNK_LINES * 6), glossary: [], repairer, log: memoryLog(), clock: new ManualClock(), beforeStep })).rejects.toThrow("stopped");
    expect(repairer.requests.length).toBeLessThanOrEqual(1);
  });

  it("checks a log from disk like an answer, and has nothing to do with no lines", async () => {
    const log = memoryLog([{ index: 0, lines: [{ id: "seg_1", text: "ред еден" }, { id: "seg_404", text: "нема" }] }, { index: 7, lines: [] }]);
    const repairer = upper();
    const repair = await repairTranscript({ sessionId: "s", lines: lines(3), glossary: [], repairer, log, clock: new ManualClock() });
    expect(repairer.requests).toEqual([]);
    expect(repair.lines).toEqual([{ id: "seg_1", text: "ред еден" }]);
    await expect(repairTranscript({ sessionId: "s", lines: [], glossary: [], repairer, log, clock: new ManualClock() })).rejects.toThrow();
  });
});

describe("repairedSegments", () => {
  const segments: TranscriptSegment[] = [0, 1, 2].map((seq) => ({ id: `seg_${seq}`, sessionId: "s", seq, channel: "mic", text: `ред ${seq}`, startMs: seq * 1000, endMs: seq * 1000 + 900 }));

  it("puts the corrections in place and changes nothing else", () => {
    const read = repairedSegments(segments, { lines: [{ id: "seg_1", text: "поправен" }, { id: "seg_gone", text: "x" }] });
    expect(read.map((s) => s.text)).toEqual(["ред 0", "поправен", "ред 2"]);
    expect(read.map(({ text: _, ...rest }) => rest)).toEqual(segments.map(({ text: _, ...rest }) => rest));
    expect(segments[1]!.text).toBe("ред 1");
  });

  it("is the transcript itself without a repair", () => {
    expect(repairedSegments(segments, undefined)).toEqual(segments);
    expect(repairChunks(lines(REPAIR_CHUNK_LINES + 1)).map((c) => c.length)).toEqual([REPAIR_CHUNK_LINES, 1]);
  });
});
