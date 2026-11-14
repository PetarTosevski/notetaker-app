/** The behaviour every OutboxStore must have (rule A4). */
import { describe, expect, it } from "vitest";
import type { Delivery } from "@notetaker/protocol";
import type { NewOutboxRow, OutboxStore } from "../outbox.js";
import { contractSession } from "./session-store-contract.js";

export interface OutboxStoreContractFixture {
  /** A fresh store, or (reopen: true) the same storage opened again. */
  makeStore(opts?: { reopen: boolean }): OutboxStore | Promise<OutboxStore>;
  /** The store keeps rows across a reopen (files, databases). */
  durable?: boolean;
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

    it("lists every row and revives a dead one with the same delivery", async () => {
      const store = await fixture.makeStore();
      const [first, second] = await store.add([row("a", 1), row("a", 2)]);
      await store.update(first!.id, { status: "dead", attempts: 30, nextAttemptAt: 500, lastError: "gone" });
      expect((await store.list()).map((r) => [r.id, r.status])).toEqual([[first!.id, "dead"], [second!.id, "pending"]]);

      expect(await store.revive(second!.id, 70)).toBe(false); // not dead
      expect(await store.revive(999, 70)).toBe(false);
      expect(await store.revive(first!.id, 70)).toBe(true);
      // Back at the front of its queue, due now, with the same idempotency key.
      expect((await store.heads())[0]).toMatchObject({ id: first!.id, status: "pending", attempts: 0, nextAttemptAt: 70, delivery: { idempotencyKey: "k1" } });
      expect((await store.list())[0]?.lastError).toBeUndefined();
    });

    it.runIf(fixture.durable === true)("keeps a revived row across a reopen", async () => {
      const store = await fixture.makeStore();
      const [a] = await store.add([row("a", 1)]);
      await store.update(a!.id, { status: "dead", attempts: 3, nextAttemptAt: 9, lastError: "x" });
      await store.revive(a!.id, 40);
      const again = await fixture.makeStore({ reopen: true });
      expect((await again.heads()).map((r) => r.id)).toContain(a!.id);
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
