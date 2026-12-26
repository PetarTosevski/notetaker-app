import type { Channel, SessionSpeakers, SpeakerTurn, TranscriptSegment } from "@notetaker/protocol";
import { NotetakerError } from "./errors.js";
import { BATCH_SAMPLE_RATE, type RecordingSource } from "./recording-transcription.js";

/** A voice heard in one block of audio. */
export interface BlockVoice {
  /** The voice as a unit vector; similar voices have a high dot product. */
  embedding: number[];
  /** How much of it there was. */
  speechMs: number;
}

export interface BlockVoices {
  voices: BlockVoice[];
  /** Who spoke when inside the block; `voice` indexes `voices`. */
  turns: { startMs: number; endMs: number; voice: number }[];
}

/** Port: finds the voices in one block of 16 kHz audio. It may split one
 *  person into several voices, but should not mix two people into one. */
export interface VoiceAnalyzer {
  readonly id: string;
  analyze(samples: Int16Array): Promise<BlockVoices>;
}

/** A finished block; turns are on the session's timeline. */
export interface DoneBlock extends BlockVoices {
  partId: string;
  channel: Channel;
  /** Start and end inside the part: with the part id, this identifies the block. */
  startMs: number;
  endMs: number;
}

/** Port: finished blocks survive a restart. */
export interface BlockLog {
  load(): Promise<DoneBlock[]>;
  append(block: DoneBlock): Promise<void>;
}

/** Memory and time for finding voices grow with the square of the length,
 *  so a recording is analysed in blocks and the voices are matched after. */
export const VOICE_BLOCK_MS = 10 * 60_000;

export interface AnalyzeVoicesOptions {
  source: RecordingSource;
  analyzer: VoiceAnalyzer;
  log: BlockLog;
  beforeBlock?: () => Promise<void>;
  onProgress?: (doneMs: number, totalMs: number) => void;
}

/** Finds the voices in a whole recording, skipping blocks in the log. */
export async function analyzeVoices(o: AnalyzeVoicesOptions): Promise<DoneBlock[]> {
  const done = new Map((await o.log.load()).map((b) => [`${b.partId}:${b.startMs}`, b]));
  const totalMs = o.source.parts.reduce((n, p) => n + p.durationMs, 0);
  const out: DoneBlock[] = [];
  let before = 0;
  for (const part of o.source.parts) {
    for await (const { startMs, samples } of blocks(o.source.pcm(part))) {
      const endMs = startMs + Math.round((samples.length / BATCH_SAMPLE_RATE) * 1000);
      let block = done.get(`${part.id}:${startMs}`);
      if (!block) {
        await o.beforeBlock?.();
        const found = await o.analyzer.analyze(samples).catch((cause: unknown) => {
          throw new NotetakerError("SPEAKERS_FAILED", undefined, { cause });
        });
        const at = part.startMs + startMs;
        block = {
          partId: part.id,
          channel: part.channel,
          startMs,
          endMs,
          voices: found.voices,
          turns: found.turns.map((t) => ({ ...t, startMs: at + t.startMs, endMs: at + t.endMs })),
        };
        await o.log.append(block);
      }
      out.push(block);
      o.onProgress?.(Math.min(totalMs, before + endMs), totalMs);
    }
    before += part.durationMs;
  }
  return out;
}

async function* blocks(audio: AsyncIterable<Int16Array>): AsyncGenerator<{ startMs: number; samples: Int16Array }> {
  const size = (VOICE_BLOCK_MS / 1000) * BATCH_SAMPLE_RATE;
  let buffer = new Int16Array(size);
  let filled = 0;
  let startMs = 0;
  for await (const piece of audio) {
    let from = 0;
    while (from < piece.length) {
      const n = Math.min(piece.length - from, size - filled);
      buffer.set(piece.subarray(from, from + n), filled);
      filled += n;
      from += n;
      if (filled === size) {
        yield { startMs, samples: buffer };
        buffer = new Int16Array(size);
        filled = 0;
        startMs += VOICE_BLOCK_MS;
      }
    }
  }
  if (filled > 0) yield { startMs, samples: buffer.slice(0, filled) };
}

