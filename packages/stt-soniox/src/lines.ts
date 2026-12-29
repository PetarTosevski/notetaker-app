import type { ClipLine, JobLine } from "@notetaker/core";
import { z } from "zod";

/** One piece of a word, as Soniox returns it. A token that starts a word
 *  begins with a space, except the first one. */
export const SonioxToken = z.object({
  text: z.string(),
  start_ms: z.number().optional(),
  end_ms: z.number().optional(),
  speaker: z.union([z.string(), z.number()]).nullish(),
  language: z.string().nullish(),
});
export type SonioxToken = z.infer<typeof SonioxToken>;

/** A pause this long starts a new line. */
const PAUSE_MS = 1_200;
/** A line without a full stop is cut at the next word after this length. */
const LONG_CHARS = 240;
const SENTENCE_END = /[.!?…]["»”)]?$/;

/** Tokens to lines: a new line after a sentence, at a change of speaker,
 *  after a pause, and when one gets long. Times are whole ms inside the clip. */
export function toLines(tokens: readonly SonioxToken[], clipMs: number): ClipLine[] {
  return toSpeakerLines(tokens, clipMs).map(({ speaker: _, ...line }) => line);
}

/** The same lines with Soniox's label for who says each. */
export function toSpeakerLines(tokens: readonly SonioxToken[], clipMs: number): JobLine[] {
  const lines: JobLine[] = [];
  let open: { text: string; startMs: number; endMs: number; speaker: string | undefined; languages: Map<string, number> } | undefined;
  let lastEnd = 0;
  const close = () => {
    const text = open?.text.trim() ?? "";
    if (open && text !== "") {
      const startMs = Math.max(lines.at(-1)?.startMs ?? 0, open.startMs);
      const language = [...open.languages].sort((a, b) => b[1] - a[1])[0]?.[0];
      lines.push({ text, startMs, endMs: Math.max(startMs, open.endMs), ...(language !== undefined && { language }), ...(open.speaker !== undefined && { speaker: open.speaker.slice(0, 16) }) });
    }
    open = undefined;
  };
  const inside = (ms: number) => Math.round(Math.min(clipMs, Math.max(0, ms)));
  for (const token of tokens) {
    if (token.text === "") continue;
    const startMs = inside(token.start_ms ?? lastEnd);
    const endMs = Math.max(startMs, inside(token.end_ms ?? startMs));
    const speaker = token.speaker == null ? undefined : String(token.speaker);
    const startsWord = /^\s/.test(token.text);
    if (open && ((speaker !== undefined && open.speaker !== undefined && speaker !== open.speaker) || (startsWord && (SENTENCE_END.test(open.text) || startMs - open.endMs > PAUSE_MS || open.text.length >= LONG_CHARS)))) close();
    open ??= { text: "", startMs, endMs, speaker, languages: new Map() };
    open.text += token.text;
    open.endMs = Math.max(open.endMs, endMs);
    open.speaker ??= speaker;
    if (token.language) open.languages.set(token.language, (open.languages.get(token.language) ?? 0) + token.text.length);
    lastEnd = endMs;
  }
  close();
  return lines;
}
