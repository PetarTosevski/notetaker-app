import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { errorCode } from "@notetaker/core";
import { downloadVerified, provisionWhisper, WHISPER_MODELS, WHISPER_WINDOWS_BUILD, type PinnedFile, type Progress } from "../src/main/whisper-provision.js";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "notetaker-whisper-"));
  dirs.push(d);
  return d;
}
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const content = Buffer.from("x".repeat(10_000));
const pin: PinnedFile = { url: "https://example.test/model.bin", sizeBytes: content.length, sha256: sha(content) };

/** A stand-in server: serves `body`, honours Range unless told not to,
 *  and can cut the connection after `cutAt` bytes. */
function server(body: Buffer, opts: { ignoreRange?: boolean; cutAt?: number; status?: number } = {}) {
  const requests: (string | null)[] = [];
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("range");
    requests.push(range);
    if (opts.status) return new Response("nope", { status: opts.status });
    const from = range && !opts.ignoreRange ? Number(/bytes=(\d+)-/.exec(range)?.[1]) : 0;
    const slice = body.subarray(from);
    const cut = opts.cutAt;
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) return cut === undefined ? c.close() : c.error(new Error("connection reset"));
        sent = true;
        c.enqueue(new Uint8Array(cut === undefined ? slice : slice.subarray(0, cut)));
      },
    });
    return new Response(stream, { status: from > 0 ? 206 : 200 });
  };
  return { fetch, requests };
}

