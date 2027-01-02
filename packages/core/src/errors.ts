/**
 * Error codes of the notetaker engine (rule E1 in docs/best-practices.md).
 *
 * One `as const` object per domain: code → default message. Callers, the UI
 * and tests key on the code, never on the message text. Add a domain's codes
 * to its own object and list it in `errorMessages`; nothing else changes.
 *
 * ```ts
 * throw new NotetakerError("SESSION_BAD_TRANSITION");
 * // tests: expect(errorCode(e)).toBe("SESSION_BAD_TRANSITION")
 * ```
 */
export const sessionMessages = {
  SESSION_BAD_TRANSITION: "That can't be done in the session's current state.",
  SESSION_NOT_RECORDING: "The session isn't recording.",
  SESSION_ALREADY_ACTIVE: "A session is already running.",
  SESSION_NOT_FOUND: "That session doesn't exist.",
  SESSION_CANT_CONTINUE: "That session's recording can't be continued.",
} as const satisfies Record<string, string>;

export const sttMessages = {
  STT_OPEN_FAILED: "The speech-to-text engine couldn't start.",
  STT_STREAM_FAILED: "The speech-to-text engine stopped working.",
  STT_BAD_CHANNEL: "Audio arrived for a channel the session doesn't record.",
  STT_ENGINE_MISSING: "The speech-to-text engine isn't installed.",
  STT_LANGUAGE_UNSUPPORTED: "The speech-to-text engine doesn't know one of the chosen languages.",
  STT_KEY_MISSING: "The speech-to-text service has no API key set.",
  STT_KEY_INVALID: "The speech-to-text service rejected the API key.",
  STT_NO_CREDIT: "The speech-to-text service account has no credit left.",
  STT_RETRY_UNSUPPORTED: "This session's live transcript can't be started again.",
  STT_JOB_FAILED: "The speech-to-text service couldn't transcribe the recording.",
  TRANSCRIPTION_FAILED: "The recording couldn't be transcribed. What is done so far is kept.",
  TRANSCRIPTION_BUSY: "Another recording is being transcribed.",
  TRANSCRIPTION_EXISTS: "This session already has a transcript.",
  SPEAKERS_FAILED: "The speakers couldn't be told apart. What is done so far is kept.",
  SPEAKERS_MISSING: "The speakers haven't been told apart yet.",
  SPEAKERS_UNSUPPORTED: "Speakers can't be told apart on this system.",
  TRANSCRIPT_MISSING: "The recording has to be transcribed first.",
  WHISPER_DOWNLOAD_FAILED: "The Whisper download stopped. Try again to continue where it left off.",
  WHISPER_DOWNLOAD_CORRUPT: "The Whisper download was damaged and was deleted. Try again.",
  WHISPER_UNSUPPORTED_PLATFORM: "Whisper can't be downloaded for this system; install whisper-server by hand.",
  WHISPER_INSTALL_BUSY: "Whisper is already being installed.",
  WHISPER_MODEL_MISSING: "That Whisper model isn't downloaded yet.",
} as const satisfies Record<string, string>;

export const captureMessages = {
  MIC_DENIED: "Microphone access was denied.",
  MIC_NOT_FOUND: "No microphone was found.",
  MIC_FAILED: "The microphone couldn't be opened.",
  SYSTEM_AUDIO_FAILED: "The computer's sound (call audio) couldn't be captured.",
  CAPTURE_LOST: "The microphone stopped. Trying to record again.",
} as const satisfies Record<string, string>;

export const summaryMessages = {
  SUMMARY_UNAVAILABLE: "Notes are off: no Anthropic API key is set.",
  SUMMARY_KEY_INVALID: "The Anthropic API key was rejected.",
  SUMMARY_FAILED: "The notes couldn't be updated. They'll be retried.",
  SUMMARY_BUSY: "Another summary is being written.",
  SUMMARY_PROFILE_UNKNOWN: "That summary profile doesn't exist.",
  REPAIR_FAILED: "The transcript couldn't be repaired. What is done so far is kept.",
  REPAIR_BUSY: "Another transcript is being repaired.",
} as const satisfies Record<string, string>;

export const storeMessages = {
  STORE_WRITE_FAILED: "Part of the session couldn't be saved to disk.",
  RECORDING_WRITE_FAILED: "The recording couldn't be saved to disk.",
  RECORDING_NOT_FOUND: "That session has no recording.",
  IMPORT_FAILED: "The file couldn't be read as audio.",
  IMPORT_BUSY: "Another file is being imported.",
  EXPORT_FAILED: "The file couldn't be saved.",
  SESSIONS_FOLDER_UNUSABLE: "That folder can't be used for sessions.",
} as const satisfies Record<string, string>;

export const integrationMessages = {
  INTEGRATION_FAILED: "An integration couldn't receive an update. It will be retried.",
  /** Thrown by an integration when retrying can't help (e.g. a revoked token). */
  INTEGRATION_REJECTED: "An integration rejected an update.",
  INTEGRATION_UNKNOWN: "That app isn't installed, so the session can't be shared with it.",
  DELIVERY_NOT_FOUND: "That delivery isn't waiting to be sent again any more.",
  INTEGRATION_CODE_INVALID: "That connection code isn't valid. Copy it again from the other app.",
} as const satisfies Record<string, string>;

export const apiMessages = {
  API_UNAUTHORIZED: "Missing or unknown token. Pair this app with the notetaker first.",
  API_FORBIDDEN_ORIGIN: "This token can't be used from this website.",
  API_NOT_FOUND: "No such endpoint.",
  API_PORTS_TAKEN: "Other programs are using every port the notetaker can listen on, so other apps can't reach it.",
  PAIRING_FAILED: "That pairing code is wrong or has expired.",
  PAIRING_LOCKED: "Too many wrong pairing codes. Wait a minute and try again.",
} as const satisfies Record<string, string>;

export const settingsMessages = {
  SECRETS_UNAVAILABLE: "This computer can't store secrets securely, so the key wasn't saved.",
} as const satisfies Record<string, string>;

export const inputMessages = {
  INPUT_INVALID: "The request wasn't valid.",
} as const satisfies Record<string, string>;

export const errorMessages = { ...sessionMessages, ...sttMessages, ...captureMessages, ...summaryMessages, ...settingsMessages, ...storeMessages, ...integrationMessages, ...apiMessages, ...inputMessages } as const;

export type NotetakerErrorCode = keyof typeof errorMessages;

/** An expected, user-facing failure. Programming errors (TypeError, failed
 *  invariants) are never wrapped in this class: they surface as bugs. */
export class NotetakerError extends Error {
  override readonly name = "NotetakerError";
  constructor(
    readonly code: NotetakerErrorCode,
    message: string = errorMessages[code],
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** The error's code, or undefined when it is not a NotetakerError. */
export function errorCode(e: unknown): NotetakerErrorCode | undefined {
  return e instanceof NotetakerError ? e.code : undefined;
}
