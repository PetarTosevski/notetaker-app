import type { Delivery, DeliveryKind, DeliveryView, NotetakerEvent, Session, SessionRecord, TranscriptSegment } from "@notetaker/protocol";
import { errorCode, NotetakerError } from "./errors.js";
import type { NewOutboxRow, OutboxRow, OutboxStore } from "./outbox.js";
import type { Clock } from "./ports.js";
import { sentSnapshot, type SentLog } from "./sent.js";
import { speakerLabels } from "./speakers.js";
import { repairedSegments } from "./transcript-repair.js";

type DeliveryOf<K extends DeliveryKind> = Extract<Delivery, { kind: K }>;

/**
 * Another application the notetaker pushes to (ARCHITECTURE.md, integration
 * model). Every hook is optional (rule A6): implement only what you use.
 * A hook resolves once the other side has the data, and must treat a
 * repeated `idempotencyKey` as already done (rule 11): a retry after a
 * timeout may deliver the same thing twice. Throw
 * `NotetakerError("INTEGRATION_REJECTED")` when retrying can't help.
 * Implementations pass `describeIntegrationContract`.
 */
export interface Integration {
  readonly id: string;
  /** Shown when the user picks who a session is shared with. */
  readonly title?: string;
  /** Private by default: an integration only sees sessions the user shared
   *  with it (Session.shareWith), and of those only the ones it accepts
   *  (e.g. sessions linked to a dualityheart campaign). Decided once, when
   *  the session starts. */
  accepts(session: Session): boolean;
  onSessionStart?(delivery: DeliveryOf<"session.start">): Promise<void>;
  onSegments?(delivery: DeliveryOf<"segments">): Promise<void>;
  onNotes?(delivery: DeliveryOf<"notes">): Promise<void>;
  onSummary?(delivery: DeliveryOf<"summary">): Promise<void>;
  onSessionEnd?(delivery: DeliveryOf<"session.end">): Promise<void>;
}

/** Hook per delivery kind: the single mapping (rule A7). */
export const DELIVERY_HOOKS = {
  "session.start": "onSessionStart",
  segments: "onSegments",
  notes: "onNotes",
  summary: "onSummary",
  "session.end": "onSessionEnd",
} as const satisfies Record<DeliveryKind, keyof Integration>;

export function implementsHook(integration: Integration, kind: DeliveryKind): boolean {
  return DELIVERY_HOOKS[kind] in integration;
}

/** Calls the integration's hook for this delivery; undefined when it has none. */
export function callHook(integration: Integration, d: Delivery): Promise<void> | undefined {
  switch (d.kind) {
    case "session.start":
      return integration.onSessionStart?.(d);
    case "segments":
      return integration.onSegments?.(d);
    case "notes":
      return integration.onNotes?.(d);
    case "summary":
      return integration.onSummary?.(d);
    case "session.end":
      return integration.onSessionEnd?.(d);
  }
}

export interface RetryPolicy {
  baseMs: number;
  maxMs: number;
  /** After this many failed attempts a row is given up ("dead"). */
  maxAttempts: number;
}

/** Lines per delivery when a whole session is sent at once. */
const SEND_BATCH = 100;

export const DEFAULT_RETRY: RetryPolicy = { baseMs: 5_000, maxMs: 15 * 60_000, maxAttempts: 30 };

/** Wait before attempt n+1 after n failures: doubling, capped. */
export function backoffMs(failures: number, policy: RetryPolicy = DEFAULT_RETRY): number {
  return Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, failures - 1));
}

export interface IntegrationHostDeps {
  integrations: readonly Integration[];
  outbox: OutboxStore;
  clock: Clock;
  /** Delivers non-fatal INTEGRATION_FAILED / INTEGRATION_REJECTED errors. */
  emit(event: NotetakerEvent): void;
  retry?: RetryPolicy;
  /** Segments are sent in batches of at most this many... */
  maxBatch?: number;
  /** ...or after this long, whichever comes first. */
  batchMs?: number;
  /** Dead rows are kept this long for inspection, then deleted (rule D4). */
  deadRetentionMs?: number;
  /** Remembers what was sent of a finished session, and when it arrived. */
  sent?: SentLog;
}

interface SessionState {
  session: Session;
  /** Integrations that accepted the session when it started. */
  targets: Integration[];
  buffer: TranscriptSegment[];
  bufferSince: number;
}

/**
 * Fans a session's events out to integrations through the durable outbox
 * (rule 11): every delivery is stored first, then sent in order per
 * integration, retried with backoff, and removed once the integration
 * confirms. A failing integration never affects the session or the other
 * integrations (rule C5). Call `pump()` on a timer and at startup, so rows
 * left from a previous run are delivered.
 */
export class IntegrationHost {
  private readonly sessions = new Map<string, SessionState>();
  private readonly byId: Map<string, Integration>;
  private writes: Promise<void> = Promise.resolve();
  private pumping: Promise<void> | undefined;
  private pumpAgain = false;
  private readonly retry: RetryPolicy;

