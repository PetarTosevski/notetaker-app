import { access, chmod, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryOutboxStore, IntegrationHost, ManualClock, toMarkdown } from "@notetaker/core";
import { contractSession, describeIntegrationContract } from "@notetaker/core/testing";
import { FolderExportFile, type SessionRecord } from "@notetaker/protocol";
import { FOLDER_EXPORT_ID, FolderExportIntegration, type FolderExportDeps } from "../src/main/folder-export.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folder-export-"));
});
afterEach(async () => {
  await chmod(dir, 0o700).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

const files: FolderExportDeps["files"] = {
  exists: (path) => access(path).then(() => true, () => false),
  write: async (path, contents) => {
    await writeFile(`${path}.tmp`, contents, "utf8");
    await rename(`${path}.tmp`, path);
  },
  remove: (path) => rm(path, { force: true }),
};

const seg = (sessionId: string, seq: number, text: string) => ({ id: `${sessionId}_seg_${seq}`, sessionId, seq, channel: "mic" as const, text, startMs: seq * 1000, endMs: seq * 1000 + 500 });
function recordOf(id: string, title: string, overview?: string): SessionRecord {
  return {
    session: { ...contractSession(id, Date.UTC(2027, 0, 2, 10)), title, status: "done" },
    segments: [seg(id, 0, "We start."), seg(id, 1, "We end.")],
    ...(overview !== undefined && { summary: { sessionId: id, overview, sections: [], createdAt: 10 } }),
  };
}

function setup(over: Partial<FolderExportDeps> = {}) {
  const records = new Map<string, SessionRecord>();
  let written: FolderExportFile | undefined;
  const state = { folder: dir as string | undefined };
  const integration = new FolderExportIntegration({
    folder: () => state.folder,
    read: async (id) => records.get(id),
    render: (record) => toMarkdown(record),
    written: { load: async () => written, save: async (f) => void (written = FolderExportFile.parse(f)) },
    files,
    ...over,
  });
  const clock = new ManualClock(1_000);
  const errors: string[] = [];
  const outbox = new InMemoryOutboxStore();
  const host = new IntegrationHost({ integrations: [integration], outbox, clock, emit: (e) => void (e.type === "error" && errors.push(e.code)), retry: { baseMs: 1_000, maxMs: 8_000, maxAttempts: 4 } });
  /** What the app does when a summary is finished. */
  const exportNow = async (record: SessionRecord) => {
    records.set(record.session.id, record);
    clock.advance(1);
    await host.send(FOLDER_EXPORT_ID, record);
    await host.pump();
    await host.flushed();
  };
  const listed = async () => (await readdir(dir)).sort();
  return { integration, host, clock, outbox, errors, records, state, exportNow, listed, written: () => written };
}

describeIntegrationContract("markdown folder", {
  makeIntegration: async () => {
    const made = setup();
    made.records.set("ses_contract", recordOf("ses_contract", "Contract"));
    return { integration: made.integration, effects: async () => (await made.listed()).length };
  },
});

describe("FolderExportIntegration", () => {
  it("is off until a folder is chosen", async () => {
    const { integration, host, state } = setup();
    state.folder = undefined;
    expect(integration.accepts()).toBe(false);
    await expect(host.send(FOLDER_EXPORT_ID, recordOf("ses_1", "Session 12"))).rejects.toMatchObject({ code: "INTEGRATION_UNKNOWN" });
    state.folder = dir;
    expect(integration.accepts()).toBe(true);
  });

  it("writes the session's Markdown when its summary is finished, through the outbox", async () => {
    const { exportNow, listed, outbox, integration, errors } = setup();
    const record = recordOf("ses_1", "Session 12", "They met the baron.");
    expect(await integration.has("ses_1")).toBe(false);
    await exportNow(record);
    expect(await listed()).toEqual(["session-12-2027-01-02.md"]);
    expect(await readFile(join(dir, "session-12-2027-01-02.md"), "utf8")).toBe(toMarkdown(record));
    expect(await integration.has("ses_1")).toBe(true);
    expect(await outbox.pendingCounts()).toEqual({});
    expect(errors).toEqual([]);
  });

  it("rewrites the same file when the session is summarized again", async () => {
    const { exportNow, listed } = setup();
    await exportNow(recordOf("ses_1", "Session 12", "First summary."));
    await exportNow(recordOf("ses_1", "Session 12", "Second summary."));
    expect(await listed()).toEqual(["session-12-2027-01-02.md"]);
    const text = await readFile(join(dir, "session-12-2027-01-02.md"), "utf8");
    expect(text).toContain("Second summary.");
    expect(text).not.toContain("First summary.");
  });

  it("replaces its own file when the session has another title, instead of adding a second", async () => {
    const { exportNow, listed, written } = setup();
    await exportNow(recordOf("ses_1", "Session 12", "S."));
    await exportNow(recordOf("ses_1", "The heist", "S."));
    expect(await listed()).toEqual(["the-heist-2027-01-02.md"]);
    expect(written()).toEqual({ schemaVersion: 1, files: { ses_1: { folder: dir, name: "the-heist-2027-01-02.md" } } });
  });

  it("gives two sessions with the same title and day a file each, and never takes a file that is not its own", async () => {
    const { exportNow, listed } = setup();
    await writeFile(join(dir, "session-12-2027-01-02.md"), "my own notes");
    await exportNow(recordOf("ses_1", "Session 12", "One."));
    await exportNow(recordOf("ses_2", "Session 12", "Two."));
    await exportNow(recordOf("ses_1", "Session 12", "One again."));
    expect(await listed()).toEqual(["session-12-2027-01-02-2.md", "session-12-2027-01-02-3.md", "session-12-2027-01-02.md"]);
    expect(await readFile(join(dir, "session-12-2027-01-02.md"), "utf8")).toBe("my own notes");
    expect(await readFile(join(dir, "session-12-2027-01-02-2.md"), "utf8")).toContain("One again.");
    expect(await readFile(join(dir, "session-12-2027-01-02-3.md"), "utf8")).toContain("Two.");
  });

  it("leaves the file in an earlier folder alone when the folder changes", async () => {
    const { exportNow, listed, state } = setup();
    await exportNow(recordOf("ses_1", "Session 12", "S."));
    const other = await mkdtemp(join(tmpdir(), "folder-export-other-"));
    try {
      state.folder = other;
      await exportNow(recordOf("ses_1", "The heist", "S."));
      expect(await readdir(other)).toEqual(["the-heist-2027-01-02.md"]);
      expect(await listed()).toEqual(["session-12-2027-01-02.md"]);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("reports a folder it can't write to by code, keeps the delivery, and writes it when the folder is back", async () => {
    let broken = true;
    const { exportNow, listed, errors, outbox, host, clock } = setup({
      files: { ...files, write: async (path, contents) => (broken ? Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })) : files.write(path, contents)) },
    });
    await exportNow(recordOf("ses_1", "Session 12", "S."));
    expect(await listed()).toEqual([]);
    expect(errors).toEqual(["INTEGRATION_FAILED"]);
    expect(await outbox.pendingCounts()).toEqual({ [FOLDER_EXPORT_ID]: 1 });
    expect(await host.deliveries()).toMatchObject([{ integrationId: FOLDER_EXPORT_ID, integrationTitle: "Markdown folder", status: "retrying", attempts: 1 }]);

    broken = false;
    clock.advance(2_000);
    await host.pump();
    await host.flushed();
    expect(await listed()).toEqual(["session-12-2027-01-02.md"]);
    expect(await outbox.pendingCounts()).toEqual({});
  });

  it("gives up on a copy queued before it was turned off, and has nothing to do for a deleted session", async () => {
    const { host, state, records, errors, listed, outbox, clock } = setup();
    const record = recordOf("ses_1", "Session 12", "S.");
    records.set("ses_1", record);
    await host.send(FOLDER_EXPORT_ID, record);
    state.folder = undefined;
    await host.pump();
    await host.flushed();
    expect(errors).toEqual(["INTEGRATION_REJECTED"]);
    expect(await listed()).toEqual([]);

    state.folder = dir;
    clock.advance(1);
    await host.send(FOLDER_EXPORT_ID, record);
    records.delete("ses_1");
    await host.pump();
    await host.flushed();
    expect(await listed()).toEqual([]);
    expect((await outbox.list()).filter((r) => r.status !== "dead")).toEqual([]);
  });
});
