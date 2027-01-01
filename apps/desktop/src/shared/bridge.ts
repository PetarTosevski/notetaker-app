import type { AudioChunk, NameSuggestion, NotetakerEvent, RecordingChunk, RecordingPart, RepairStatus, SentView, Session, SessionProgress, SessionRecord, SettingsView, SpeakersStatus, SummaryStatus, TranscriptionStatus, Trim, TrimOption, VoiceMatch, WhisperStatus } from "@notetaker/protocol";
import type { NotetakerErrorCode } from "@notetaker/core";
import type { ShortcutAction } from "./shortcuts.js";

/** IPC channel names between the renderer (via preload) and main. */
export const IPC = {
  command: "notetaker:command",
  audio: "notetaker:audio",
  recordingChunk: "notetaker:recording-chunk",
  import: "notetaker:import",
  share: "notetaker:share",
  importChunk: "notetaker:import-chunk",
  recording: "notetaker:recording",
  attach: "notetaker:attach",
  transcription: "notetaker:transcription",
  transcriptionStatus: "notetaker:transcription-status",
  summary: "notetaker:summary",
  summaryStatus: "notetaker:summary-status",
  repair: "notetaker:repair",
  repairStatus: "notetaker:repair-status",
  speakers: "notetaker:speakers",
  speakersStatus: "notetaker:speakers-status",
  event: "notetaker:event",
  settings: "notetaker:settings",
  query: "notetaker:query",
  whisper: "notetaker:whisper",
  whisperStatus: "notetaker:whisper-status",
  export: "notetaker:export",
  shortcut: "notetaker:shortcut",
} as const;

export type CommandResult =
  | { ok: true; session: Session }
  | { ok: false; code: NotetakerErrorCode; message: string };

export type QueryResult =
  | { ok: true; sessions: Session[]; /** How far each has come; absent from hosts that don't say. */ progress?: SessionProgress[] }
  | { ok: true; record: SessionRecord }
  | { ok: false; code: NotetakerErrorCode; message: string };

/** Stored audio, playable in our window: `<RECORDING_SCHEME>://<session>/<part>`. */
export const RECORDING_SCHEME = "notetaker-audio";
export function recordingUrl(sessionId: string, partId: string): string {
  // Ids go in the path: a host name would be lower-cased.
  return `${RECORDING_SCHEME}://recording/${encodeURIComponent(sessionId)}/${encodeURIComponent(partId)}`;
}

export type PartsResult = { ok: true; parts: RecordingPart[]; trim?: Trim | null | undefined } | { ok: false; code: NotetakerErrorCode; message: string };

/** trim: the stretch in use; null when it is the whole recording. */
export type TrimResult = { ok: true; trim: Trim | null; options: TrimOption[] } | { ok: false; code: NotetakerErrorCode; message: string };

export type RecordingResult = { ok: true } | { ok: false; code: NotetakerErrorCode; message: string };

/** What was sent of the session so far, newest per app. */
export type ShareResult = { ok: true; sent: SentView[] } | { ok: false; code: NotetakerErrorCode; message: string };

export type TranscriptionResult = { ok: true; status: TranscriptionStatus } | { ok: false; code: NotetakerErrorCode; message: string };

export type SpeakersResult = { ok: true; status: SpeakersStatus; /** Reply to speakers.suggest. */ suggestions?: NameSuggestion[]; /** Reply to speakers.recognize. */ matches?: VoiceMatch[] } | { ok: false; code: NotetakerErrorCode; message: string };

export type RepairResult = { ok: true; status: RepairStatus } | { ok: false; code: NotetakerErrorCode; message: string };
export type SummaryResult = { ok: true; status: SummaryStatus } | { ok: false; code: NotetakerErrorCode; message: string };

export type WhisperResult =
  | { ok: true; status: WhisperStatus }
  | { ok: false; code: NotetakerErrorCode; message: string };

/** saved: false when the user cancelled the save dialog. */
export type ExportResult =
  | { ok: true; saved: boolean }
  | { ok: false; code: NotetakerErrorCode; message: string };

export type SettingsResult =
  | { ok: true; settings: SettingsView }
  | { ok: false; code: NotetakerErrorCode; message: string };

/** What the preload exposes to the renderer as `window.notetaker`. Every
 *  argument is validated again in main (rule 6). */
export interface NotetakerBridge {
  /** A NotetakerCommand (its input shape: defaults may be left out). */
  command(command: unknown): Promise<CommandResult>;
  pushAudio(chunk: AudioChunk): void;
  /** Resolves once the chunk is safely on disk. */
  pushRecording(chunk: RecordingChunk): Promise<RecordingResult>;
  /** The session that is already running when the window loads, if any. */
  attach(): Promise<SessionRecord | undefined>;
  /** A RecordingCommand: show a stored recording's files. */
  recording(command: unknown): Promise<RecordingResult>;
  /** The parts of a stored recording, in the order they started. */
  recordingParts(sessionId: string): Promise<PartsResult>;
  /** The ways to cut a recording, and the one in use. */
  trimOptions(sessionId: string): Promise<TrimResult>;
  /** Chooses the stretch by hand; null = everything. */
  setTrim(sessionId: string, trim: Trim | null): Promise<TrimResult>;
  /** A ShareCommand: resolves once it is queued for sending. */
  share(command: unknown): Promise<ShareResult>;
  /** An ImportCommand; the session is the one being filled. */
  import(command: unknown): Promise<CommandResult>;
  /** A RecordingChunk of the file being imported. */
  pushImport(chunk: RecordingChunk): Promise<RecordingResult>;
  /** A TranscriptionCommand: turn a stored recording into a transcript. */
  transcription(command: unknown): Promise<TranscriptionResult>;
  /** Progress and the end of the job; returns the unsubscribe function. */
  onTranscription(listener: (status: TranscriptionStatus) => void): () => void;
  /** A SpeakersCommand: work out who spoke when. */
  speakers(command: unknown): Promise<SpeakersResult>;
  onSpeakers(listener: (status: SpeakersStatus) => void): () => void;
  /** A SummaryCommand: summarize a transcribed recording. */
  summary(command: unknown): Promise<SummaryResult>;
  onSummary(listener: (status: SummaryStatus) => void): () => void;
  /** A RepairCommand: have Claude correct a transcript's mis-heard words. */
  repair(command: unknown): Promise<RepairResult>;
  onRepair(listener: (status: RepairStatus) => void): () => void;
  /** A NotetakerQuery: stored sessions. */
  query(query: unknown): Promise<QueryResult>;
  /** A SettingsCommand. Secrets go in; only whether they are set comes out. */
  settings(command: unknown): Promise<SettingsResult>;
  /** A WhisperCommand: install status, download a model, cancel. */
  whisper(command: unknown): Promise<WhisperResult>;
  /** An ExportRequest: save a stored session as Markdown or JSON. */
  exportSession(request: unknown): Promise<ExportResult>;
  /** Install progress; returns the unsubscribe function. */
  onWhisperStatus(listener: (status: WhisperStatus) => void): () => void;
  /** A background shortcut was pressed; returns the unsubscribe function. */
  onShortcut(listener: (action: ShortcutAction) => void): () => void;
  /** Returns the unsubscribe function. */
  onEvent(listener: (event: NotetakerEvent) => void): () => void;
}