describe("downloadVerified", () => {
  it("downloads, verifies and renames into place, reporting progress", async () => {
    const dest = join(await tempDir(), "model.bin");
    const progress: number[] = [];
    await downloadVerified({ pin, dest, fetch: server(content).fetch, onProgress: (n) => progress.push(n) });
    expect(await readFile(dest)).toEqual(content);
    expect(progress.at(-1)).toBe(content.length);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it("keeps a partial download after a drop and resumes it with a Range request", async () => {
    const dest = join(await tempDir(), "model.bin");
    const first = server(content, { cutAt: 4_000 });
    const code = await downloadVerified({ pin, dest, fetch: first.fetch }).catch((e: unknown) => errorCode(e));
    expect(code).toBe("WHISPER_DOWNLOAD_FAILED");
    expect((await readFile(`${dest}.part`)).length).toBe(4_000);

    const second = server(content);
    await downloadVerified({ pin, dest, fetch: second.fetch });
    expect(second.requests).toEqual(["bytes=4000-"]);
    expect(await readFile(dest)).toEqual(content);
  });

  it("starts over when the server ignores the range", async () => {
    const dir = await tempDir();
    const dest = join(dir, "model.bin");
    await writeFile(`${dest}.part`, content.subarray(0, 3_000));
    await downloadVerified({ pin, dest, fetch: server(content, { ignoreRange: true }).fetch });
    expect(await readFile(dest)).toEqual(content);
  });

  it("deletes a file whose checksum doesn't match", async () => {
    const dest = join(await tempDir(), "model.bin");
    const tampered = Buffer.from(content);
    tampered[5] = 0x41;
    const code = await downloadVerified({ pin, dest, fetch: server(tampered).fetch }).catch((e: unknown) => errorCode(e));
    expect(code).toBe("WHISPER_DOWNLOAD_CORRUPT");
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it("reports HTTP errors and unreachable servers as WHISPER_DOWNLOAD_FAILED", async () => {
    const dest = join(await tempDir(), "model.bin");
    expect(await downloadVerified({ pin, dest, fetch: server(content, { status: 404 }).fetch }).catch((e: unknown) => errorCode(e))).toBe("WHISPER_DOWNLOAD_FAILED");
    const offline = () => Promise.reject(new TypeError("fetch failed"));
    expect(await downloadVerified({ pin, dest, fetch: offline }).catch((e: unknown) => errorCode(e))).toBe("WHISPER_DOWNLOAD_FAILED");
  });

  it("discards a partial file larger than the expected size", async () => {
    const dest = join(await tempDir(), "model.bin");
    await writeFile(`${dest}.part`, Buffer.alloc(content.length + 5));
    await downloadVerified({ pin, dest, fetch: server(content).fetch });
    expect(await readFile(dest)).toEqual(content);
  });
});

describe("provisionWhisper", () => {
  /** Serves the pinned URLs with bodies whose checksums we control. */
  function pinnedServer(files: Map<string, Buffer>) {
    const fetched: string[] = [];
    const fetch = async (url: string | URL | Request) => {
      const key = url instanceof Request ? url.url : url.toString();
      fetched.push(key);
      const body = files.get(key);
      return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
    };
    return { fetch, fetched };
  }

  it("on Windows, installs the server and DLLs from the build, then the model", async () => {
    const dir = join(await tempDir(), "whisper");
    // Stand-in pins: the real ones point at 9 MB / 148 MB files.
    const zip = Buffer.from("zip");
    const model = Buffer.from("model");
    const pins = {
      build: { ...WHISPER_WINDOWS_BUILD, sizeBytes: zip.length, sha256: sha(zip) },
      models: { base: { ...WHISPER_MODELS.base.pin, sizeBytes: model.length, sha256: sha(model) } },
    };
    const { fetch } = pinnedServer(new Map([[WHISPER_WINDOWS_BUILD.url, zip], [WHISPER_MODELS.base.pin.url, model]]));
    const progress: Progress[] = [];
    await provisionWhisper(
      "base",
      {
        dir,
        platform: "win32",
        exists: existsSync,
        fetch,
        pins,
        extractZip: async (_zip, into) => {
          await mkdir(join(into, "Release"), { recursive: true });
          for (const f of ["whisper-server.exe", "whisper.dll", "ggml.dll", "whisper-cli.exe"]) await writeFile(join(into, "Release", f), f);
        },
      },
      (p) => progress.push(p),
    );
    expect((await readdir(dir)).sort()).toEqual(["ggml-base.bin", "ggml.dll", "whisper-server.exe", "whisper.dll"]);
    expect(progress.map((p) => p.phase)).toEqual(["binary", "model"]);

    // Running again downloads nothing.
    const again = pinnedServer(new Map());
    await provisionWhisper("base", { dir, platform: "win32", exists: existsSync, fetch: again.fetch, extractZip: async () => undefined }, () => undefined);
    expect(again.fetched).toEqual([]);
  });

  it("refuses a build without whisper-server", async () => {
    const dir = join(await tempDir(), "whisper");
    const zip = Buffer.from("zip");
    const pins = { build: { ...WHISPER_WINDOWS_BUILD, sizeBytes: zip.length, sha256: sha(zip) }, models: {} };
    const { fetch } = pinnedServer(new Map([[WHISPER_WINDOWS_BUILD.url, zip]]));
    const code = await provisionWhisper(
      "base",
      { dir, platform: "win32", exists: existsSync, fetch, pins, extractZip: async (_z, into) => void (await mkdir(join(into, "Release"))) },
      () => undefined,
    ).catch((e: unknown) => errorCode(e));
    expect(code).toBe("WHISPER_DOWNLOAD_CORRUPT");
  });

  it("can't download the server on other platforms", async () => {
    const code = await provisionWhisper(
      "small",
      { dir: join(await tempDir(), "w"), platform: "linux", exists: () => false, extractZip: async () => undefined },
      () => undefined,
    ).catch((e: unknown) => errorCode(e));
    expect(code).toBe("WHISPER_UNSUPPORTED_PLATFORM");
  });

  it("with a whisper-server elsewhere, only downloads the model (any platform)", async () => {
    const dir = join(await tempDir(), "w");
    const model = Buffer.from("model");
    const pins = { build: WHISPER_WINDOWS_BUILD, models: { small: { ...WHISPER_MODELS.small.pin, sizeBytes: model.length, sha256: sha(model) } } };
    const { fetch, fetched } = pinnedServer(new Map([[WHISPER_MODELS.small.pin.url, model]]));
    const server = join(dir, "..", "my-whisper-server");
    await writeFile(server, "bin");
    await provisionWhisper("small", { dir, platform: "linux", exists: existsSync, fetch, pins, binary: server, extractZip: async () => undefined }, () => undefined);
    expect(fetched).toEqual([WHISPER_MODELS.small.pin.url]);
    expect(await readdir(dir)).toEqual(["ggml-small.bin"]);
  });
});