// ------------------------------------------------------------------- linking

/** Less speech than this gives an unreliable embedding. Such a voice never
 *  counts as a person of its own: it joins the person it sounds most like. */
const RELIABLE_MS = 2_000;
/** Without a known number of people: voices less alike than this are
 *  different people. */
const SAME_PERSON = 0.4;

/**
 * Decides which voices belong to the same person, across all blocks, and
 * returns everyone's turns in time order. People are numbered 1..N by when
 * they first speak. `count` is how many people there were, when known.
 */
export function linkVoices(blocks: readonly Pick<DoneBlock, "channel" | "voices" | "turns">[], count?: number): SpeakerTurn[] {
  return linkSpeakers(blocks, count).turns;
}

/** Like linkVoices, and also what each person sounds like. */
export function linkSpeakers(blocks: readonly Pick<DoneBlock, "channel" | "voices" | "turns">[], count?: number): { turns: SpeakerTurn[]; voices: Map<number, BlockVoice> } {
  const voices = blocks.flatMap((b) => b.voices);
  if (voices.length === 0) return { turns: [], voices: new Map() };
  const bySpeech = voices.map((_, i) => i).sort((a, b) => voices[b]!.speechMs - voices[a]!.speechMs);
  const wanted = count ?? 1;
  const reliable = bySpeech.filter((i, rank) => rank < wanted || voices[i]!.speechMs >= RELIABLE_MS);
  const people = cluster(reliable, voices, count);
  for (const i of bySpeech) {
    if (reliable.includes(i)) continue;
    const scores = people.map((p) => dot(voices[i]!.embedding, p.sum) / (Math.hypot(...p.sum) || 1));
    people[scores.indexOf(Math.max(...scores))]!.members.push(i);
  }
  const personOf = new Map(people.flatMap((p, n) => p.members.map((i) => [i, n] as const)));

  const turns: SpeakerTurn[] = [];
  let offset = 0;
  for (const block of blocks) {
    for (const t of block.turns) turns.push({ channel: block.channel, startMs: t.startMs, endMs: t.endMs, speaker: personOf.get(offset + t.voice)! });
    offset += block.voices.length;
  }
  turns.sort((a, b) => a.startMs - b.startMs);
  const order = new Map<number, number>();
  for (const t of turns) if (!order.has(t.speaker)) order.set(t.speaker, order.size + 1);
  const heard = new Map<number, BlockVoice>();
  for (const [n, person] of people.entries()) {
    const speaker = order.get(n);
    if (speaker !== undefined) heard.set(speaker, { embedding: unit(person.sum), speechMs: person.members.reduce((ms, i) => ms + voices[i]!.speechMs, 0) });
  }
  return { turns: turns.map((t) => ({ ...t, speaker: order.get(t.speaker)! })), voices: heard };
}

interface Person {
  members: number[];
  /** Sum of the members' embeddings, weighted by their speech. */
  sum: number[];
  weight: number;
}

/** Merges the two most alike until `count` are left, or until no two are
 *  alike enough. Alike = average over all pairs, weighted by speech. */
function cluster(indexes: readonly number[], voices: readonly BlockVoice[], count: number | undefined): Person[] {
  const people: Person[] = indexes.map((i) => {
    const v = voices[i]!;
    const weight = Math.max(1, v.speechMs);
    return { members: [i], sum: v.embedding.map((x) => x * weight), weight };
  });
  while (people.length > Math.max(1, count ?? 1)) {
    let best = -Infinity;
    let pair: [number, number] = [0, 1];
    for (let a = 0; a < people.length; a++) {
      for (let b = a + 1; b < people.length; b++) {
        const alike = dot(people[a]!.sum, people[b]!.sum) / (people[a]!.weight * people[b]!.weight);
        if (alike > best) {
          best = alike;
          pair = [a, b];
        }
      }
    }
    if (count === undefined && best < SAME_PERSON) break;
    const [a, b] = pair;
    const from = people[b]!;
    const into = people[a]!;
    into.members.push(...from.members);
    into.sum = into.sum.map((x, i) => x + from.sum[i]!);
    into.weight += from.weight;
    people.splice(b, 1);
  }
  return people;
}

