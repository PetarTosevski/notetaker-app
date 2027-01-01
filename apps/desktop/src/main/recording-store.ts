import { mkdir, open, readdir, readFile, rename, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { sessionDir, sessionRoots, type SessionsRoot } from "./sessions-folder.js";
import { NotetakerError } from "@notetaker/core";
import { RecordingManifest, type RecordingChunk, type RecordingPart, type Trim, type TrimOption } from "@notetaker/protocol";
import { jsonFile } from "./json-file.js";
import { finalizeWebm } from "./webm.js";

const MANIFEST = "recording.json";
/** Ids become directory names (same rule as FileSessionStore). */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

interface OpenPart {
  sessionId: string;
  file: string;
  handle: FileHandle;
  /** Bytes safely written; a failed write is retried from here. */
  bytes: number;
  nextSeq: number;
}

/**
 * Session recordings on disk, next to the transcript:
 *   <root>/<sessionId>/recording.json   the parts, in the order they started
 *   <root>/<sessionId>/mic-001.webm     Opus audio, appended chunk by chunk
 * Every chunk is flushed to the disk before it is acknowledged, so a crash
 * loses at most the chunk being recorded. When a part ends (or, after a
 * crash, at the next start) it is completed so that it has a duration and
 * can be seeked. The original stays in place until the completed file
 * replaces it. Operations run one at a time, in order.
 */
export class RecordingStore {
  private readonly parts = new Map<string, OpenPart>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly drained = new Set<() => void>();

  constructor(
    private readonly root: SessionsRoot,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  isOpen(partId: string): boolean {
    return this.parts.has(partId);
  }

  /** Stores a chunk; rejects with RECORDING_WRITE_FAILED, after which the
   *  same chunk can be sent again. */
  write(chunk: RecordingChunk): Promise<void> {
    return this.run(async () => {
      let part = this.parts.get(chunk.partId);
      if (!part && chunk.data.length === 0) return; // a part that never recorded anything
      try {
        part ??= await this.create(chunk);
        if (chunk.seq > part.nextSeq) throw new Error(`chunk ${chunk.seq} arrived before ${part.nextSeq}`);
        if (chunk.seq === part.nextSeq) {
          await writeAll(part.handle, chunk.data, part.bytes);
          await part.handle.sync();
          part.bytes += chunk.data.length;
          part.nextSeq += 1;
        }
      } catch (cause) {
        throw new NotetakerError("RECORDING_WRITE_FAILED", undefined, { cause });
      }
      if (chunk.last) await this.finish(chunk.partId, part);
    });
  }

  /** Waits until every part has received its last chunk, at most `ms`. */
  async whenDrained(ms: number): Promise<void> {
    await this.queue;
    if (this.parts.size === 0) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.drained.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.drained.add(done);
    });
  }

  /** Completes whatever is still open (the app is quitting). */
  close(): Promise<void> {
    return this.run(async () => {
      for (const [id, part] of [...this.parts]) await this.finish(id, part);
    });
  }

  /** Completes the parts a crash left open. Called once, at start. */
  recover(): Promise<void> {
    return this.run(async () => {
      const dirs = (await Promise.all(sessionRoots(this.root).map((root) => readdir(root, { withFileTypes: true }).catch(() => [])))).flat();
      for (const dir of dirs) {
        if (!dir.isDirectory() || !SAFE_ID.test(dir.name)) continue;
        try {
          const manifest = await this.manifest(dir.name).load();
          for (const part of manifest?.parts ?? []) {
            if (part.status === "open" && !this.parts.has(part.id)) await this.complete(dir.name, part.id, part.file);
          }
        } catch (e) {
          this.warn(`recordings: couldn't recover ${dir.name}: ${message(e)}`);
        }
      }
    });
  }

  /** The session's parts, or undefined when it has no recording. */
  async get(sessionId: string): Promise<RecordingPart[] | undefined> {
    if (!SAFE_ID.test(sessionId)) return undefined;
    await this.queue;
    return (await this.manifest(sessionId).load())?.parts;
  }

  /** The stretch to process; null = everything, undefined = not decided. */
  async trim(sessionId: string): Promise<Trim | null | undefined> {
    if (!SAFE_ID.test(sessionId)) return undefined;
    await this.queue;
    return (await this.manifest(sessionId).load())?.trim;
  }

  /** Changes only recording.json, never the audio. */
  setTrim(sessionId: string, trim: Trim | null): Promise<void> {
    return this.run(async () => {
      const manifest = SAFE_ID.test(sessionId) ? await this.manifest(sessionId).load() : undefined;
      if (!manifest) throw new NotetakerError("RECORDING_NOT_FOUND");
      await this.manifest(sessionId).save({ ...manifest, trim });
    });
  }

  /** Forgets the cut and what was found: the recording is getting longer.
   *  Nothing happens when the session has no recording yet. */
  clearTrim(sessionId: string): Promise<void> {
    return this.run(async () => {
      const manifest = SAFE_ID.test(sessionId) ? await this.manifest(sessionId).load() : undefined;
      if (!manifest || (manifest.trim === undefined && manifest.trimOptions === undefined)) return;
      await this.manifest(sessionId).save({ schemaVersion: manifest.schemaVersion, sessionId: manifest.sessionId, parts: manifest.parts });
    });
  }

  /** What the app found when it listened; undefined = it didn't yet. */
  async trimOptions(sessionId: string): Promise<TrimOption[] | undefined> {
    if (!SAFE_ID.test(sessionId)) return undefined;
    await this.queue;
    return (await this.manifest(sessionId).load())?.trimOptions;
  }

  /** Keeps what was found, and uses the recommended cut unless one was chosen. */
  setTrimOptions(sessionId: string, trimOptions: TrimOption[]): Promise<void> {
    return this.run(async () => {
      const manifest = SAFE_ID.test(sessionId) ? await this.manifest(sessionId).load() : undefined;
      if (!manifest) throw new NotetakerError("RECORDING_NOT_FOUND");
      const trim = manifest.trim === undefined ? (trimOptions.find((o) => o.recommended)?.trim ?? null) : manifest.trim;
      await this.manifest(sessionId).save({ ...manifest, trimOptions, trim });
    });
  }

  /** Absolute path of a part's file. */
  path(sessionId: string, part: RecordingPart): string {
    return join(this.dir(sessionId), part.file);
  }

  // ------------------------------------------------------------- internals

  private dir(sessionId: string): string {
    if (!SAFE_ID.test(sessionId)) throw new Error("unsafe session id");
    return sessionDir(this.root, sessionId);
  }

  private manifest(sessionId: string) {
    return jsonFile(join(this.dir(sessionId), MANIFEST), RecordingManifest, this.warn);
  }

  private async create(chunk: RecordingChunk): Promise<OpenPart> {
    const dir = this.dir(chunk.sessionId);
    await mkdir(dir, { recursive: true });
    const manifest = (await this.manifest(chunk.sessionId).load()) ?? { schemaVersion: 1 as const, sessionId: chunk.sessionId, parts: [] };
    if (manifest.parts.some((p) => p.id === chunk.partId)) throw new Error("the part has already ended");
    const { file, handle } = await openNew(dir, chunk.channel, manifest.parts.length + 1);
    try {
      manifest.parts.push({ id: chunk.partId, channel: chunk.channel, file, startedAt: chunk.startedAt, status: "open" });
      await this.manifest(chunk.sessionId).save(manifest);
    } catch (e) {
      await handle.close();
      throw e;
    }
    const part: OpenPart = { sessionId: chunk.sessionId, file, handle, bytes: 0, nextSeq: 0 };
    this.parts.set(chunk.partId, part);
    return part;
  }

  /** Never rejects: the audio is on disk, and recover() tries again. */
  private async finish(partId: string, part: OpenPart): Promise<void> {
    try {
      await part.handle.close();
      await this.complete(part.sessionId, partId, part.file);
    } catch (e) {
      this.warn(`recordings: couldn't complete ${part.sessionId}/${part.file}: ${message(e)}`);
    } finally {
      this.parts.delete(partId);
      if (this.parts.size === 0) for (const done of [...this.drained]) done();
    }
  }

  private async complete(sessionId: string, partId: string, file: string): Promise<void> {
    const path = join(this.dir(sessionId), file);
    const finalized = finalizeWebm(await readFile(path));
    if (finalized) {
      const tmp = await open(`${path}.tmp`, "w", 0o600);
      try {
        await writeAll(tmp, finalized.bytes, 0);
        await tmp.sync();
      } finally {
        await tmp.close();
      }
      await rename(`${path}.tmp`, path);
    } else {
      this.warn(`recordings: ${sessionId}/${file} holds no complete audio; kept as it is`);
    }
    const manifest = await this.manifest(sessionId).load();
    if (!manifest) throw new Error("recording.json is missing");
    await this.manifest(sessionId).save({
      ...manifest,
      parts: manifest.parts.map((p) =>
        p.id !== partId ? p : finalized ? { ...p, status: "ready" as const, durationMs: finalized.durationMs } : { ...p, status: "damaged" as const },
      ),
    });
  }

  private run<T>(op: () => Promise<T>): Promise<T> {
    const result = this.queue.then(op);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

/** Creates the part's file; never opens one that exists, so audio can't be
 *  overwritten even when the manifest was lost. */
async function openNew(dir: string, channel: string, from: number): Promise<{ file: string; handle: FileHandle }> {
  for (let n = from; ; n++) {
    const file = `${channel}-${String(n).padStart(3, "0")}.webm`;
    try {
      return { file, handle: await open(join(dir, file), "wx", 0o600) };
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    }
  }
}

async function writeAll(handle: FileHandle, data: Uint8Array, at: number): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await handle.write(data, done, data.length - done, at + done);
    done += bytesWritten;
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
