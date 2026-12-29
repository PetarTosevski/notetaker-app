import type { NoteSection, SessionExportFile, SessionRecord, TranscriptSegment } from "@notetaker/protocol";
import { speakerLabels } from "./speakers.js";
import { repairedSegments } from "./transcript-repair.js";
import { formatOffset } from "./transcript-store.js";

/** "2 h 31 min", "39 min", "45 s". */
export function formatDuration(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min === 0) return `${Math.floor(ms / 1000)} s`;
  const h = Math.floor(min / 60);
  return h > 0 ? `${h} h ${min % 60} min` : `${min} min`;
}

/** How a channel is named to people: the mic hears the room, system
 *  audio is the other side of a call. */
export function channelName(channel: TranscriptSegment["channel"]): "Room" | "Call" {
  return channel === "system" ? "Call" : "Room";
}

export function toExportFile(record: SessionRecord, exportedAt: number): SessionExportFile {
  return { format: "notetaker.session", schemaVersion: 1, exportedAt, record };
}

/** Characters that would turn transcript text into Markdown syntax. */
const MARKDOWN_SPECIAL = /[\\`*_[\]<>#|]/g;
const escape = (text: string) => text.replace(MARKDOWN_SPECIAL, (c) => `\\${c}`);

/**
 * A session as a Markdown document: facts, summary (or the latest notes),
 * then the transcript. Times are offsets into the recording; the date is
 * UTC so the same record always gives the same file.
 */
export function toMarkdown(record: SessionRecord, opts: { profileTitle?: string } = {}): string {
  const { session, notes, summary } = record;
  // As it reads with the corrections; the .json export keeps both.
  const segments = repairedSegments(record.segments, record.repair);
  const labels = speakerLabels(segments, record.speakers);
  const at = new Map(segments.map((s) => [s.id, s.startMs]));
  const out: string[] = [`# ${escape(session.title || "Untitled session")}`, ""];

  const started = session.startedAt ?? session.createdAt;
  const facts = [`Date: ${new Date(started).toISOString().slice(0, 10)}`];
  if (session.startedAt !== undefined && session.endedAt !== undefined) facts.push(`Length: ${formatDuration(session.endedAt - session.startedAt)}`);
  facts.push(`Profile: ${opts.profileTitle ?? session.profile}`);
  if (session.languages.length > 0) facts.push(`Languages: ${session.languages.join(", ")}`);
  facts.push(`Audio: ${session.channels.map(channelName).join(" + ")}`);
  facts.push(`Speech: ${session.sttEngine}${session.sttModel === undefined ? "" : ` (${session.sttModel})`}`);
  out.push(...facts.map((f) => `- ${f}`), "");

  const sections = (list: readonly NoteSection[]) => {
    for (const section of list.filter((s) => s.items.length > 0)) {
      out.push(`### ${escape(section.title)}`, "");
      for (const item of section.items) {
        const first = item.sourceSegmentIds[0];
        const ms = first === undefined ? undefined : at.get(first);
        out.push(`- ${escape(item.text)}${ms === undefined ? "" : ` (${formatOffset(ms)})`}`);
      }
      out.push("");
    }
  };
  if (summary) {
    out.push("## Summary", "");
    if (summary.keynote !== undefined) out.push(`**${escape(summary.keynote)}**`, "");
    out.push(escape(summary.overview), "");
    sections(summary.sections);
    if (summary.chapters && summary.chapters.length > 0) {
      out.push("## Chapters", "");
      for (const c of summary.chapters) {
        out.push(`### ${formatOffset(c.startMs)} ${escape(c.title)}`, "", escape(c.brief), "", ...c.details.map((d) => `- ${escape(d.text)}`), "");
      }
    }
  } else if (notes) {
    out.push("## Notes", "");
    sections(notes.sections);
  }

  out.push("## Transcript", "");
  if (segments.length === 0) out.push("_Nothing was transcribed._", "");
  for (const [i, s] of segments.entries()) out.push(`**${formatOffset(s.startMs)} ${escape(labels[i] ?? channelName(s.channel))}:** ${escape(s.text)}`, "");
  return out.join("\n").replace(/\n+$/, "\n");
}

/** "the-hollow-lantern-session-7-2026-11-14.md". */
export function exportFileName(record: SessionRecord, format: "markdown" | "json"): string {
  const slug =
    (record.session.title || "session")
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "session";
  const date = new Date(record.session.startedAt ?? record.session.createdAt).toISOString().slice(0, 10);
  return `${slug}-${date}.${format === "markdown" ? "md" : "json"}`;
}
