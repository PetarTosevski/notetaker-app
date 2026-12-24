/**
 * Completes a WebM file written by Chromium's MediaRecorder. Such a file is
 * a live stream: it has no duration and no index, so players can't seek in
 * it, and after a crash it ends mid-block. `finalizeWebm` rewrites the
 * container (known sizes, Duration, SeekHead, Cues) around the same audio
 * blocks; nothing is decoded or re-encoded.
 *
 * Only what MediaRecorder writes for one audio track is supported.
 * Element ids: https://www.rfc-editor.org/rfc/rfc9559 (Matroska).
 */
const ID = {
  ebml: 0x1a45dfa3,
  segment: 0x18538067,
  seekHead: 0x114d9b74,
  seek: 0x4dbb,
  seekId: 0x53ab,
  seekPosition: 0x53ac,
  info: 0x1549a966,
  timestampScale: 0x2ad7b1,
  duration: 0x4489,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackNumber: 0xd7,
  cluster: 0x1f43b675,
  timestamp: 0xe7,
  simpleBlock: 0xa3,
  blockGroup: 0xa0,
  block: 0xa1,
  cues: 0x1c53bb6b,
  cuePoint: 0xbb,
  cueTime: 0xb3,
  cueTrackPositions: 0xb7,
  cueTrack: 0xf7,
  cueClusterPosition: 0xf1,
  void: 0xec,
} as const;

/** Elements directly under Segment: any of them ends a cluster of unknown size. */
const TOP_LEVEL: ReadonlySet<number> = new Set([ID.seekHead, ID.info, ID.tracks, ID.cluster, ID.cues, 0x1941a469, 0x1043a770, 0x1254c367]);

export interface FinalizedWebm {
  bytes: Buffer;
  durationMs: number;
}

/** Returns undefined when the file holds no usable audio. */
export function finalizeWebm(input: Buffer): FinalizedWebm | undefined {
  const source = parse(input);
  if (!source?.info || !source.tracks || source.clusters.length === 0) return undefined;

  const scale = source.timestampScale; // ns per tick
  let lastTick = 0;
  let previousTick = 0;
  for (const cluster of source.clusters) {
    for (const tick of cluster.ticks) {
      if (tick <= lastTick) continue;
      previousTick = lastTick;
      lastTick = tick;
    }
  }
  // The last block lasts about as long as the one before it.
  const durationTicks = lastTick + (lastTick - previousTick);

  const duration = Buffer.alloc(8);
  duration.writeDoubleBE(durationTicks);
  const info = element(ID.info, source.info, element(ID.duration, duration));
  const tracks = element(ID.tracks, source.tracks);
  const seekHeadSize = seekHead(0, 0, 0).length;
  const infoAt = seekHeadSize;
  const tracksAt = infoAt + info.length;

  const body: Buffer[] = [];
  const cues: Buffer[] = [];
  let at = tracksAt + tracks.length;
  for (const cluster of source.clusters) {
    const bytes = element(ID.cluster, element(ID.timestamp, uint(cluster.timestamp)), ...cluster.blocks);
    cues.push(
      element(
        ID.cuePoint,
        element(ID.cueTime, uint(cluster.ticks[0]!)),
        element(ID.cueTrackPositions, element(ID.cueTrack, uint(source.trackNumber)), element(ID.cueClusterPosition, uint(at))),
      ),
    );
    body.push(bytes);
    at += bytes.length;
  }
  const segment = element(ID.segment, seekHead(infoAt, tracksAt, at), info, tracks, ...body, element(ID.cues, ...cues));
  return { bytes: Buffer.concat([source.header, segment]), durationMs: Math.round((durationTicks * scale) / 1e6) };
}

export interface WebmSlice {
  /** Where the slice starts in the file. */
  startMs: number;
  /** A complete WebM file of its own, starting at 0. */
  bytes: Buffer;
}

/** Splits a file into short ones (whole clusters, about `sliceMs` each), so
 *  hours of audio can be decoded without holding them in memory. */
export function sliceWebm(input: Buffer, sliceMs: number): WebmSlice[] {
  const source = parse(input);
  if (!source?.info || !source.tracks) return [];
  const { header, info, tracks, timestampScale } = source;
  const toMs = (ticks: number) => (ticks * timestampScale) / 1e6;
  const groups: Cluster[][] = [];
  for (const cluster of source.clusters) {
    const group = groups.at(-1);
    if (group && toMs(cluster.timestamp - group[0]!.timestamp) < sliceMs) group.push(cluster);
    else groups.push([cluster]);
  }
  return groups.map((group) => {
    const start = group[0]!.timestamp;
    const clusters = group.map((c) => element(ID.cluster, element(ID.timestamp, uint(c.timestamp - start)), ...c.blocks));
    return { startMs: Math.round(toMs(start)), bytes: Buffer.concat([header, element(ID.segment, element(ID.info, info), element(ID.tracks, tracks), ...clusters)]) };
  });
}

// ------------------------------------------------------------------- reading

interface Cluster {
  timestamp: number;
  /** Absolute time of each block, in ticks. */
  ticks: number[];
  /** The complete SimpleBlock and BlockGroup elements, as they were. */
  blocks: Buffer[];
}

interface Source {
  header: Buffer;
  info: Buffer | undefined;
  timestampScale: number;
  tracks: Buffer | undefined;
  trackNumber: number;
  clusters: Cluster[];
}

interface Element {
  id: number;
  start: number;
  dataStart: number;
  /** End of the data, or undefined for an element of unknown size. */
  end: number | undefined;
}

