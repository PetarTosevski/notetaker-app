import { randomIds, type NotetakerErrorCode } from "@notetaker/core";
import { ALL_FORMATS, BlobSource, Conversion, Input, Output, StreamTarget, WebMOutputFormat } from "mediabunny";

export interface ImportOptions {
  title: string;
  profile: string;
  languages: string[];
}

export type ImportOutcome = { sessionId: string } | { code: NotetakerErrorCode } | { cancelled: true };

/** Same as our own recordings (capture.ts). */
const BITRATE = 48_000;

/**
 * Turns an audio or video file into a session: its sound is converted to
 * mono Opus/WebM as a stream, so the length of the file doesn't matter.
 */
export async function importFile(file: File, options: ImportOptions, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<ImportOutcome> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  let durationMs: number;
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !(await track.canDecode())) return { code: "IMPORT_FAILED" };
    durationMs = Math.round((await input.computeDuration()) * 1000);
  } catch (e) {
    console.warn("import: unreadable file", e);
    return { code: "IMPORT_FAILED" };
  }

  // A recorder writes the file when it stops: that is the end of it.
  const recordedAt = Math.max(0, file.lastModified - durationMs);
  const started = await window.notetaker.import({ type: "import.start", ...options, recordedAt });
  if (!started.ok) return { code: started.code };
  const sessionId = started.session.id;
  const partId = randomIds.next("part");
  let seq = 0;
  let failed: NotetakerErrorCode | undefined;
  const push = async (data: Uint8Array<ArrayBuffer>, last: boolean) => {
    const r = await window.notetaker.pushImport({ sessionId, channel: "mic", partId, seq: seq++, startedAt: recordedAt, data, last });
    if (r.ok) return;
    failed = r.code;
    throw new Error(r.code);
  };

  try {
    const output = new Output({
      format: new WebMOutputFormat({ appendOnly: true, minimumClusterDuration: 10 }),
      // Awaited, so a fast conversion can't outrun the disk.
      target: new StreamTarget(new WritableStream({ write: (chunk) => push(chunk.data, false) }), { chunked: true, chunkSize: 1_000_000 }),
    });
    const conversion = await Conversion.init({
      input,
      output,
      tracks: "primary",
      video: { discard: true },
      audio: { codec: "opus", numberOfChannels: 1, sampleRate: 48_000, bitrate: BITRATE, forceTranscode: true },
    });
    if (!conversion.isValid) throw new Error("nothing to convert");
    conversion.onProgress = (fraction) => onProgress(fraction);
    signal.addEventListener("abort", () => void conversion.cancel());
    signal.throwIfAborted();
    await conversion.execute();
    signal.throwIfAborted();
    await push(new Uint8Array(), true);
  } catch (e) {
    await window.notetaker.import({ type: "import.finish", sessionId, complete: false });
    if (signal.aborted) return { cancelled: true };
    console.warn("import failed", e);
    return { code: failed ?? "IMPORT_FAILED" };
  }
  const finished = await window.notetaker.import({ type: "import.finish", sessionId, complete: true });
  return finished.ok ? { sessionId } : { code: finished.code };
}
