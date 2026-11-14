import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { contractSession, describeOutboxStoreContract } from "@notetaker/core/testing";
import { FileOutboxStore } from "../src/main/file-outbox-store.js";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "notetaker-outbox-"));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

let current = "";
describeOutboxStoreContract("file", {
  makeStore: async (opts) => {
    if (!opts?.reopen) current = join(await tempDir(), "outbox.json");
    return new FileOutboxStore(current);
  },
  durable: true,
});

const session = contractSession("ses_1", 1);
const newRow = (key: string) => ({ integrationId: "dh", createdAt: 5, delivery: { kind: "session.start" as const, idempotencyKey: key, session } });

describe("FileOutboxStore", () => {
  it("keeps rows and ids across a restart, with schemaVersion on disk", async () => {
    const path = join(await tempDir(), "data", "outbox.json");
    const store = new FileOutboxStore(path);
    const [a] = await store.add([newRow("k1"), newRow("k2")]);
    await store.remove(a!.id);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ schemaVersion: 1, nextId: 3 });

    const reopened = new FileOutboxStore(path);
    expect((await reopened.heads()).map((r) => r.delivery.idempotencyKey)).toEqual(["k2"]);
    const [c] = await reopened.add([newRow("k3")]);
    expect(c!.id).toBe(3);
  });

  it("moves a corrupt file aside and starts empty", async () => {
    const dir = await tempDir();
    const path = join(dir, "outbox.json");
    await writeFile(path, JSON.stringify({ schemaVersion: 1, nextId: 1, rows: [{ id: "x" }] }));
    const warnings: string[] = [];
    const store = new FileOutboxStore(path, (m) => warnings.push(m));
    expect(await store.heads()).toEqual([]);
    expect(warnings[0]).toMatch(/moved it to/);
    expect((await readdir(dir)).some((f) => f.startsWith("outbox.json.corrupt-"))).toBe(true);
  });

  it("runs concurrent operations in order", async () => {
    const store = new FileOutboxStore(join(await tempDir(), "outbox.json"));
    const results = await Promise.all([store.add([newRow("a")]), store.add([newRow("b")]), store.pendingCounts()]);
    expect(results[2]).toEqual({ dh: 2 });
  });
});
