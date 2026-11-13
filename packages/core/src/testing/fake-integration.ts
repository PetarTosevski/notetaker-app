import type { Delivery, Session } from "@notetaker/protocol";
import { NotetakerError } from "../errors.js";
import type { Integration } from "../integration-host.js";

/**
 * An integration whose "remote side" is an array. It dedupes by
 * idempotency key like a well-behaved receiver, and can be told to fail.
 */
export class FakeIntegration implements Integration {
  /** Every call, including duplicates and failures. */
  readonly calls: Delivery[] = [];
  /** What the remote side kept (one per idempotency key). */
  readonly received: Delivery[] = [];
  private failures = 0;
  private reject = false;

  constructor(
    readonly id = "fake",
    private readonly filter: (s: Session) => boolean = () => true,
  ) {}

  /** The next `times` calls throw a retryable error. */
  failNext(times = 1): void {
    this.failures += times;
  }

  /** Every call from now on is rejected for good. */
  rejectAll(): void {
    this.reject = true;
  }

  accepts(session: Session): boolean {
    return this.filter(session);
  }

  onSessionStart = (d: Delivery) => this.take(d);
  onSegments = (d: Delivery) => this.take(d);
  onNotes = (d: Delivery) => this.take(d);
  onSummary = (d: Delivery) => this.take(d);
  onSessionEnd = (d: Delivery) => this.take(d);

  private async take(d: Delivery): Promise<void> {
    this.calls.push(d);
    if (this.reject) throw new NotetakerError("INTEGRATION_REJECTED", "token revoked");
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("network down");
    }
    if (!this.received.some((r) => r.idempotencyKey === d.idempotencyKey)) this.received.push(d);
  }
}
