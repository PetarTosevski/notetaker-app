import type { NotetakerErrorCode } from "@notetaker/core";

/** User-facing copy per error code (rule E3: the UI keys on the code). */
const COPY: Partial<Record<NotetakerErrorCode, string>> = {
  STT_KEY_MISSING: "Soniox has no API key. Add one in Settings, or transcribe on this laptop.",
  STT_KEY_INVALID: "Soniox rejected the API key. Check it in Settings. The recording and what is transcribed so far are kept.",
  STT_NO_CREDIT: "The Soniox account has no credit left. Add credit at console.soniox.com. The recording and what is transcribed so far are kept.",
  STT_ENGINE_MISSING: "Speech recognition isn't installed yet. Download a model below or in Settings.",
  WHISPER_DOWNLOAD_FAILED: "The download stopped. Press Download again to continue where it left off.",
  WHISPER_DOWNLOAD_CORRUPT: "The download was damaged and was deleted. Press Download to try again.",
  WHISPER_UNSUPPORTED_PLATFORM: "Whisper can't be downloaded automatically on this system.",
  WHISPER_INSTALL_BUSY: "A download is already running.",
  WHISPER_MODEL_MISSING: "Download that model before switching to it.",
  STT_LANGUAGE_UNSUPPORTED: "Unknown language code. Use two-letter codes such as en, mk, or leave the box empty to detect the language.",
  STT_OPEN_FAILED: "Whisper couldn't start. Check that the model file is complete and not corrupted.",
  STT_STREAM_FAILED: "Transcription hit a problem. Recording continues; some words may be missing.",
  STT_RETRY_UNSUPPORTED: "This session's live transcript can't be started again. The recording goes on.",
  SESSION_ALREADY_ACTIVE: "A recording is already running.",
  SESSION_CANT_CONTINUE: "This recording can't be continued any more. Start a new session instead.",
  MIC_DENIED: "Microphone access was denied. Allow it in Windows Settings → Privacy → Microphone.",
  MIC_NOT_FOUND: "No microphone was found. Plug one in or pick a default input device in Windows sound settings.",
  MIC_FAILED: "The microphone couldn't be opened.",
  SYSTEM_AUDIO_FAILED: "Call audio couldn't be captured, so only the microphone is recorded.",
  CAPTURE_LOST: "The microphone stopped. Notetaker keeps trying to record again; check that it is plugged in and allowed.",
  RECORDING_WRITE_FAILED: "The recording can't be saved right now. Check free disk space; Notetaker keeps trying.",
  TRANSCRIPTION_FAILED: "Transcribing stopped because of an error. What is done so far is kept; continue to try again.",
  TRANSCRIPTION_BUSY: "A recording is being processed. Wait for it, or stop it first.",
  SPEAKERS_FAILED: "Telling the speakers apart stopped because of an error. What is done so far is kept; try again to continue.",
  SPEAKERS_UNSUPPORTED: "Speakers can't be told apart on this system.",
  TRANSCRIPT_MISSING: "Transcribe the recording first.",
  TRANSCRIPTION_EXISTS: "This session already has a transcript.",
  IMPORT_FAILED: "That file couldn't be read. Use an audio or video file such as m4a, mp3, wav or mp4.",
  IMPORT_BUSY: "Another file is being imported. Wait for it to finish.",
  RECORDING_NOT_FOUND: "This session has no recording.",
  SUMMARY_FAILED: "The notes couldn't be updated just now. They'll be retried; the transcript is safe.",
  SUMMARY_KEY_INVALID: "Claude rejected the API key. Check it in Settings.",
  SUMMARY_UNAVAILABLE: "Notes are off. Add an Anthropic API key in Settings to get notes and a summary.",
  REPAIR_FAILED: "The repair stopped because of an error. What is done so far is kept; continue to try again.",
  REPAIR_BUSY: "Another transcript is being repaired. Wait for it, or stop it first.",
  SUMMARY_BUSY: "Another summary is being written. Wait for it, or stop it first.",
  SPEAKERS_MISSING: "Find the speakers first.",
  SUMMARY_PROFILE_UNKNOWN: "That notes profile doesn't exist.",
  SECRETS_UNAVAILABLE: "This computer can't store the key securely, so it wasn't saved.",
  STORE_WRITE_FAILED: "Part of this session couldn't be saved to disk. Check free space.",
  INTEGRATION_FAILED: "An integration couldn't be reached. Updates are queued and will be retried.",
  INTEGRATION_REJECTED: "An integration refused an update (its access may have been revoked).",
  EXPORT_FAILED: "The file couldn't be saved there. Try another folder.",
  DELIVERY_NOT_FOUND: "That delivery was already sent or removed.",
  INTEGRATION_UNKNOWN: "That app isn't installed any more. Pick another or keep the session private.",
  INPUT_INVALID: "That wasn't accepted. Check what you entered.",
};

