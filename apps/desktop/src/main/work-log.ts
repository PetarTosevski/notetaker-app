import { open, readFile, rename } from "node:fs/promises";
import type { z } from "zod";
import type { DoneClip } from "@notetaker/core";
import { RepairLogHeader, RepairLogStep, SummaryLogHeader, SummaryLogStep, TranscriptionLogClip, TranscriptionLogHeader, VoiceLogBlock, VoiceLogHeader } from "@notetaker/protocol";

/**
 * Finished pieces of a long job, one JSON line each after a header that says
 * how they were made. Every line is on the disk before the job goes on, so
 * a killed job continues from here. A torn last line is left out.
 */
class WorkLog<Header, Item> {
  constructor(
    private readonly header: z.ZodType<Header>,
    private readonly item: z.ZodType<Item>,
  ) {}

  /** undefined when there is no log, or none we can read. */
  async read(path: string): Promise<{ header: Header; items: Item[] } | undefined> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined;
      throw e;
    }
    const [first, ...rest] = raw.split("\n");
    const header = this.header.safeParse(json(first));
    if (!header.success) return undefined;
    const items = rest.flatMap((line) => {
      const parsed = this.item.safeParse(json(line));
      return parsed.success ? [parsed.data] : [];
    });
    return { header: header.data, items };
  }

  /** Replaces the log as a whole: the old one stays until the new is complete. */
  async replace(path: string, header: Header, items: readonly Item[]): Promise<void> {
    await write(`${path}.tmp`, "w", [header, ...items].map((x) => `${JSON.stringify(x)}\n`).join(""));
    await rename(`${path}.tmp`, path);
  }

  /** Opens a log to add to. Work made in another way (model, languages) is
   *  dropped: a result is made in one way from start to end. */
  async open(path: string, header: Header): Promise<{ load(): Promise<Item[]>; append(item: Item): Promise<void> }> {
    const existing = await this.read(path);
    const same = existing !== undefined && JSON.stringify(existing.header) === JSON.stringify(this.header.parse(header));
    if (!same) await write(path, "w", `${JSON.stringify(header)}\n`);
    return {
      load: async () => (same ? existing.items : []),
      // Starts with a line break, so it never continues a torn line.
      append: (item) => write(path, "a", `\n${JSON.stringify(item)}\n`),
    };
  }
}

// The schemas describe the same shapes as core's types; zod only writes
// optional fields as `| undefined`.
export const clipLog = new WorkLog(TranscriptionLogHeader, TranscriptionLogClip as unknown as z.ZodType<DoneClip>);
export const summaryLog = new WorkLog(SummaryLogHeader, SummaryLogStep);
export const repairLog = new WorkLog(RepairLogHeader, RepairLogStep);
export const voiceLog = new WorkLog(VoiceLogHeader, VoiceLogBlock);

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
