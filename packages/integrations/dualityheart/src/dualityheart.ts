import { NotetakerError, type Integration } from "@notetaker/core";
import type { Delivery, PushConnection } from "@notetaker/protocol";
import type { HttpPushClient } from "./http-push.js";

export const DUALITYHEART_ID = "dualityheart";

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
 * decides where the session lands (the campaign's "Overseer" notes tab).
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
  onSummary = (d: Delivery) => this.send(d);
  onSessionEnd = (d: Delivery) => this.send(d);

  private async send(d: Delivery): Promise<void> {
    const conn = await this.deps.connection();
    // Disconnected after the session started: park the row (Settings can retry it after reconnecting).
    if (!conn) throw new NotetakerError("INTEGRATION_REJECTED", "dualityheart is not connected");
    await this.deps.client.push(conn, d);
  }
}
