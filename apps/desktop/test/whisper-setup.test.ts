import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { WhisperStatus } from "@notetaker/protocol";
import { WhisperSetup } from "../src/main/whisper-setup.js";
import { WHISPER_MODELS, WHISPER_WINDOWS_BUILD } from "../src/main/whisper-provision.js";

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function setup(opts: { serve?: boolean; blockModel?: boolean } = {}) {
  const dir = join(await mkdtemp(join(tmpdir(), "notetaker-setup-")), "whisper");
  dirs.push(dir);
  const zip = Buffer.from("zip");
  const model = Buffer.alloc(1000, 7);
  const pins = {
    build: { ...WHISPER_WINDOWS_BUILD, sizeBytes: zip.length, sha256: sha(zip) },
    models: { base: { ...WHISPER_MODELS.base.pin, sizeBytes: model.length, sha256: sha(model) } },
  };
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const key = url instanceof Request ? url.url : url.toString();
    if (opts.serve === false) return new Response("down", { status: 503 });
    if (key === WHISPER_WINDOWS_BUILD.url) return new Response(new Uint8Array(zip));
    if (opts.blockModel) {
      // Never finishes until aborted.
      return new Promise<Response>((_, reject) => {
        if (init?.signal?.aborted) reject(new Error("aborted"));
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return new Response(new Uint8Array(model));
  };
  const published: WhisperStatus[] = [];
  const whisper = new WhisperSetup(
    {
      dir,
      platform: "win32",
      env: {},
      exists: existsSync,
      fetch,
      pins,
      extractZip: async (_zip, into) => {
        await mkdir(join(into, "Release"), { recursive: true });
        await writeFile(join(into, "Release", "whisper-server.exe"), "exe");
      },
    },
    (s) => published.push(s),
  );
  return { whisper, published, dir };
}

describe("WhisperSetup", () => {
  it("reports what's missing, installs with progress, then reports ready", async () => {
    const { whisper, published } = await setup();
    const before = await whisper.handle({ type: "whisper.status" });
    expect(before).toMatchObject({ ok: true, status: { ready: false, serverInstalled: false, canDownloadServer: true, models: [] } });

    await whisper.install("base");
    expect(published[0]?.installing).toBeDefined();
    expect(published.some((s) => s.installing?.phase === "binary")).toBe(true);
    expect(published.at(-1)).toMatchObject({ ready: true, serverInstalled: true, models: ["ggml-base.bin"] });
    expect(published.at(-1)?.installing).toBeUndefined();
    expect(whisper.status().options.find((o) => o.id === "base")?.installed).toBe(true);
  });

  it("allows one install at a time, and cancelling keeps no error", async () => {
    const { whisper, published } = await setup({ blockModel: true });
    expect(await whisper.handle({ type: "whisper.install", model: "base" })).toMatchObject({ ok: true });
    await new Promise((r) => setImmediate(r));
    expect(await whisper.handle({ type: "whisper.install", model: "small" })).toMatchObject({ ok: false, code: "WHISPER_INSTALL_BUSY" });
    await whisper.handle({ type: "whisper.cancel" });
    await vitestUntil(() => published.at(-1)?.installing === undefined && published.length > 1);
    expect(published.at(-1)?.lastError).toBeUndefined();
  });

  it("remembers why the last install failed", async () => {
    const { whisper } = await setup({ serve: false });
    await whisper.install("base");
    expect(whisper.status().lastError).toBe("WHISPER_DOWNLOAD_FAILED");
    expect(await whisper.handle({ type: "whisper.install", model: "huge" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });
});

async function vitestUntil(check: () => boolean): Promise<void> {
  const { vi, expect: e } = await import("vitest");
  await vi.waitFor(() => e(check()).toBe(true), { timeout: 2_000, interval: 5 });
}