  constructor(private readonly deps: IntegrationHostDeps) {
    this.byId = new Map(deps.integrations.map((i) => [i.id, i]));
    if (this.byId.size !== deps.integrations.length) throw new Error("integration ids must be unique");
    this.retry = deps.retry ?? DEFAULT_RETRY;
  }

  /** Installed integrations, for the share choice at session start. */
  list(): { id: string; title: string }[] {
    return this.deps.integrations.map((i) => ({ id: i.id, title: i.title ?? i.id }));
  }

  /** Deliveries not through yet, oldest first, for the settings screen. */
  async deliveries(): Promise<DeliveryView[]> {
    const rows = await this.deps.outbox.list();
    return rows.map((r) => ({
      id: r.id,
      integrationId: r.integrationId,
      integrationTitle: this.byId.get(r.integrationId)?.title ?? r.integrationId,
      sessionId: r.delivery.session.id,
      sessionTitle: r.delivery.session.title,
      kind: r.delivery.kind,
      status: r.status === "dead" ? "failed" : r.attempts > 0 ? "retrying" : "waiting",
      attempts: r.attempts,
      nextAttemptAt: r.nextAttemptAt,
      createdAt: r.createdAt,
    }));
  }

  /** Tries a failed delivery again, with the same idempotency key, so the
   *  other side can't end up with it twice (rule 11). */
  async retryDead(id: number): Promise<void> {
    if (!(await this.deps.outbox.revive(id, this.deps.clock.now()))) throw new NotetakerError("DELIVERY_NOT_FOUND");
    void this.pump();
  }

  /**
   * Sends a finished session as it is now: transcript with speaker names,
   * and the summary. For recordings, whose text comes long after the
   * session ended, and only when the user asks. Sending again replaces
   * what the other side has: the lines (`transcriptVersion`, the time of
   * this sending) and the summary.
   */
  async send(integrationId: string, record: SessionRecord): Promise<void> {
    const integration = this.byId.get(integrationId);
    if (!integration || !integration.accepts(record.session)) throw new NotetakerError("INTEGRATION_UNKNOWN");
    const { session, summary } = record;
    const labels = speakerLabels(record.segments, record.speakers);
    // The other side gets the transcript as it reads with the corrections.
    const segments = repairedSegments(record.segments, record.repair).map((s, i) => ({ ...s, ...(labels[i] !== undefined && { speaker: labels[i].slice(0, 100) }) }));
    const createdAt = this.deps.clock.now();
    // Part of every key: a receiver refuses a known key with new contents.
    const key = (what: string) => `${session.id}:${createdAt}:${what}`;
    const deliveries: Delivery[] = [];
    for (let i = 0; i < segments.length; i += SEND_BATCH) {
      const batch = segments.slice(i, i + SEND_BATCH);
      deliveries.push({ kind: "segments", idempotencyKey: key(`segments:${batch[0]!.seq}-${batch.at(-1)!.seq}`), session, segments: batch, transcriptVersion: createdAt });
    }
    if (summary) deliveries.push({ kind: "summary", idempotencyKey: key("summary"), session, summary });
    deliveries.push({ kind: "session.end", idempotencyKey: key("end"), session });
    const rows = deliveries.filter((d) => implementsHook(integration, d.kind)).map((delivery) => ({ integrationId, delivery, createdAt }));
    const last = rows.at(-1);
    await this.deps.outbox.add(rows);
    // After the rows: what is noted as sent is really on its way.
    if (last) {
      try {
        await this.deps.sent?.queued(session.id, sentSnapshot(record, integrationId, createdAt, last.delivery.idempotencyKey));
      } catch (e) {
        this.report(session.id, "INTEGRATION_FAILED", e);
      }
    }
    void this.pump();
  }

  /** Feed every session event (and notes/summary events). */
  handle(event: NotetakerEvent): void {
    switch (event.type) {
      case "session.started": {
        const shared = event.session.shareWith ?? [];
        const targets = this.deps.integrations.filter((i) => shared.includes(i.id) && i.accepts(event.session));
        if (targets.length === 0) return;
        this.sessions.set(event.sessionId, { session: event.session, targets, buffer: [], bufferSince: 0 });
        this.enqueue(event.sessionId, "session.start", { kind: "session.start", idempotencyKey: `${event.sessionId}:start`, session: event.session });
        break;
      }
      case "segment.final": {
        const state = this.sessions.get(event.sessionId);
        if (!state) return;
        if (state.buffer.length === 0) state.bufferSince = this.deps.clock.now();
        state.buffer.push(event.segment);
        if (state.buffer.length >= (this.deps.maxBatch ?? 20)) this.flushSegments(state);
        break;
      }
      case "notes.updated": {
        const state = this.sessions.get(event.sessionId);
        if (!state) return;
        this.flushSegments(state);
        this.enqueue(event.sessionId, "notes", {
          kind: "notes",
          idempotencyKey: `${event.sessionId}:notes:${event.notes.version}`,
          session: state.session,
          notes: event.notes,
        });
        break;
      }
      case "summary.ready": {
        const state = this.sessions.get(event.sessionId);
        if (!state) return;
        this.flushSegments(state);
        this.enqueue(event.sessionId, "summary", {
          kind: "summary",
          idempotencyKey: `${event.sessionId}:summary`,
          session: state.session,
          summary: event.summary,
        });
        break;
      }
      case "session.ended": {
        const state = this.sessions.get(event.sessionId);
        if (!state) return;
        state.session = event.session;
        this.flushSegments(state);
        this.enqueue(event.sessionId, "session.end", { kind: "session.end", idempotencyKey: `${event.sessionId}:end`, session: event.session });
        // Kept: the summary usually arrives after the end.
        break;
      }
      default:
        break;
    }
  }

