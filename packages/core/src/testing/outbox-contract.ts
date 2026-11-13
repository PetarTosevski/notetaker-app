/** The behaviour every OutboxStore must have (rule A4). */
import { describe, expect, it } from "vitest";
import type { Delivery } from "@notetaker/protocol";
import type { NewOutboxRow, OutboxStore } from "../outbox.js";
import { contractSession } from "./session-store-contract.js";

export interface OutboxStoreContractFixture {
  /** A fresh store, or (reopen: true) the same storage opened again. */
  makeStore(opts?: { reopen: boolean }): OutboxStore | Promise<OutboxStore>;
}

const session = contractSession("ses_o", 1);
const row = (integrationId: string, n: number, createdAt = 10): NewOutboxRow => ({
  integrationId,
  createdAt,
  delivery: { kind: "session.start", idempotencyKey: `k${n}`, session } satisfies Delivery,
});

export function describeOutboxStoreContract(name: string, fixture: OutboxStoreContractFixture): void {
  describe(`OutboxStore contract: ${name}`, () => {
    it("hands out the oldest pending row per integration, in order", async () => {
      const store = await fixture.makeStore();
      const added = await store.add([row("a", 1), row("b", 2), row("a", 3)]);
      expect(added.map((r) => [r.status, r.attempts, r.nextAttemptAt])).toEqual([["pending", 0, 10], ["pending", 0, 10], ["pending", 0, 10]]);
      expect(added[0]!.id).toBeLessThan(added[2]!.id);
      expect((await store.heads()).map((r) => r.delivery.idempotencyKey)).toEqual(["k1", "k2"]);

      await store.remove(added[0]!.id);
      expect((await store.heads()).map((r) => r.delivery.idempotencyKey)).toEqual(["k2", "k3"]);
      expect(await store.pendingCounts()).toEqual({ a: 1, b: 1 });
    });

    it("records failed attempts; dead rows leave the queue and are pruned by age", async () => {
      const store = await fixture.makeStore();
      const [first, second] = await store.add([row("a", 1, 10), row("a", 2, 50)]);
      await store.update(first!.id, { status: "pending", attempts: 1, nextAttemptAt: 99, lastError: "timeout" });
      expect((await store.heads())[0]).toMatchObject({ id: first!.id, attempts: 1, nextAttemptAt: 99, lastError: "timeout" });

      await store.update(first!.id, { status: "dead", attempts: 2, nextAttemptAt: 199, lastError: "gone" });
      expect((await store.heads()).map((r) => r.id)).toEqual([second!.id]);
      expect(await store.pruneDead(5)).toBe(0); // too young
      expect(await store.pruneDead(20)).toBe(1);
      expect(await store.pendingCounts()).toEqual({ a: 1 });
    });

    it("keeps ids increasing after rows are removed", async () => {
      const store = await fixture.makeStore();
      const [a] = await store.add([row("a", 1)]);
      await store.remove(a!.id);
      const [b] = await store.add([row("a", 2)]);
      expect(b!.id).toBeGreaterThan(a!.id);
    });
  });
}
