import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { NotetakerError } from "@notetaker/core";
import type { WhisperModelId } from "@notetaker/protocol";

/** A file we download, pinned by URL, size and SHA-256 (supply chain:
 *  nothing unverified ever lands in the install folder). */
export interface PinnedFile {
  url: string;
  sizeBytes: number;
  sha256: string;
}

/** whisper.cpp build b5454 (released 2026-10-06), CPU, Windows x64.
 *  GitHub publishes the digest with the release asset. */
export const WHISPER_WINDOWS_BUILD: PinnedFile = {
  url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip",
  sizeBytes: 8_928_640,
  sha256: "6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb",
};

/** Models at a fixed Hugging Face commit; SHA-256 from its LFS metadata. */
const HF = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1";
export const WHISPER_MODELS = {
  base: {
    file: "ggml-base.bin",
    label: "Base: fast on any laptop, fine for English",
    pin: { url: `${HF}/ggml-base.bin`, sizeBytes: 147_951_465, sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe" },
  },
  small: {
    file: "ggml-small.bin",
    label: "Small: better for other languages, needs a recent CPU",
    pin: { url: `${HF}/ggml-small.bin`, sizeBytes: 487_601_967, sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b" },
  },
  "large-v3-turbo-q5_0": {
    file: "ggml-large-v3-turbo-q5_0.bin",
    label: "Large turbo: most accurate, best with a fast CPU or GPU",
    pin: { url: `${HF}/ggml-large-v3-turbo-q5_0.bin`, sizeBytes: 574_041_195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2" },
  },
} as const satisfies Record<WhisperModelId, { file: string; label: string; pin: PinnedFile }>;
export type { WhisperModelId };

export interface Progress {
  phase: "binary" | "model";
  receivedBytes: number;
  totalBytes: number;
}

export interface DownloadOptions {
  pin: PinnedFile;
  dest: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (receivedBytes: number) => void;
}

/**
 * Downloads to `<dest>.part`, resuming a previous partial download with an
 * HTTP Range request, then checks size and SHA-256 before renaming into
 * place. A bad file is deleted (WHISPER_DOWNLOAD_CORRUPT); a network
 * failure keeps the partial file for the next try (WHISPER_DOWNLOAD_FAILED).
 */
export async function downloadVerified({ pin, dest, fetch: f = fetch, signal, onProgress }: DownloadOptions): Promise<void> {
  const part = `${dest}.part`;
  let have = await sizeOf(part);
  if (have > pin.sizeBytes) {
    await rm(part, { force: true });
    have = 0;
  }

  if (have < pin.sizeBytes) {
    if (signal?.aborted) throw new NotetakerError("WHISPER_DOWNLOAD_FAILED", "The download was cancelled.");
    let res: Response;
    try {
      res = await f(pin.url, { headers: have > 0 ? { range: `bytes=${have}-` } : {}, ...(signal && { signal }) });
    } catch (cause) {
      throw new NotetakerError("WHISPER_DOWNLOAD_FAILED", undefined, { cause });
    }
    if (!(res.ok || res.status === 206) || !res.body) {
      throw new NotetakerError("WHISPER_DOWNLOAD_FAILED", `The download failed (HTTP ${res.status}).`);
    }
    if (res.status !== 206) have = 0; // the server ignored the range: start over
    // Each chunk is written before the next is read, so a dropped connection
    // keeps everything received so far for the next resume.
    const file = await open(part, have > 0 ? "a" : "w");
    let received = have;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await file.write(value);
        received += value.length;
        onProgress?.(received);
      }
    } catch (cause) {
      throw new NotetakerError("WHISPER_DOWNLOAD_FAILED", undefined, { cause });
    } finally {
      await file.close();
    }
  }

  // Verify the whole file, including any part from an earlier run.
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(part)) hash.update(chunk as Buffer);
  if ((await sizeOf(part)) !== pin.sizeBytes || hash.digest("hex") !== pin.sha256) {
    await rm(part, { force: true });
    throw new NotetakerError("WHISPER_DOWNLOAD_CORRUPT");
  }
  await rename(part, dest);
}

export interface ProvisionDeps {
  /** <userData>/whisper */
  dir: string;
  platform: NodeJS.Platform;
  exists: (path: string) => boolean;
  /** Unpacks a zip into a folder (Windows: the built-in tar.exe). */
  extractZip: (zip: string, into: string) => Promise<void>;
  fetch?: typeof fetch;
  /** A whisper-server somewhere else (NOTETAKER_WHISPER_BIN); then only the model is downloaded. */
  binary?: string | undefined;
  /** Override the pinned files (tests). */
  pins?: { build: PinnedFile; models: Partial<Record<WhisperModelId, PinnedFile>> };
}

/**
 * First-run setup: downloads the whisper-server build (Windows) and the
 * chosen model into the install folder, verified, with progress. Running
 * it again only downloads what is missing.
 */
export async function provisionWhisper(
  model: WhisperModelId,
  deps: ProvisionDeps,
  onProgress: (p: Progress) => void,
  signal?: AbortSignal,
): Promise<void> {
  await mkdir(deps.dir, { recursive: true });
  const binary = deps.binary ?? join(deps.dir, deps.platform === "win32" ? "whisper-server.exe" : "whisper-server");
  if (!deps.exists(binary)) {
    if (deps.platform !== "win32") throw new NotetakerError("WHISPER_UNSUPPORTED_PLATFORM");
    const zip = join(deps.dir, "whisper-bin-x64.zip");
    const build = deps.pins?.build ?? WHISPER_WINDOWS_BUILD;
    await downloadVerified({
      pin: build,
      dest: zip,
      ...(deps.fetch && { fetch: deps.fetch }),
      ...(signal && { signal }),
      onProgress: (n) => onProgress({ phase: "binary", receivedBytes: n, totalBytes: build.sizeBytes }),
    });
    await installServer(zip, deps);
    await rm(zip, { force: true });
  }
  const m = WHISPER_MODELS[model];
  const modelPin = deps.pins?.models[model] ?? m.pin;
  const modelPath = join(deps.dir, m.file);
  if (!deps.exists(modelPath)) {
    await downloadVerified({
      pin: modelPin,
      dest: modelPath,
      ...(deps.fetch && { fetch: deps.fetch }),
      ...(signal && { signal }),
      onProgress: (n) => onProgress({ phase: "model", receivedBytes: n, totalBytes: modelPin.sizeBytes }),
    });
  }
}

/** Unpacks the build and keeps only what whisper-server needs: the server
 *  and its DLLs. */
async function installServer(zip: string, deps: ProvisionDeps): Promise<void> {
  const tmp = await mkdtemp(join(deps.dir, "unpack-"));
  try {
    await deps.extractZip(zip, tmp);
    const release = join(tmp, "Release");
    const files = await readdir(release);
    if (!files.includes("whisper-server.exe")) throw new NotetakerError("WHISPER_DOWNLOAD_CORRUPT");
    for (const f of files.filter((name) => name === "whisper-server.exe" || name.endsWith(".dll"))) {
      await rename(join(release, f), join(deps.dir, f));
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}
