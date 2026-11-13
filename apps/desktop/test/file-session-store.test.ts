import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { contractSession, describeSessionStoreContract } from "@notetaker/core/testing";
import { FileSessionStore } from "../src/main/file-session-store.js";

const dirs: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "notetaker-sessions-"));
  dirs.push(dir);
  return join(dir, "sessions");
}
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

let current = "";
describeSessionStoreContract("files", {
  makeStore: async (opts) => {
    if (!opts?.reopen) current = await tempRoot();
    return new FileSessionStore(current);
  },
});

describe("FileSessionStore", () => {
  it("keeps sessions across a restart, with schemaVersion on disk", async () => {
    const root = await tempRoot();
    const store = new FileSessionStore(root);
    await store.putSession(contractSession("ses_1", 10));
    await store.appendSegment({ id: "seg_1", sessionId: "ses_1", seq: 0, channel: "mic", text: "Hi.", startMs: 0, endMs: 500 });
    const onDisk = JSON.parse(await readFile(join(root, "ses_1", "session.json"), "utf8")) as { schemaVersion: number };
    expect(onDisk.schemaVersion).toBe(1);

    const reopened = new FileSessionStore(root);
    expect((await reopened.get("ses_1"))?.segments.map((s) => s.text)).toEqual(["Hi."]);
  });

  it("skips a torn transcript line and corrupt session files, with warnings", async () => {
    const root = await tempRoot();
    const warnings: string[] = [];
    const store = new FileSessionStore(root, (m) => warnings.push(m));
    await store.putSession(contractSession("ses_ok", 10));
    await store.appendSegment({ id: "seg_1", sessionId: "ses_ok", seq: 0, channel: "mic", text: "Kept.", startMs: 0, endMs: 1 });
    await appendFile(join(root, "ses_ok", "segments.jsonl"), '{"id":"seg_2","sessi');
    await mkdir(join(root, "ses_bad"));
    await writeFile(join(root, "ses_bad", "session.json"), "{oops");
    await mkdir(join(root, "ses_future"));
    await writeFile(join(root, "ses_future", "session.json"), JSON.stringify({ schemaVersion: 9 }));
    await mkdir(join(root, "ses_empty")); // a crash before the first write

    expect((await store.list(10)).map((s) => s.id)).toEqual(["ses_ok"]);
    expect((await store.get("ses_ok"))?.segments.map((s) => s.text)).toEqual(["Kept."]);
    expect(warnings).toHaveLength(3);
  });

  it("never touches paths outside its folder", async () => {
    const root = await tempRoot();
    const store = new FileSessionStore(root);
    expect(await store.get("../../etc")).toBeUndefined();
    expect(await store.get("a/b")).toBeUndefined();
    await expect(store.putSession(contractSession("../evil", 1))).rejects.toThrow(/unsafe session id/);
  });

  it("lists nothing before the folder exists, and refuses writes for unknown sessions", async () => {
    const store = new FileSessionStore(await tempRoot());
    expect(await store.list(5)).toEqual([]);
    await expect(store.putSummary({ sessionId: "ses_x", overview: "", sections: [], createdAt: 0 })).rejects.toThrow(/never stored/);
  });
});
