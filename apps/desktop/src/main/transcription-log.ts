import { open, readFile } from "node:fs/promises";
import { TranscriptionLogClip, TranscriptionLogHeader } from "@notetaker/protocol";
import type { ClipLog, DoneClip } from "@notetaker/core";

export interface LogFile {
  header: TranscriptionLogHeader;
  clips: DoneClip[];
}

/** Reads a transcription.jsonl; undefined when there is none, or none we
 *  can read. A torn last line (crash mid-write) is left out. */
export async function readLog(path: string): Promise<LogFile | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined;
    throw e;
  }
  const [first, ...rest] = raw.split("\n");
  const header = TranscriptionLogHeader.safeParse(json(first));
  if (!header.success) return undefined;
  const clips = rest.flatMap((line) => {
    const clip = TranscriptionLogClip.safeParse(json(line));
    if (!clip.success) return [];
    return [{ ...clip.data, lines: clip.data.lines.map(({ language, ...l }) => ({ ...l, ...(language !== undefined && { language }) })) }];
  });
  return { header: header.data, clips };
}

/** The work log of one job. Work done with another model or other languages
 *  is dropped: a transcript is made in one way from start to end. */
export async function openLog(path: string, header: TranscriptionLogHeader): Promise<ClipLog> {
  const existing = await readLog(path);
  const same = existing !== undefined && JSON.stringify(existing.header) === JSON.stringify(TranscriptionLogHeader.parse(header));
  const clips = same ? existing.clips : [];
  if (!same) await write(path, "w", `${JSON.stringify(header)}\n`);
  return {
    load: async () => clips,
    // Starts with a line break, so it never continues a torn line.
    append: (clip) => write(path, "a", `\n${JSON.stringify(clip)}\n`),
  };
}

async function write(path: string, flags: "w" | "a", text: string): Promise<void> {
  const file = await open(path, flags, 0o600);
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

function json(line: string | undefined): unknown {
  try {
    return JSON.parse(line ?? "");
  } catch {
    return undefined;
  }
}
