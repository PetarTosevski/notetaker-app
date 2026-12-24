import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { RecordingStore } from "./recording-store.js";

/** Serves a recorded part to our own window's audio player, with byte
 *  ranges so it can seek. Only parts listed in a session's recording.json
 *  can be asked for, never a path. */
export async function serveRecording(request: Request, recordings: Pick<RecordingStore, "get" | "path">): Promise<Response> {
  const [sessionId, partId] = new URL(request.url).pathname.split("/").slice(1).map(decode);
  const part = sessionId !== undefined && partId !== undefined ? (await recordings.get(sessionId))?.find((p) => p.id === partId && p.status !== "open") : undefined;
  if (!part) return new Response(null, { status: 404 });
  const path = recordings.path(sessionId!, part);
  const { size } = await stat(path);

  const headers = { "content-type": "audio/webm", "accept-ranges": "bytes" };
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  const body = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: range ? 206 : 200,
    headers: { ...headers, "content-length": String(end - start + 1), ...(range && { "content-range": `bytes ${start}-${end}/${size}` }) },
  });
}

function decode(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}
