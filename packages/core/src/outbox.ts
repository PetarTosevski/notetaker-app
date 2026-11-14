import type { Delivery } from "@notetaker/protocol";

/** One queued delivery to one integration. */
export interface OutboxRow {
  /** Unique per row; also orders rows (assigned increasing). */
  id: number;
  integrationId: string;
  delivery: Delivery;
  /** "pending" rows are delivered; "dead" ones gave up and wait for cleanup. */
  status: "pending" | "dead";
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  lastError?: string | undefined;
}

export type NewOutboxRow = Pick<OutboxRow, "integrationId" | "delivery" | "createdAt">;

/**
 * Durable queue behind integration delivery (rule 11). Implementations keep
 * rows across restarts (the desktop app's file store) or in memory (tests)
 * and pass `describeOutboxStoreContract`.
 */
export interface OutboxStore {
  /** Adds rows in order; ids increase. Returns the stored rows. */
  add(rows: readonly NewOutboxRow[]): Promise<OutboxRow[]>;
  /** The oldest pending row per integration (delivery is in order, so a
   *  failing row holds back the rows behind it). */
  heads(): Promise<OutboxRow[]>;
  /** Delivered: the row is removed. */
  remove(id: number): Promise<void>;
  /** Not delivered yet: record the attempt and when to try again, or give up. */
  update(id: number, change: Pick<OutboxRow, "status" | "attempts" | "nextAttemptAt"> & { lastError: string }): Promise<void>;
  /** Removes dead rows created before `before` (retention, rule D4). Returns how many. */
  pruneDead(before: number): Promise<number>;
  /** Pending rows per integration, for status display. */
  pendingCounts(): Promise<Record<string, number>>;
  /** Every row, oldest first, for status display. */
  list(): Promise<OutboxRow[]>;
  /** A dead row is tried again: pending, no attempts, due at `now`. The
   *  delivery and its idempotency key don't change. False when the row
   *  isn't there or isn't dead. */
  revive(id: number, now: number): Promise<boolean>;
}

/** Shared by the stores: the oldest pending row of each integration. */
export function headsOf(rows: Iterable<OutboxRow>): OutboxRow[] {
  const heads = new Map<string, OutboxRow>();
  for (const row of rows) {
    if (row.status !== "pending") continue;
    const current = heads.get(row.integrationId);
    if (!current || row.id < current.id) heads.set(row.integrationId, row);
  }
  return [...heads.values()].sort((a, b) => a.id - b.id);
}

export class InMemoryOutboxStore implements OutboxStore {
  private readonly rows = new Map<number, OutboxRow>();
  private nextId = 1;

  async add(rows: readonly NewOutboxRow[]): Promise<OutboxRow[]> {
    return rows.map((r) => {
      const row: OutboxRow = { ...structuredClone(r), id: this.nextId++, status: "pending", attempts: 0, nextAttemptAt: r.createdAt };
      this.rows.set(row.id, row);
      return structuredClone(row);
    });
  }

  async heads(): Promise<OutboxRow[]> {
    return headsOf(this.rows.values()).map((r) => structuredClone(r));
  }

  async remove(id: number): Promise<void> {
    this.rows.delete(id);
  }

  async update(id: number, change: Pick<OutboxRow, "status" | "attempts" | "nextAttemptAt"> & { lastError: string }): Promise<void> {
    const row = this.rows.get(id);
    if (row) this.rows.set(id, { ...row, ...change });
  }

  async pruneDead(before: number): Promise<number> {
    let removed = 0;
    for (const [id, row] of this.rows) {
      if (row.status === "dead" && row.createdAt < before) {
        this.rows.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async pendingCounts(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const row of this.rows.values()) {
      if (row.status === "pending") counts[row.integrationId] = (counts[row.integrationId] ?? 0) + 1;
    }
    return counts;
  }

  async list(): Promise<OutboxRow[]> {
    return [...this.rows.values()].sort((a, b) => a.id - b.id).map((r) => structuredClone(r));
  }

  async revive(id: number, now: number): Promise<boolean> {
    const row = this.rows.get(id);
    if (row?.status !== "dead") return false;
    this.rows.set(id, reviveRow(row, now));
    return true;
  }
}

/** Shared by the stores: a dead row made due again. */
export function reviveRow(row: OutboxRow, now: number): OutboxRow {
  return { ...row, status: "pending", attempts: 0, nextAttemptAt: now, lastError: undefined };
}
