import { describe, expect, it } from "vitest";
import { builtInProfiles, InMemorySessionStore, ManualClock, ProfileRegistry } from "@notetaker/core";
import { contractSession } from "@notetaker/core/testing";
import { SessionExportFile } from "@notetaker/protocol";
import { SessionExporter } from "../src/main/session-export.js";

/** choose: where the save dialog points; null = the user cancels. */
async function setup({ choose = "/out/file", failWrite = false }: { choose?: string | null; failWrite?: boolean } = {}) {
  const store = new InMemorySessionStore();
  await store.putSession(contractSession("ses_1", Date.UTC(2026, 10, 14), { title: "Sync", status: "done" }));
  const written: { path: string; contents: string }[] = [];
  const asked: string[] = [];
  const exporter = new SessionExporter({
    store,
    profiles: new ProfileRegistry(builtInProfiles),
    clock: new ManualClock(42),
    chooseFile: async (name) => {
      asked.push(name);
      return choose ?? undefined;
    },
    writeFile: async (path, contents) => {
      if (failWrite) throw new Error("EACCES");
      written.push({ path, contents });
    },
  });
  return { exporter, written, asked };
}

describe("SessionExporter", () => {
  it("saves Markdown built from the stored session where the user chose", async () => {
    const { exporter, written, asked } = await setup();
    expect(await exporter.handle({ sessionId: "ses_1", format: "markdown" })).toEqual({ ok: true, saved: true });
    expect(asked).toEqual(["sync-2026-11-14.md"]);
    expect(written[0]?.path).toBe("/out/file");
    expect(written[0]?.contents).toContain("# Sync\n");
    expect(written[0]?.contents).toContain("- Profile: Meeting");
  });

  it("saves JSON that reads back as a SessionExportFile", async () => {
    const { exporter, written } = await setup();
    await exporter.handle({ sessionId: "ses_1", format: "json" });
    const file = SessionExportFile.parse(JSON.parse(written[0]!.contents));
    expect(file).toMatchObject({ schemaVersion: 1, exportedAt: 42, record: { session: { id: "ses_1" } } });
  });

  it("writes nothing when the user cancels", async () => {
    const { exporter, written } = await setup({ choose: null });
    expect(await exporter.handle({ sessionId: "ses_1", format: "json" })).toEqual({ ok: true, saved: false });
    expect(written).toEqual([]);
  });

  it("refuses bad requests and unknown sessions, and reports a failed write", async () => {
    const { exporter } = await setup();
    expect(await exporter.handle({ sessionId: "ses_1", format: "pdf" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await exporter.handle({ sessionId: "ses_9", format: "json" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    const failing = await setup({ failWrite: true });
    expect(await failing.exporter.handle({ sessionId: "ses_1", format: "json" })).toMatchObject({ ok: false, code: "EXPORT_FAILED" });
  });
});
