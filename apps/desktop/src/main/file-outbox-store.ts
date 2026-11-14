import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { Delivery } from "@notetaker/protocol";
import { headsOf, reviveRow, systemClock, type Clock, type NewOutboxRow, type OutboxRow, type OutboxStore } from "@notetaker/core";

const Row = z.object({
  id: z.number().int().positive(),
  integrationId: z.string().min(1),
  delivery: Delivery,
  status: z.enum(["pending", "dead"]),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.number(),
  createdAt: z.number(),
  lastError: z.string().optional(),
});

/** outbox.json (rule D2: schemaVersion, readers dispatch on it). */
const OutboxFileV1 = z.object({ schemaVersion: z.literal(1), nextId: z.number().int().positive(), rows: z.array(Row) });
const OutboxFile = z.discriminatedUnion("schemaVersion", [OutboxFileV1]);
type OutboxFile = z.infer<typeof OutboxFile>;

/**
 * The outbox as one JSON file, rewritten atomically on every change. Rows
 * are removed once delivered, so the file stays small; a long outage grows
 * it by one row per batch. A corrupt file is moved aside (never silently
 * dropped) and the outbox starts empty.
 */
export class FileOutboxStore implements OutboxStore {
  private state: OutboxFile | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly warn: (message: string) => void = () => undefined,
    private readonly clock: Clock = systemClock,
  ) {}

  add(rows: readonly NewOutboxRow[]): Promise<OutboxRow[]> {
    return this.mutate((file) => {
      const added = rows.map((r) => {
        const row: OutboxRow = { ...structuredClone(r), id: file.nextId++, status: "pending", attempts: 0, nextAttemptAt: r.createdAt };
        file.rows.push(row);
        return structuredClone(row);
      });
      return { changed: added.length > 0, result: added };
    });
  }

  heads(): Promise<OutboxRow[]> {
    return this.read((file) => headsOf(file.rows).map((r) => structuredClone(r)));
  }

  remove(id: number): Promise<void> {
    return this.mutate((file) => {
      const before = file.rows.length;
      file.rows = file.rows.filter((r) => r.id !== id);
      return { changed: file.rows.length !== before, result: undefined };
    });
  }

  update(id: number, change: Pick<OutboxRow, "status" | "attempts" | "nextAttemptAt"> & { lastError: string }): Promise<void> {
    return this.mutate((file) => {
      const row = file.rows.find((r) => r.id === id);
      if (row) Object.assign(row, change);
      return { changed: row !== undefined, result: undefined };
    });
  }

  pruneDead(before: number): Promise<number> {
    return this.mutate((file) => {
      const kept = file.rows.filter((r) => !(r.status === "dead" && r.createdAt < before));
      const removed = file.rows.length - kept.length;
      file.rows = kept;
      return { changed: removed > 0, result: removed };
    });
  }

  pendingCounts(): Promise<Record<string, number>> {
    return this.read((file) => {
      const counts: Record<string, number> = {};
      for (const r of file.rows) if (r.status === "pending") counts[r.integrationId] = (counts[r.integrationId] ?? 0) + 1;
      return counts;
    });
  }

  list(): Promise<OutboxRow[]> {
    return this.read((file) => [...file.rows].sort((a, b) => a.id - b.id).map((r) => structuredClone(r)));
  }

  revive(id: number, now: number): Promise<boolean> {
    return this.mutate((file) => {
      const i = file.rows.findIndex((r) => r.id === id && r.status === "dead");
      if (i < 0) return { changed: false, result: false };
      file.rows[i] = reviveRow(file.rows[i]!, now);
      return { changed: true, result: true };
    });
  }

  // ------------------------------------------------------------- internals

  /** Operations run one at a time, in call order. */
  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private read<T>(fn: (file: OutboxFile) => T): Promise<T> {
    return this.serial(async () => fn(await this.load()));
  }

  private mutate<T>(fn: (file: OutboxFile) => { changed: boolean; result: T }): Promise<T> {
    return this.serial(async () => {
      const current = await this.load();
      const draft = structuredClone(current);
      const { changed, result } = fn(draft);
      if (changed) {
        await this.save(draft);
        this.state = draft;
      }
      return result;
    });
  }

  private async load(): Promise<OutboxFile> {
    if (this.state) return this.state;
    let raw: string | undefined;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
    }
    let file: OutboxFile = { schemaVersion: 1, nextId: 1, rows: [] };
    if (raw !== undefined) {
      let parsed: OutboxFile | undefined;
      try {
        const result = OutboxFile.safeParse(JSON.parse(raw));
        if (result.success) parsed = result.data;
      } catch {
        // not JSON
      }
      if (parsed) {
        file = parsed;
      } else {
        const aside = `${this.path}.corrupt-${this.clock.now()}`;
        await rename(this.path, aside);
        this.warn(`outbox: ${this.path} is unreadable; moved it to ${aside} and started empty`);
      }
    }
    this.state = file;
    return file;
  }

  private async save(file: OutboxFile): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(`${this.path}.tmp`, JSON.stringify(file), "utf8");
    await rename(`${this.path}.tmp`, this.path);
  }
}
