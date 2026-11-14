import type { Channel, PartialTranscript, TranscriptSegment } from "@notetaker/protocol";

/**
 * In-memory transcript for one session: an append-only list of final
 * segments plus the current partial per channel. Persistence comes later
 * behind the same interface.
 */
export class TranscriptStore {
  private readonly segments: TranscriptSegment[] = [];
  private readonly partials = new Map<Channel, PartialTranscript>();

  /** Next seq to assign. */
  get nextSeq(): number {
    return this.segments.length;
  }

  appendFinal(segment: TranscriptSegment): void {
    if (segment.seq !== this.segments.length) {
      throw new Error(`expected seq ${this.segments.length}, got ${segment.seq}`);
    }
    this.segments.push(segment);
    this.partials.delete(segment.channel);
  }

  setPartial(partial: PartialTranscript): void {
    this.partials.set(partial.channel, partial);
  }

  clearPartials(): void {
    this.partials.clear();
  }

  all(): readonly TranscriptSegment[] {
    return this.segments;
  }

  /** Final segments with seq > afterSeq (afterSeq = -1 returns everything). */
  since(afterSeq: number): readonly TranscriptSegment[] {
    return this.segments.slice(afterSeq + 1);
  }

  currentPartials(): PartialTranscript[] {
    return [...this.partials.values()];
  }

  /** Plain-text rendering in time order, for summarization and export. */
  toText(segments: readonly TranscriptSegment[] = this.segments): string {
    return [...segments]
      .sort((a, b) => a.startMs - b.startMs || a.seq - b.seq)
      .map((s) => `[${formatOffset(s.startMs)}] ${s.speaker ?? s.channel}: ${s.text}`)
      .join("\n");
  }
}

/** "01:02:03", or "02:03" under an hour, for an offset in ms. */
export function formatOffset(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}
