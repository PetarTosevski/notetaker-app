import { describe, expect, it } from "vitest";
import { finalizeWebm, sliceWebm } from "../src/main/webm.js";
import { block, clusterStart, liveHeader, liveWebm } from "./webm-fixture.js";

interface Node { id: string; at: number; data: Buffer }

/** An independent, strict reader: every size must be known and exact. */
function read(b: Buffer): Node[] {
  const out: Node[] = [];
  let pos = 0;
  while (pos < b.length) {
    const at = pos;
    const idLen = Math.clz32(b[pos]!) - 23;
    const id = b.subarray(pos, pos + idLen).toString("hex");
    pos += idLen;
    const sizeLen = Math.clz32(b[pos]!) - 23;
    let size = BigInt(`0x${b.subarray(pos, pos + sizeLen).toString("hex")}`);
    size &= (1n << BigInt(7 * sizeLen)) - 1n;
    pos += sizeLen;
    if (pos + Number(size) > b.length) throw new Error(`${id} at ${at} runs past the end`);
    out.push({ id, at, data: b.subarray(pos, pos + Number(size)) });
    pos += Number(size);
  }
  return out;
}
const num = (b: Buffer) => Number(BigInt(`0x${b.toString("hex")}`));
const only = (nodes: Node[], id: string) => {
  const found = nodes.filter((n) => n.id === id);
  expect(found).toHaveLength(1);
  return found[0]!;
};

function inspect(file: Buffer) {
  const top = read(file);
  expect(top.map((n) => n.id)).toEqual(["1a45dfa3", "18538067"]);
  const segment = read(top[1]!.data);
  const clusters = segment.filter((n) => n.id === "1f43b675");
  const cues = read(only(segment, "1c53bb6b").data).map((c) => {
    const point = read(c.data);
    return { time: num(only(point, "b3").data), at: num(only(read(only(point, "b7").data), "f1").data) };
  });
  const seeks = read(only(segment, "114d9b74").data).map((s) => {
    const f = read(s.data);
    return { id: only(f, "53ab").data.toString("hex"), at: num(only(f, "53ac").data) };
  });
  return { segment, clusters, cues, seeks, durationMs: only(read(only(segment, "1549a966").data), "4489").data.readDoubleBE(0) };
}

describe("finalizeWebm", () => {
  it("makes a 4 h recording complete and seekable", () => {
    const fourHours = 4 * 3_600_000;
    const live = liveWebm(fourHours, 500);
    const done = finalizeWebm(live)!;
    expect(done.durationMs).toBe(fourHours);

    const f = inspect(done.bytes);
    expect(f.durationMs).toBe(fourHours);
    expect(f.cues).toHaveLength(480);
    // Every index entry points at the cluster that starts at its time.
    expect(f.cues.map((c) => c.at)).toEqual(f.clusters.map((c) => c.at));
    expect(f.cues[479]!.time).toBe(fourHours - 30_000);
    for (const s of f.seeks) expect(only(f.segment, s.id).at).toBe(s.at);
    // Not one block is lost.
    expect(f.clusters.reduce((n, c) => n + read(c.data).filter((x) => x.id === "a3").length, 0)).toBe(fourHours / 500);
  });

  it("keeps everything up to the last complete block of a cut-off file", () => {
    const live = liveWebm(60_000);
    for (const cut of [1, 5, 9]) {
      const f = inspect(finalizeWebm(live.subarray(0, live.length - cut))!.bytes);
      expect(f.durationMs).toBe(60_000 - 60);
    }
    // Cut inside the header of a new cluster.
    expect(finalizeWebm(Buffer.concat([liveWebm(30_000), clusterStart(30_000).subarray(0, 7)]))!.durationMs).toBe(30_000);
  });

  it("gives the same file when run again on a finished one", () => {
    const once = finalizeWebm(liveWebm(90_000))!;
    expect(finalizeWebm(once.bytes)!.bytes.equals(once.bytes)).toBe(true);
  });

  it("handles a single block", () => {
    const one = Buffer.concat([liveHeader, clusterStart(0), block(0, Buffer.from([9]))]);
    expect(finalizeWebm(one)).toMatchObject({ durationMs: 0 });
  });

  it("refuses files without audio", () => {
    expect(finalizeWebm(Buffer.alloc(0))).toBeUndefined();
    expect(finalizeWebm(Buffer.from("not a webm file"))).toBeUndefined();
    expect(finalizeWebm(liveHeader)).toBeUndefined();
    expect(finalizeWebm(liveHeader.subarray(0, 40))).toBeUndefined();
  });
});

describe("sliceWebm", () => {
  it("splits into files of their own that together hold everything", () => {
    const slices = sliceWebm(finalizeWebm(liveWebm(300_000))!.bytes, 120_000);
    expect(slices.map((s) => s.startMs)).toEqual([0, 120_000, 240_000]);
    expect(slices.map((s) => finalizeWebm(s.bytes)!.durationMs)).toEqual([120_000, 120_000, 60_000]);
    expect(sliceWebm(Buffer.from("noise"), 1_000)).toEqual([]);
  });
});
