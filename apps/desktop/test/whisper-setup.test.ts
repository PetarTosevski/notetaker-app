import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { PreferencesFile, WhisperStatus } from "@notetaker/protocol";
import { Preferences } from "../src/main/preferences.js";
import { WhisperSetup } from "../src/main/whisper-setup.js";
import { WHISPER_MODELS, WHISPER_WINDOWS_BUILD } from "../src/main/whisper-provision.js";

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** preferences.json in memory. */
function memoryPreferences(initial?: PreferencesFile) {
  const disk = {
    file: initial,
    load: async () => disk.file,
    save: async (f: PreferencesFile) => {
      disk.file = f;
    },
  };
  return new (class extends Preferences {
    /** What is on "disk". */
    get saved() {
      return disk.file;
    }
  })(disk);
}

async function setup(opts: { serve?: boolean; blockModel?: boolean; preferences?: ReturnType<typeof memoryPreferences>; env?: Record<string, string> } = {}) {
  const dir = join(await mkdtemp(join(tmpdir(), "notetaker-setup-")), "whisper");
  dirs.push(dir);
  const preferences = opts.preferences ?? memoryPreferences();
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
      env: opts.env ?? {},
      exists: existsSync,
      preferences,
      fetch,
      pins,
      extractZip: async (_zip, into) => {
        await mkdir(join(into, "Release"), { recursive: true });
        await writeFile(join(into, "Release", "whisper-server.exe"), "exe");
      },
    },
    (s) => published.push(s),
  );
  return { whisper, published, dir, preferences };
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

describe("WhisperSetup model choice", () => {
  const installed = async (dir: string, ...files: string[]) => {
    await mkdir(dir, { recursive: true });
    for (const f of ["whisper-server.exe", ...files]) await writeFile(join(dir, f), "x");
  };

  it("uses the best installed model until one is selected", async () => {
    const { whisper, dir } = await setup();
    await installed(dir, "ggml-base.bin", "ggml-small.bin");
    const r = await whisper.handle({ type: "whisper.status" });
    expect(r.ok && r.status.options.filter((o) => o.selected).map((o) => o.id)).toEqual(["small"]);
    expect(await whisper.locate()).toMatchObject({ found: true, model: join(dir, "ggml-small.bin") });
  });

  it("switches to an installed model and remembers it", async () => {
    const preferences = memoryPreferences();
    const { whisper, dir } = await setup({ preferences });
    await installed(dir, "ggml-base.bin", "ggml-small.bin");
    const r = await whisper.handle({ type: "whisper.select", model: "base" });
    expect(r.ok && r.status.options.find((o) => o.selected)?.id).toBe("base");
    expect(preferences.saved).toEqual({ schemaVersion: 1, whisperModel: "base" });

    // A new start of the app reads the choice back.
    const again = await setup({ preferences });
    await installed(again.dir, "ggml-base.bin", "ggml-small.bin");
    expect(await again.whisper.locate()).toMatchObject({ model: join(again.dir, "ggml-base.bin") });
  });

  it("refuses a model that isn't downloaded", async () => {
    const preferences = memoryPreferences();
    const { whisper, dir } = await setup({ preferences });
    await installed(dir, "ggml-base.bin");
    expect(await whisper.handle({ type: "whisper.select", model: "small" })).toMatchObject({ ok: false, code: "WHISPER_MODEL_MISSING" });
    expect(preferences.saved).toBeUndefined();
  });

  it("falls back to the best installed model when the selected one was deleted", async () => {
    const { whisper, dir } = await setup({ preferences: memoryPreferences({ schemaVersion: 1, whisperModel: "large-v3-turbo-q5_0" }) });
    await installed(dir, "ggml-base.bin");
    expect(await whisper.locate()).toMatchObject({ found: true, model: join(dir, "ggml-base.bin") });
  });

  it("selects a model once its download finishes", async () => {
    const preferences = memoryPreferences({ schemaVersion: 1, whisperModel: "small" });
    const { whisper, dir } = await setup({ preferences });
    await installed(dir, "ggml-small.bin");
    await whisper.install("base");
    expect(preferences.saved?.whisperModel).toBe("base");
    expect(whisper.status().options.find((o) => o.selected)?.id).toBe("base");
  });

  it("shows no selection while NOTETAKER_WHISPER_MODEL overrides it", async () => {
    const { whisper, dir } = await setup({ env: { NOTETAKER_WHISPER_MODEL: "/m/custom.bin" } });
    await installed(dir, "ggml-base.bin");
    const r = await whisper.handle({ type: "whisper.status" });
    expect(r.ok && r.status.overridden).toBe(true);
    expect(r.ok && r.status.options.some((o) => o.selected)).toBe(false);
  });
});

async function vitestUntil(check: () => boolean): Promise<void> {
  const { vi, expect: e } = await import("vitest");
  await vi.waitFor(() => e(check()).toBe(true), { timeout: 2_000, interval: 5 });
}