function parse(b: Buffer): Source | undefined {
  const header = readElement(b, 0);
  if (header?.id !== ID.ebml || header.end === undefined || header.end > b.length) return undefined;
  const segment = readElement(b, header.end);
  if (segment?.id !== ID.segment) return undefined;

  const out: Source = { header: b.subarray(0, header.end), info: undefined, timestampScale: 1_000_000, tracks: undefined, trackNumber: 1, clusters: [] };
  let pos = segment.dataStart;
  for (;;) {
    const el = readElement(b, pos);
    if (!el) break;
    if (el.id === ID.cluster) {
      const { cluster, next } = readCluster(b, el);
      if (cluster.blocks.length > 0) out.clusters.push(cluster);
      pos = next;
      continue;
    }
    if (el.end === undefined || el.end > b.length) break; // cut off
    if (el.id === ID.info) {
      const kept: Buffer[] = [];
      for (const child of children(b, el.dataStart, el.end)) {
        if (child.id === ID.timestampScale) out.timestampScale = readUint(b, child.dataStart, child.end);
        if (child.id !== ID.duration && child.id !== ID.void) kept.push(b.subarray(child.start, child.end));
      }
      out.info = Buffer.concat(kept);
    } else if (el.id === ID.tracks) {
      out.tracks = b.subarray(el.dataStart, el.end);
      for (const entry of children(b, el.dataStart, el.end)) {
        if (entry.id !== ID.trackEntry) continue;
        for (const field of children(b, entry.dataStart, entry.end)) {
          if (field.id === ID.trackNumber) out.trackNumber = readUint(b, field.dataStart, field.end);
        }
      }
    }
    pos = el.end;
  }
  return out;
}

/** Reads blocks until the cluster ends, or up to the last complete one. */
function readCluster(b: Buffer, el: Element): { cluster: Cluster; next: number } {
  const cluster: Cluster = { timestamp: 0, ticks: [], blocks: [] };
  const limit = Math.min(el.end ?? b.length, b.length);
  let pos = el.dataStart;
  while (pos < limit) {
    const child = readElement(b, pos);
    if (!child || (el.end === undefined && TOP_LEVEL.has(child.id))) break;
    if (child.end === undefined || child.end > limit) return { cluster, next: b.length }; // cut off
    if (child.id === ID.timestamp) cluster.timestamp = readUint(b, child.dataStart, child.end);
    const block = child.id === ID.simpleBlock ? child : child.id === ID.blockGroup ? children(b, child.dataStart, child.end).find((c) => c.id === ID.block) : undefined;
    if (block) {
      // Block data: track number (vint), int16 time relative to the cluster, flags, audio.
      const track = readVint(b, block.dataStart);
      if (track && block.dataStart + track.length + 3 <= limit) {
        cluster.ticks.push(cluster.timestamp + b.readInt16BE(block.dataStart + track.length));
        cluster.blocks.push(b.subarray(child.start, child.end));
      }
    }
    pos = child.end;
  }
  return { cluster, next: el.end ?? pos };
}

/** The complete children of an element of known size. */
function children(b: Buffer, start: number, end: number): (Element & { end: number })[] {
  const out: (Element & { end: number })[] = [];
  let pos = start;
  while (pos < end) {
    const el = readElement(b, pos);
    if (!el || el.end === undefined || el.end > end) break;
    out.push({ ...el, end: el.end });
    pos = el.end;
  }
  return out;
}

function readElement(b: Buffer, start: number): Element | undefined {
  const first = b[start];
  if (first === undefined) return undefined;
  const idLength = Math.clz32(first) - 23;
  if (idLength > 4 || start + idLength > b.length) return undefined;
  const size = readVint(b, start + idLength);
  if (!size) return undefined;
  const dataStart = start + idLength + size.length;
  return { id: b.readUIntBE(start, idLength), start, dataStart, end: size.value === undefined ? undefined : dataStart + size.value };
}

/** A variable-length number; its value is undefined for "unknown size" (all ones). */
function readVint(b: Buffer, start: number): { length: number; value: number | undefined } | undefined {
  const first = b[start];
  if (first === undefined || first === 0) return undefined;
  const length = Math.clz32(first) - 23;
  if (start + length > b.length) return undefined;
  const mask = 0xff >> length;
  let value = first & mask;
  let unknown = value === mask;
  for (let i = 1; i < length; i++) {
    const byte = b[start + i]!;
    value = value * 256 + byte;
    unknown &&= byte === 0xff;
  }
  return { length, value: unknown ? undefined : value };
}

function readUint(b: Buffer, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) value = value * 256 + b[i]!;
  return value;
}

// ------------------------------------------------------------------- writing

function element(id: number, ...data: Buffer[]): Buffer {
  const size = data.reduce((n, d) => n + d.length, 0);
  const idBytes = Buffer.from(id.toString(16), "hex");
  // Sizes are always 8 bytes long: simple, and valid everywhere.
  const head = Buffer.alloc(8);
  head.writeBigUInt64BE((1n << 56n) | BigInt(size));
  return Buffer.concat([idBytes, head, ...data]);
}

/** Always 8 bytes, so offsets can be computed before they are known. */
function uint(value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(value));
  return b;
}

/** Where Info, Tracks and Cues are, relative to the start of Segment's data. */
function seekHead(infoAt: number, tracksAt: number, cuesAt: number): Buffer {
  const entry = (id: number, at: number) =>
    element(ID.seek, element(ID.seekId, Buffer.from(id.toString(16), "hex")), element(ID.seekPosition, uint(at)));
  return element(ID.seekHead, entry(ID.info, infoAt), entry(ID.tracks, tracksAt), entry(ID.cues, cuesAt));
}
