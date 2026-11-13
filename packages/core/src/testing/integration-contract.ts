/**
 * The behaviour every Integration must have (rule 4). Each integration runs
 * this against its own implementation with the remote side stubbed, and
 * reports how many distinct effects the remote side saw, so the suite can
 * check that a repeated delivery is not applied twice (rule 11).
 */
import { describe, expect, it } from "vitest";
import { Delivery, type Session } from "@notetaker/protocol";
import { callHook, implementsHook, type Integration } from "../integration-host.js";
import { contractSession } from "./session-store-contract.js";

export interface IntegrationContractFixture {
  makeIntegration(): Promise<{ integration: Integration; effects: () => Promise<number> }>;
  /** A session the integration accepts. */
  session?: Session;
}

function sampleDeliveries(session: Session): Delivery[] {
  const segment = { id: "seg_1", sessionId: session.id, seq: 0, channel: "mic" as const, text: "We start.", startMs: 0, endMs: 900 };
  const sections = [{ key: "topics", title: "Topics", items: [{ text: "Kickoff", sourceSegmentIds: ["seg_1"] }] }];
  return [
    { kind: "session.start", idempotencyKey: `${session.id}:start`, session },
    { kind: "segments", idempotencyKey: `${session.id}:segments:0-0`, session, segments: [segment] },
    { kind: "notes", idempotencyKey: `${session.id}:notes:1`, session, notes: { sessionId: session.id, version: 1, coversThroughSeq: 0, sections, createdAt: 1 } },
    { kind: "summary", idempotencyKey: `${session.id}:summary`, session, summary: { sessionId: session.id, overview: "Short.", sections, createdAt: 2 } },
    { kind: "session.end", idempotencyKey: `${session.id}:end`, session: { ...session, status: "done", endedAt: 3 } },
  ].map((d) => Delivery.parse(d));
}

async function deliver(integration: Integration, d: Delivery): Promise<boolean> {
  if (!implementsHook(integration, d.kind)) return false;
  await callHook(integration, d);
  return true;
}

export function describeIntegrationContract(name: string, fixture: IntegrationContractFixture): void {
  const session = fixture.session ?? contractSession("ses_contract", 1);

  describe(`Integration contract: ${name}`, () => {
    it("has a non-empty id and accepts the fixture session", async () => {
      const { integration } = await fixture.makeIntegration();
      expect(integration.id).toMatch(/\S/);
      expect(integration.accepts(session)).toBe(true);
    });

    it("implements at least one hook and accepts every valid delivery it implements", async () => {
      const { integration } = await fixture.makeIntegration();
      let implemented = 0;
      for (const d of sampleDeliveries(session)) if (await deliver(integration, d)) implemented++;
      expect(implemented).toBeGreaterThan(0);
    });

    it("applies a repeated delivery (same idempotency key) only once", async () => {
      const { integration, effects } = await fixture.makeIntegration();
      for (const d of sampleDeliveries(session)) await deliver(integration, d);
      const once = await effects();
      for (const d of sampleDeliveries(session)) await deliver(integration, d);
      expect(await effects()).toBe(once);
    });
  });
}
