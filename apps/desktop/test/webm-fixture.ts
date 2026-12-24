/** Builds files shaped like Chromium's MediaRecorder output: a live stream
 *  with a Segment and Clusters of unknown size, no Duration and no Cues. */
const UNKNOWN = Buffer.from("01ffffffffffffff", "hex");

function el(id: string, ...data: Buffer[]): Buffer {
  const body = Buffer.concat(data);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(0x10000000 | body.length);
  return Buffer.concat([Buffer.from(id, "hex"), size, body]);
}
const u = (n: number, bytes = 4) => {
  const b = Buffer.alloc(bytes);
  b.writeUIntBE(n, 0, bytes);
  return b;
};

export const liveHeader = Buffer.concat([
  el("1a45dfa3", el("4282", Buffer.from("webm"))),
  Buffer.from("18538067", "hex"),
  UNKNOWN,
  el("1549a966", el("2ad7b1", u(1_000_000)), el("4d80", Buffer.from("Chrome"))),
  el("1654ae6b", el("ae", el("d7", u(1, 1)), el("86", Buffer.from("A_OPUS")))),
]);

export function block(relativeMs: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head[0] = 0x81; // track 1
  head.writeInt16BE(relativeMs, 1);
  head[3] = 0x80; // key frame
  return el("a3", head, payload);
}

export function clusterStart(timestampMs: number): Buffer {
  return Buffer.concat([Buffer.from("1f43b675", "hex"), UNKNOWN, el("e7", u(timestampMs))]);
}

/** `ms` of audio in 30 s clusters, one block per `blockMs`. */
export function liveWebm(ms: number, blockMs = 60, payload: Buffer = Buffer.from([1, 2, 3])): Buffer<ArrayBuffer> {
  const out: Buffer[] = [liveHeader];
  for (let start = 0; start < ms; start += 30_000) {
    out.push(clusterStart(start));
    for (let t = start; t < Math.min(ms, start + 30_000); t += blockMs) out.push(block(t - start, payload));
  }
  return Buffer.concat(out);
}
