import type { NoteSection, TranscriptSegment } from "@notetaker/protocol";
import { formatOffset, type NotesRequest, type SummaryProfile } from "@notetaker/core";

/**
 * Prompt building for the Claude summarizer. Segment ids are long, so the
 * model sees short per-request references ("S1", "S2", ...) and the adapter
 * maps them back.
 */
export class SourceRefs {
  private readonly idToRef = new Map<string, string>();
  private readonly refToId = new Map<string, string>();

  ref(id: string): string {
    let ref = this.idToRef.get(id);
    if (!ref) {
      ref = `S${this.idToRef.size + 1}`;
      this.idToRef.set(id, ref);
      this.refToId.set(ref, id);
    }
    return ref;
  }

  /** Known ids for the refs, unknown refs dropped. */
  ids(refs: readonly string[]): string[] {
    return refs.flatMap((r) => {
      const id = this.refToId.get(r.trim());
      return id ? [id] : [];
    });
  }
}

/** The stable part of the prompt for a profile (cached between passes). */
export function systemPrompt(profile: SummaryProfile): string {
  const sections = profile.sections.map((s) => `- "${s.key}" (${s.title}): ${s.description}`).join("\n");
  return [
    "You keep live notes for a recording that is being transcribed as it happens.",
    profile.instructions,
    "",
    "Note sections, by key:",
    sections,
    "",
    "Rules:",
    "- You receive the current notes and only the transcript that arrived since. Return the complete, updated notes: keep what is still true, merge new information into existing items, correct items the new transcript contradicts, and add new items.",
    "- Each item is one short, self-contained line written in the language most of the transcript is in. No filler and no speculation: only what was actually said.",
    "- Cite the transcript lines that support each item in `sources`, using their references (S1, S2, ...). Keep the sources of items you carry over.",
    "- The transcript comes from speech recognition: fix obvious mis-hearings silently, and ignore fragments that carry no meaning.",
    "- Leave a section's items empty when nothing belongs in it.",
  ].join("\n");
}

function renderNotes(previous: readonly NoteSection[], refs: SourceRefs): string {
  const withItems = previous.filter((s) => s.items.length > 0);
  if (withItems.length === 0) return "(no notes yet)";
  return withItems
    .map((s) => {
      const items = s.items.map((i) => {
        const sources = i.sourceSegmentIds.map((id) => refs.ref(id));
        return `- ${i.text}${sources.length > 0 ? ` [${sources.join(", ")}]` : ""}`;
      });
      return `## ${s.key}\n${items.join("\n")}`;
    })
    .join("\n\n");
}

function renderTranscript(segments: readonly TranscriptSegment[], refs: SourceRefs): string {
  if (segments.length === 0) return "(no new transcript)";
  return segments
    .map((s) => `${refs.ref(s.id)} [${formatOffset(s.startMs)}] ${s.speaker ?? (s.channel === "mic" ? "room" : "remote")}: ${s.text}`)
    .join("\n");
}

export function userPrompt(request: NotesRequest, refs: SourceRefs, task: "notes" | "summary"): string {
  const ask =
    task === "notes"
      ? "Return the updated notes."
      : `The recording has ended. Return the final notes and an \`overview\`: ${request.profile.overviewHint}`;
  return [
    "<current_notes>",
    renderNotes(request.previous, refs),
    "</current_notes>",
    "",
    "<new_transcript>",
    renderTranscript(request.segments, refs),
    "</new_transcript>",
    "",
    ask,
  ].join("\n");
}