/** Copy when connecting an app with a code: the generic delivery copy talks about queued updates. */
const CONNECT_COPY: Partial<Record<NotetakerErrorCode, string>> = {
  INTEGRATION_CODE_INVALID: "That connection code isn't valid. Copy it again from the app; it starts with dh1.",
  INTEGRATION_REJECTED: "The app refused this code. It may have been revoked; create a new one there.",
  INTEGRATION_FAILED: "The app couldn't be reached. Check the internet connection and try again.",
  SECRETS_UNAVAILABLE: "This computer can't store secrets securely, so the connection wasn't saved.",
};

/** A key that was typed in Settings and refused, by where it was typed. */
/** What Settings says when the folder for sessions can't be used. */
export function folderErrorCopy(code: string): string {
  if (code === "SESSIONS_FOLDER_UNUSABLE") return "Notetaker can't write to that folder, so nothing changed. Choose another one.";
  return errorCopy(code);
}

export function keyErrorCopy(code: string): string {
  if (code === "STT_KEY_INVALID") return "Soniox doesn't know this key, so it wasn't saved. Copy it again from console.soniox.com, all of it.";
  return errorCopy(code);
}

export function connectErrorCopy(code: string): string {
  return CONNECT_COPY[code as NotetakerErrorCode] ?? errorCopy(code);
}

export function errorCopy(code: string, fatal = false): string {
  if (code === "STT_STREAM_FAILED" && fatal) return "Transcription stopped working, so the recording ended.";
  return COPY[code as NotetakerErrorCode] ?? `Something went wrong (${code}).`;
}

/** Codes after which a live transcript from a speech service can be asked
 *  for again: the service couldn't be reached, or the account was empty. */
const RETRYABLE: ReadonlySet<string> = new Set<NotetakerErrorCode>(["STT_STREAM_FAILED", "STT_NO_CREDIT"]);

/** Whether "Try Soniox again" makes sense for this error of a running session. */
export function canRetryLive(engine: string | undefined, error: { code: string; fatal: boolean } | undefined): boolean {
  return (engine?.startsWith("soniox") ?? false) && error !== undefined && !error.fatal && RETRYABLE.has(error.code);
}

/** Copy for an error of a running session. A live transcript from Soniox
 *  that lost its connection says what that means for the words. */
export function liveErrorCopy(engine: string | undefined, error: { code: string; fatal: boolean }): string {
  if (error.code === "STT_STREAM_FAILED" && !error.fatal && engine?.startsWith("soniox")) {
    return "Soniox can't be reached, so no new words are shown. The recording goes on; what is missed can be transcribed from it afterwards.";
  }
  return errorCopy(error.code, error.fatal);
}

/** Maps a getUserMedia failure to its code. */
export function micErrorCode(e: unknown): NotetakerErrorCode {
  const name = e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "MIC_DENIED";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "MIC_NOT_FOUND";
  return "MIC_FAILED";
}
