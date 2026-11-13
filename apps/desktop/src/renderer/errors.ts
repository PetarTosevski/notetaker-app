import type { NotetakerErrorCode } from "@notetaker/core";

/** User-facing copy per error code (rule E3: the UI keys on the code). */
const COPY: Partial<Record<NotetakerErrorCode, string>> = {
  STT_ENGINE_MISSING:
    "Whisper isn't installed. Put whisper-server and a ggml model (e.g. ggml-base.bin) in the app's whisper folder; see apps/desktop/README.md.",
  STT_OPEN_FAILED: "Whisper couldn't start. Check that the model file is complete and not corrupted.",
  STT_STREAM_FAILED: "Transcription hit a problem. Recording continues; some words may be missing.",
  SESSION_ALREADY_ACTIVE: "A recording is already running.",
  MIC_DENIED: "Microphone access was denied. Allow it in Windows Settings → Privacy → Microphone.",
  MIC_NOT_FOUND: "No microphone was found. Plug one in or pick a default input device in Windows sound settings.",
  MIC_FAILED: "The microphone couldn't be opened.",
};

export function errorCopy(code: string, fatal = false): string {
  if (code === "STT_STREAM_FAILED" && fatal) return "Transcription stopped working, so the recording ended.";
  return COPY[code as NotetakerErrorCode] ?? `Something went wrong (${code}).`;
}

/** Maps a getUserMedia failure to its code. */
export function micErrorCode(e: unknown): NotetakerErrorCode {
  const name = e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "MIC_DENIED";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "MIC_NOT_FOUND";
  return "MIC_FAILED";
}
