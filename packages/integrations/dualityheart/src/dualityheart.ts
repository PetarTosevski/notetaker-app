import { formatOffset, NotetakerError, type Integration } from "@notetaker/core";
import type { Delivery, PushConnection, Summary } from "@notetaker/protocol";
import type { HttpPushClient } from "./http-push.js";

export const DUALITYHEART_ID = "dualityheart";

/** The Scribe (dualityheart's notes tab, "Overseer" in its code) keeps this much of an overview and cuts the rest. */
const OVERVIEW_MAX = 4_000;

/** The Scribe shows an overview and lists: a recording's keynote opens the
 *  overview, and its chapters come first among the lists. */
export function overseerSummary(summary: Summary): Summary {
  const full = [summary.keynote, summary.overview].filter((t) => t !== undefined && t !== "").join("\n\n");
  const cut = full.slice(0, OVERVIEW_MAX - 1);
  const overview = full.length <= OVERVIEW_MAX ? full : `${cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, OVERVIEW_MAX / 2))}…`;
  const chapters = (summary.chapters ?? []).map((c) => ({ text: `${formatOffset(c.startMs)} ${c.title}: ${c.brief}`, sourceSegmentIds: [] }));
  return { ...summary, overview, sections: [...(chapters.length > 0 ? [{ key: "chapters", title: "Chapters", items: chapters }] : []), ...summary.sections.filter((s) => s.items.length > 0)] };
}

export interface DualityheartDeps {
  client: HttpPushClient;
  /** The stored connection, decrypted when needed (main process only, rule 9). */
  connection(): Promise<PushConnection | undefined>;
  /** Whether a connection is stored. Synchronous because `accepts` is. */
  isConnected(): boolean;
}

/**
 * Pushes every delivery of a shared session to dualityheart's Convex HTTP
 * actions (HTTP push v1). The token is campaign-scoped, so the receiving side
 * decides where the session lands (the campaign's "The Scribe" notes tab).
 * Idempotency is the receiver's job (it keys on `Idempotency-Key`); the
 * outbox retries until it acknowledges.
 */
export class DualityheartIntegration implements Integration {
  readonly id = DUALITYHEART_ID;
  readonly title = "dualityheart";

  constructor(private readonly deps: DualityheartDeps) {}

  /** Only while connected: a session shared without a connection stays local. */
  accepts(): boolean {
    return this.deps.isConnected();
  }

  onSessionStart = (d: Delivery) => this.send(d);
  onSegments = (d: Delivery) => this.send(d);
  onNotes = (d: Delivery) => this.send(d);
  onSummary = (d: Delivery) => this.send(d.kind === "summary" ? { ...d, summary: overseerSummary(d.summary) } : d);
  onSessionEnd = (d: Delivery) => this.send(d);

  private async send(d: Delivery): Promise<void> {
    const conn = await this.deps.connection();
    // Disconnected after the session started: park the row (Settings can retry it after reconnecting).
    if (!conn) throw new NotetakerError("INTEGRATION_REJECTED", "dualityheart is not connected");
    await this.deps.client.push(conn, d);
  }
}