  /** Sends buffered segments that have waited long enough, then delivers
   *  every due row. Safe to call often; never rejects. */
  async pump(): Promise<void> {
    const now = this.deps.clock.now();
    for (const state of this.sessions.values()) {
      if (state.buffer.length > 0 && now - state.bufferSince >= (this.deps.batchMs ?? 5_000)) this.flushSegments(state);
    }
    if (this.pumping) {
      this.pumpAgain = true;
      return this.pumping;
    }
    this.pumping = this.drain().finally(() => {
      this.pumping = undefined;
    });
    return this.pumping;
  }

  /** Resolves when queued writes and a running pump have finished. */
  async flushed(): Promise<void> {
    await this.writes;
    await this.pumping;
  }

  // ------------------------------------------------------------- internals

  private flushSegments(state: SessionState): void {
    if (state.buffer.length === 0) return;
    const segments = state.buffer;
    state.buffer = [];
    const first = segments[0]?.seq ?? 0;
    const last = segments.at(-1)?.seq ?? first;
    this.enqueue(state.session.id, "segments", {
      kind: "segments",
      idempotencyKey: `${state.session.id}:segments:${first}-${last}`,
      session: state.session,
      segments,
    });
  }

  private enqueue(sessionId: string, kind: DeliveryKind, delivery: Delivery): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const createdAt = this.deps.clock.now();
    const rows: NewOutboxRow[] = state.targets
      .filter((i) => implementsHook(i, kind))
      .map((i) => ({ integrationId: i.id, delivery, createdAt }));
    if (rows.length === 0) return;
    this.writes = this.writes.then(async () => {
      try {
        await this.deps.outbox.add(rows);
      } catch (e) {
        this.report(sessionId, "INTEGRATION_FAILED", e);
      }
    });
  }

  private async drain(): Promise<void> {
    do {
      this.pumpAgain = false;
      await this.writes;
      try {
        await this.deps.outbox.pruneDead(this.deps.clock.now() - (this.deps.deadRetentionMs ?? 30 * 24 * 3600_000));
        // Each integration works through its own queue; they don't wait on each other.
        const heads = await this.deps.outbox.heads();
        await Promise.all(heads.map((head) => this.deliverFrom(head)));
      } catch (e) {
        // The outbox itself failed (disk): the rows are still there; next pump retries.
        this.report(undefined, "INTEGRATION_FAILED", e);
      }
    } while (this.pumpAgain);
  }

  /** Delivers this integration's rows in order until one fails or none is due. */
  private async deliverFrom(head: OutboxRow): Promise<void> {
    let row: OutboxRow | undefined = head;
    while (row && row.nextAttemptAt <= this.deps.clock.now()) {
      if (!(await this.attempt(row))) return;
      row = (await this.deps.outbox.heads()).find((h) => h.integrationId === head.integrationId);
    }
  }

  /** true = delivered (or given up), so the next row may go. */
  private async attempt(row: OutboxRow): Promise<boolean> {
    const integration = this.byId.get(row.integrationId);
    const sessionId = row.delivery.session.id;
    if (!integration || !implementsHook(integration, row.delivery.kind)) {
      await this.deps.outbox.update(row.id, { status: "dead", attempts: row.attempts, nextAttemptAt: row.nextAttemptAt, lastError: "integration not installed" });
      return true;
    }
    try {
      await callHook(integration, row.delivery);
    } catch (e) {
      const attempts = row.attempts + 1;
      const rejected = errorCode(e) === "INTEGRATION_REJECTED";
      const dead = rejected || attempts >= this.retry.maxAttempts;
      await this.deps.outbox.update(row.id, {
        status: dead ? "dead" : "pending",
        attempts,
        nextAttemptAt: this.deps.clock.now() + backoffMs(attempts, this.retry),
        lastError: e instanceof Error ? e.message : String(e),
      });
      // Report the first failure and the final one, not every retry.
      if (rejected) this.report(sessionId, "INTEGRATION_REJECTED", e);
      else if (attempts === 1 || dead) this.report(sessionId, "INTEGRATION_FAILED", e);
      return dead;
    }
    // Before the row goes: if this fails the row is sent again, which the
    // other side takes as already done, and the note is made then.
    await this.deps.sent?.delivered(sessionId, row.integrationId, row.delivery.idempotencyKey, this.deps.clock.now());
    await this.deps.outbox.remove(row.id);
    return true;
  }

  private report(sessionId: string | undefined, code: "INTEGRATION_FAILED" | "INTEGRATION_REJECTED", e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    this.deps.emit({ type: "error", sessionId: sessionId ?? "outbox", at: this.deps.clock.now(), code, message, fatal: false });
  }
}