export function unit(v: readonly number[]): number[] {
  const length = Math.hypot(...v) || 1;
  return v.map((x) => x / length);
}

export function dot(a: readonly number[], b: readonly number[]): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) n += a[i]! * b[i]!;
  return n;
}

// ------------------------------------------------------------------ labelling

/** A line this far from any turn has no speaker. */
const NEAR_MS = 1_000;

/** Who says a transcript line: the person who talks most during it, or the
 *  nearest turn when nobody was detected (Whisper's times are not exact). */
export function speakerOf(line: { channel: Channel; startMs: number; endMs: number }, turns: readonly SpeakerTurn[]): number | undefined {
  const spoken = new Map<number, number>();
  let nearest: number | undefined;
  let distance = NEAR_MS;
  for (const t of turns) {
    if (t.startMs > line.endMs + NEAR_MS) break;
    if (t.channel !== line.channel) continue;
    const overlap = Math.min(t.endMs, line.endMs) - Math.max(t.startMs, line.startMs);
    if (overlap > 0) spoken.set(t.speaker, (spoken.get(t.speaker) ?? 0) + overlap);
    else if (-overlap < distance) {
      distance = -overlap;
      nearest = t.speaker;
    }
  }
  if (spoken.size === 0) return nearest;
  return [...spoken].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

/** The names given so far, by speaker number. */
export function speakerNames(speakers: Pick<SessionSpeakers, "renames">): Map<number, string> {
  const names = new Map<number, string>();
  for (const r of speakers.renames) {
    if (r.name === "") names.delete(r.speaker);
    else names.set(r.speaker, r.name);
  }
  return names;
}

/** What to call the speaker of a line: a name, "Speaker 2", or undefined
 *  when nobody was found for it. */
export function speakerLabels(segments: readonly TranscriptSegment[], speakers: SessionSpeakers | undefined): (string | undefined)[] {
  if (!speakers) return segments.map((s) => s.speaker);
  const names = speakerNames(speakers);
  return segments.map((s) => {
    const n = speakerOf(s, speakers.turns);
    return n === undefined ? s.speaker : (names.get(n) ?? `Speaker ${n}`);
  });
}

/** Names for regrouped speakers: each keeps the name of the person whose
 *  turns it shares the most time with; a name goes to one speaker only. */
export function carryNames(before: SessionSpeakers, turns: readonly SpeakerTurn[], at: number): SessionSpeakers["renames"] {
  const shared: { speaker: number; name: string; ms: number }[] = [];
  for (const [old, name] of speakerNames(before)) {
    const own = before.turns.filter((t) => t.speaker === old);
    const perSpeaker = new Map<number, number>();
    for (const t of turns) {
      for (const o of own) {
        if (o.channel !== t.channel) continue;
        const ms = Math.min(o.endMs, t.endMs) - Math.max(o.startMs, t.startMs);
        if (ms > 0) perSpeaker.set(t.speaker, (perSpeaker.get(t.speaker) ?? 0) + ms);
      }
    }
    for (const [speaker, ms] of perSpeaker) shared.push({ speaker, name, ms });
  }
  const out: SessionSpeakers["renames"] = [];
  for (const s of shared.sort((a, b) => b.ms - a.ms)) {
    if (out.some((r) => r.speaker === s.speaker || r.name === s.name)) continue;
    out.push({ speaker: s.speaker, name: s.name, at });
  }
  return out;
}
