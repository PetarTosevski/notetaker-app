/**
 * The stable contract between the notetaker engine, its UI and every
 * integration. Integrations depend only on this package, so changes here
 * must stay backwards compatible within a PROTOCOL_VERSION.
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------- primitives

export const Id = z.string().min(1).max(128);
/** Milliseconds since the session started. Live transcripts count recorded
 *  audio only (without pauses); transcripts made from a recording count wall
 *  time, so both channels and the recording's parts line up. */
export const OffsetMs = z.number().int().nonnegative();
/** Wall-clock time, ms since the Unix epoch. */
export const EpochMs = z.number().int().nonnegative();

/** Where the audio came from: the laptop mic (people in the room) or the
 *  system output (remote people on a video call). */
export const Channel = z.enum(["mic", "system"]);
export type Channel = z.infer<typeof Channel>;

/** A Whisper language code ("en", "mk", "de", ...). */
export const LanguageCode = z.string().regex(/^[a-z]{2,3}(-[a-z]+)?$/, "language code");
export type LanguageCode = z.infer<typeof LanguageCode>;

/** Languages the user expects in a session. Empty = auto-detect any
 *  language; one = always that language; several = auto-detect among them. */
export const SessionLanguages = z.array(LanguageCode).max(10);

export const SessionStatus = z.enum([
  "idle",
  "recording",
  "paused",
  "finalizing",
  "done",
  "failed",
]);
export type SessionStatus = z.infer<typeof SessionStatus>;

// ------------------------------------------------------------------- session

/** An installed integration's id ("dualityheart"). */
export const IntegrationId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "integration id");

export const Session = z.object({
  id: Id,
  title: z.string().max(200),
  /** Groups sessions, e.g. a client project or a campaign. */
  workspaceId: Id.optional(),
  /** Summary profile, e.g. "meeting" or "ttrpg-session". */
  profile: z.string().min(1).max(64),
  status: SessionStatus,
  channels: z.array(Channel).min(1),
  sttEngine: z.string().min(1).max(64),
  /** The engine's model, when it has one ("Large turbo"). Absent in
   *  sessions recorded before 2026-11-14. */
  sttModel: z.string().min(1).max(80).optional(),
  languages: SessionLanguages.default([]),
  createdAt: EpochMs,
  startedAt: EpochMs.optional(),
  endedAt: EpochMs.optional(),
  /** Integrations the user chose to send this session to. Absent or
   *  empty = private: nothing leaves the laptop. */
  shareWith: z.array(IntegrationId).max(16).optional(),
});
export type Session = z.infer<typeof Session>;

// ---------------------------------------------------------------- transcript

export const TranscriptSegment = z
  .object({
    id: Id,
    sessionId: Id,
    /** Monotonic order of final segments within a session (0, 1, 2, ...). */
    seq: z.number().int().nonnegative(),
    channel: Channel,
    /** Speaker label from diarization, e.g. "Speaker 1" or a mapped name. */
    speaker: z.string().max(100).optional(),
    text: z.string(),
    /** Language the segment was transcribed as, when the engine knows. */
    language: LanguageCode.optional(),
    startMs: OffsetMs,
    endMs: OffsetMs,
    confidence: z.number().min(0).max(1).optional(),
  })
  .refine((s) => s.endMs >= s.startMs, {
    message: "endMs must be >= startMs",
    path: ["endMs"],
  });
export type TranscriptSegment = z.infer<typeof TranscriptSegment>;

/** In-progress text for a channel. Replaced by the next partial and dropped
 *  once a final segment covers it. Never persisted. */
export const PartialTranscript = z.object({
  sessionId: Id,
  channel: Channel,
  speaker: z.string().max(100).optional(),
  text: z.string(),
  startMs: OffsetMs,
});
export type PartialTranscript = z.infer<typeof PartialTranscript>;

// --------------------------------------------------------------------- notes

export const NoteItem = z.object({
  text: z.string().min(1),
  /** Transcript segment ids that back this item, for click-to-source. */
  sourceSegmentIds: z.array(Id).default([]),
});
export type NoteItem = z.infer<typeof NoteItem>;

/** A titled group of note items. Keys come from the summary profile
 *  (e.g. "decisions", "action-items", "npcs", "loot"). */
export const NoteSection = z.object({
  key: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  items: z.array(NoteItem),
});
export type NoteSection = z.infer<typeof NoteSection>;

/** Rolling notes during a live session. Each update is a full replacement
 *  of the previous version, so consumers can stay stateless. */
export const NotesUpdate = z.object({
  sessionId: Id,
  version: z.number().int().positive(),
  /** Notes cover all final segments with seq <= this value. */
  coversThroughSeq: z.number().int().nonnegative(),
  sections: z.array(NoteSection),
  createdAt: EpochMs,
});
export type NotesUpdate = z.infer<typeof NotesUpdate>;

/** One stretch of a session (some minutes on one subject or scene). */
export const Chapter = z.object({
  title: z.string().min(1),
  /** The transcript lines it covers, by seq. Chapters follow each other
   *  without gaps and together cover the whole transcript. */
  firstSeq: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  startMs: OffsetMs,
  endMs: OffsetMs,
  /** One or two lines. */
  brief: z.string(),
  /** What happened, in detail. */
  details: z.array(NoteItem),
});
export type Chapter = z.infer<typeof Chapter>;

export const Summary = z.object({
  sessionId: Id,
  /** The whole session in one or two lines. Absent before 2026-12-24. */
  keynote: z.string().optional(),
  /** Prose overview of the whole session. */
  overview: z.string(),
  sections: z.array(NoteSection),
  /** Only in summaries made from a recording. */
  chapters: z.array(Chapter).optional(),
  /** The model that wrote it. */
  model: z.string().max(80).optional(),
  createdAt: EpochMs,
});
export type Summary = z.infer<typeof Summary>;

/** A stretch of a channel's audio that got no live text: the speech
 *  service couldn't be reached. The recording has it, so transcribing the
 *  recording fills it in. Kept beside the transcript, never in its place
 *  (rule 8). */
export const TranscriptGap = z.object({ channel: Channel, startMs: z.number().int().nonnegative(), endMs: z.number().int().nonnegative() });
export type TranscriptGap = z.infer<typeof TranscriptGap>;

// -------------------------------------------------------------------- events

const eventBase = { sessionId: Id, at: EpochMs };

export const NotetakerEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.started"), ...eventBase, session: Session }),
  z.object({ type: z.literal("session.paused"), ...eventBase }),
  z.object({ type: z.literal("session.resumed"), ...eventBase }),
  z.object({ type: z.literal("session.finalizing"), ...eventBase }),
  z.object({ type: z.literal("session.ended"), ...eventBase, session: Session }),
  z.object({ type: z.literal("segment.partial"), ...eventBase, partial: PartialTranscript }),
  z.object({ type: z.literal("segment.final"), ...eventBase, segment: TranscriptSegment }),
  /** Live text is back (or the session ended) after a stretch without any. */
  z.object({ type: z.literal("transcript.gap"), ...eventBase, gap: TranscriptGap }),
  z.object({ type: z.literal("notes.updated"), ...eventBase, notes: NotesUpdate }),
  z.object({ type: z.literal("summary.ready"), ...eventBase, summary: Summary }),
  z.object({
    type: z.literal("error"),
    ...eventBase,
    code: z.string().min(1).max(64),
    message: z.string(),
    /** true = the session cannot continue and moved to "failed". */
    fatal: z.boolean(),
  }),
]);
export type NotetakerEvent = z.infer<typeof NotetakerEvent>;
export type NotetakerEventType = NotetakerEvent["type"];

// ------------------------------------------------------------------- storage

/** Someone talking, from separating the voices in a recording. */
export const SpeakerTurn = z.object({
  channel: Channel,
  startMs: OffsetMs,
  endMs: OffsetMs,
  /** 1..N, by who speaks first. */
  speaker: z.number().int().positive(),
});
export type SpeakerTurn = z.infer<typeof SpeakerTurn>;

/** Who spoke when. A derived view (rule 8): it can be made again, with
 *  another number of people, without touching the transcript. */
export const SessionSpeakers = z.object({
  sessionId: Id,
  /** How many people the user said there were; absent = estimated. */
  expected: z.number().int().positive().max(20).optional(),
  /** In time order. */
  turns: z.array(SpeakerTurn),
  /** Names the user gave, oldest first; the last one for a speaker counts
   *  (rule D3: a rename is a new entry). An empty name takes it back. */
  renames: z.array(z.object({ speaker: z.number().int().positive(), name: z.string().trim().max(80), at: EpochMs })).default([]),
  createdAt: EpochMs,
});
export type SessionSpeakers = z.infer<typeof SessionSpeakers>;

/** A corrected reading of a transcript: mis-heard words put right from the
 *  context. A derived view (rule 8): the transcript's lines stay as they
 *  were heard, and this can be made again or left out. */
export const TranscriptRepair = z.object({
  sessionId: Id,
  /** Only the lines that read differently, by the line's id. */
  lines: z.array(z.object({ id: Id, text: z.string().min(1) })),
  /** The model that wrote it. */
  model: z.string().min(1).max(80),
  createdAt: EpochMs,
});
export type TranscriptRepair = z.infer<typeof TranscriptRepair>;

/** Everything kept about one session: what a stored session file holds
 *  and what a past-session view shows. The stored files carry
 *  schemaVersion (rule D2); this is their current, validated shape. */
export const SessionRecord = z.object({
  session: Session,
  /** Final segments in seq order (append-only). */
  segments: z.array(TranscriptSegment),
  /** Which transcript of the recording this is, once it was transcribed
   *  again: 2, 3, ... Earlier ones are kept by the store. */
  revision: z.number().int().min(2).optional(),
  notes: NotesUpdate.optional(),
  summary: Summary.optional(),
  speakers: SessionSpeakers.optional(),
  repair: TranscriptRepair.optional(),
  /** Stretches the live transcript missed, in the order they ended.
   *  Absent when there were none, and after the recording was transcribed. */
  gaps: z.array(TranscriptGap).optional(),
});
export type SessionRecord = z.infer<typeof SessionRecord>;

/** Save a stored session as a file (desktop UI → main). */
export const ExportRequest = z.object({ sessionId: Id, format: z.enum(["markdown", "json"]) });
export type ExportRequest = z.infer<typeof ExportRequest>;

/** An exported session (.json), readable back by any version that knows
 *  its schemaVersion (rule D2). */
export const SessionExportFile = z.discriminatedUnion("schemaVersion", [
  z.object({ format: z.literal("notetaker.session"), schemaVersion: z.literal(1), exportedAt: EpochMs, record: SessionRecord }),
]);
export type SessionExportFile = z.infer<typeof SessionExportFile>;

/** How far a stored session has come, for lists: what was done to it and
 *  what runs on it now. Worked out from the stored session, never stored. */
export const SessionProgress = z.object({
  sessionId: Id,
  /** It has a transcript. */
  transcribed: z.boolean(),
  /** People told apart, and how many of them have a name; absent until
   *  the speakers were found. */
  people: z.number().int().nonnegative().optional(),
  named: z.number().int().nonnegative().optional(),
  summarized: z.boolean(),
  /** The summary's one sentence, when it has one. */
  keynote: z.string().optional(),
  /** The step being worked on right now, 0..1 done. */
  running: z.object({ step: z.enum(["transcript", "speakers", "summary", "repair"]), progress: z.number().min(0).max(1) }).optional(),
});
export type SessionProgress = z.infer<typeof SessionProgress>;

/** Read-only questions a UI or integration can ask (local API, IPC). */
export const NotetakerQuery = z.discriminatedUnion("type", [
  /** Newest first. */
  z.object({ type: z.literal("sessions.list"), limit: z.number().int().min(1).max(500).default(100) }),
  z.object({ type: z.literal("sessions.get"), sessionId: Id }),
]);
export type NotetakerQuery = z.infer<typeof NotetakerQuery>;

// -------------------------------------------------------------- integrations

/** What an integration receives. Every delivery carries an idempotency key
 *  that stays the same across retries, so the receiving side can drop
 *  duplicates (rule 11). */
export const Delivery = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session.start"), idempotencyKey: z.string().min(1).max(200), session: Session }),
  z.object({
    kind: z.literal("segments"),
    idempotencyKey: z.string().min(1).max(200),
    session: Session,
    /** Consecutive final segments, in seq order. */
    segments: z.array(TranscriptSegment).min(1),
    /** Set when a whole transcript is sent at once (a recording, or a
     *  session sent again): every batch of one sending carries the same
     *  number, and a later sending a higher one. The receiver keeps only the
     *  lines of the highest version it has seen: older lines of the session
     *  (also ones with no version) go, and a batch older than what it has is
     *  acknowledged and dropped. Absent on live batches, which only add. */
    transcriptVersion: z.number().int().positive().optional(),
  }),
  z.object({ kind: z.literal("notes"), idempotencyKey: z.string().min(1).max(200), session: Session, notes: NotesUpdate }),
  z.object({ kind: z.literal("summary"), idempotencyKey: z.string().min(1).max(200), session: Session, summary: Summary }),
  z.object({ kind: z.literal("session.end"), idempotencyKey: z.string().min(1).max(200), session: Session }),
]);
export type Delivery = z.infer<typeof Delivery>;
export type DeliveryKind = Delivery["kind"];

// ----------------------------------------------------------- HTTP push v1
//
// The wire format for integrations reached over HTTPS (dualityheart's Convex
// HTTP actions first). The receiver implements two routes under its base URL,
// both with `Authorization: Bearer <token>`:
//   GET  /notetaker/v1/connection  -> PushConnectionInfo   (checks the token)
//   POST /notetaker/v1/deliveries  -> PushAck              (body PushRequest,
//        header `Idempotency-Key` = delivery.idempotencyKey)
// A repeated idempotency key must be acknowledged without being applied again
// (rule 11). A `segments` delivery with `transcriptVersion` replaces the
// session's lines (see Delivery); a receiver that ignores the field keeps old
// lines next to the new ones. 401/403/404/410 and other 4xx mean "don't retry"; 408, 429 and 5xx
// are retried with backoff.

export const PUSH_PATHS = { connection: "/notetaker/v1/connection", deliveries: "/notetaker/v1/deliveries" } as const;

/** Where a push integration sends to. The token is a secret (rule 9). */
export const PushConnection = z.object({
  /** https, or http on a loopback host for local development. */
  url: z
    .url()
    .refine((u) => {
      const { protocol, hostname } = new URL(u);
      return protocol === "https:" || (protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname));
    }, "https url")
    .transform((u) => u.replace(/\/+$/, "")),
  token: z.string().min(16).max(512).regex(/^[\x21-\x7e]+$/, "token"),
});
export type PushConnection = z.infer<typeof PushConnection>;

export const PushRequest = z.object({ schemaVersion: z.literal(1), delivery: Delivery });
export type PushRequest = z.infer<typeof PushRequest>;

/** `duplicate`: the key was seen before and nothing was applied. */
export const PushAck = z.object({ ok: z.literal(true), duplicate: z.boolean().default(false) });
export type PushAck = z.infer<typeof PushAck>;

/** What the token is connected to, shown in Settings ("Campaign: Ashfall"). */
export const PushConnectionInfo = z.object({
  schemaVersion: z.literal(1),
  target: z.object({ kind: z.string().min(1).max(64), name: z.string().min(1).max(200) }),
});
export type PushConnectionInfo = z.infer<typeof PushConnectionInfo>;

// --------------------------------------------------------- whisper set-up

/** Whisper models the app can download and switch between. */
export const WhisperModelId = z.enum(["base", "small", "large-v3-turbo-q5_0"]);
export type WhisperModelId = z.infer<typeof WhisperModelId>;

/** Desktop UI requests about the local Whisper install (IPC). */
export const WhisperCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("whisper.status") }),
  /** Download a model; when it is done, it becomes the selected model. */
  z.object({ type: z.literal("whisper.install"), model: WhisperModelId }),
  z.object({ type: z.literal("whisper.cancel") }),
  /** Use an installed model from the next session on. */
  z.object({ type: z.literal("whisper.select"), model: WhisperModelId }),
]);
export type WhisperCommand = z.infer<typeof WhisperCommand>;

export const WhisperStatus = z.object({
  /** whisper-server and at least one model are present. */
  ready: z.boolean(),
  /** Model files present, best first. */
  models: z.array(z.string()),
  /** The app can download whisper-server for this system (Windows). */
  canDownloadServer: z.boolean(),
  serverInstalled: z.boolean(),
  options: z.array(
    z.object({
      id: WhisperModelId,
      label: z.string(),
      sizeBytes: z.number().int(),
      installed: z.boolean(),
      /** The model the next session uses. */
      selected: z.boolean(),
    }),
  ),
  /** A model file from NOTETAKER_WHISPER_MODEL replaces the selection (development). */
  overridden: z.boolean(),
  installing: z
    .object({ phase: z.enum(["binary", "model"]), receivedBytes: z.number(), totalBytes: z.number() })
    .optional(),
  /** Code of the last failed install, until the next attempt. */
  lastError: z.string().optional(),
});
export type WhisperStatus = z.infer<typeof WhisperStatus>;

/** Names and words the speech model should know how to write. Whisper reads
 *  only a short text before each clip, so the whole list has to stay short. */
export const GLOSSARY_MAX_CHARS = 240;
export const Glossary = z
  .array(z.string().trim().min(1).max(60))
  .max(60)
  .refine((terms) => terms.join(", ").length <= GLOSSARY_MAX_CHARS, "glossary too long");

/** Names a way to transcribe a recording: "local", "soniox". */
export const TranscriberId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/** The microphone a recording uses, as the capture window names it
 *  (MediaDeviceInfo). The label is kept to say which one is missing, and to
 *  find the device again when its id changed. */
export const MicrophoneChoice = z.object({ deviceId: z.string().min(1).max(512), label: z.string().max(200) });
export type MicrophoneChoice = z.infer<typeof MicrophoneChoice>;

/** A price for an hour of audio, in US dollars. */
export const UsdPerHour = z.number().positive().max(1000);

/** A folder on this computer, as the operating system names it. */
const FolderPath = z.string().min(1).max(4096);

/** Where sessions are kept, as Settings shows it. */
export const SessionsFolderView = z.object({
  /** The folder new sessions go to now. */
  path: z.string(),
  /** The user chose a folder; false = the default. */
  chosen: z.boolean(),
  /** The chosen folder can't be used (gone, or not writable), so `path` is
   *  the app's own folder until it is back or another is chosen. */
  problem: z.object({ code: z.literal("SESSIONS_FOLDER_UNUSABLE"), folder: z.string() }).optional(),
});
export type SessionsFolderView = z.infer<typeof SessionsFolderView>;

/** preferences.json in the app's data folder: choices the user made in
 *  Settings (rule D2: readers dispatch on schemaVersion). */
export const PreferencesFile = z.discriminatedUnion("schemaVersion", [
  z.object({ schemaVersion: z.literal(1), whisperModel: WhisperModelId.optional(),
    theme: z.enum(["system", "light", "dark"]).optional(),
    backgroundShortcuts: z.boolean().optional(),
    glossary: Glossary.optional(),
    /** What transcribes recordings unless another is chosen (2026-12-29). */
    transcriber: TranscriberId.optional(),
    /** Absent = the computer's default microphone (2027-01-01). */
    microphone: MicrophoneChoice.optional(),
    /** The folder new sessions are kept in; absent = the default,
     *  Documents/Notetaker (2027-01-01). */
    sessionsFolder: FolderPath.optional(),
    /** Every folder sessions were kept in, so History still reads them:
     *  sessions are never moved. */
    sessionsFoldersUsed: z.array(FolderPath).max(64).optional(),
    /** The folder a Markdown copy of every finished session is written to;
     *  absent = off (2027-01-02). */
    exportFolder: FolderPath.optional(),
    /** What the user says Soniox charges for an hour of a recording, in US
     *  dollars; absent = no cost is shown (2027-01-02). */
    sonioxUsdPerHour: UsdPerHour.optional(),
  }),
]);
export type PreferencesFile = z.infer<typeof PreferencesFile>;

/** folder-export.json in the app's data folder: the Markdown file each
 *  session was written to, so a session keeps one file when its name
 *  changes (rule D2: readers dispatch on schemaVersion). */
export const FolderExportFile = z.discriminatedUnion("schemaVersion", [
  z.object({ schemaVersion: z.literal(1), files: z.record(Id, z.object({ folder: FolderPath, name: z.string().min(1).max(255) })) }),
]);
export type FolderExportFile = z.infer<typeof FolderExportFile>;

// --------------------------------------------------------------------- audio

/** One block of 16-bit mono PCM from a capture window to the main process
 *  (IPC). At most one second per chunk at 48 kHz. */
export const AudioChunk = z.object({
  channel: Channel,
  sampleRate: z.number().int().min(8_000).max(48_000),
  samples: z
    .instanceof(Int16Array)
    .refine((s) => s.length > 0 && s.length <= 48_000, { message: "1..48000 samples" }),
});
export type AudioChunk = z.infer<typeof AudioChunk>;

/** The next few seconds of a compressed recording, from a capture window to
 *  the main process (IPC). A channel is recorded as one or more parts: a new
 *  part starts after a pause, a lost microphone or a sleeping laptop. */
export const RecordingChunk = z
  .object({
    sessionId: Id,
    channel: Channel,
    /** Chosen by the capture window, new for every part. */
    partId: Id,
    /** 0, 1, 2, ... within the part, so a repeated chunk isn't stored twice. */
    seq: z.number().int().nonnegative(),
    /** When the part's first sample was recorded. */
    startedAt: EpochMs,
    data: z.instanceof(Uint8Array).refine((d) => d.length <= 8_000_000, { message: "at most 8 MB" }),
    /** Nothing follows in this part. */
    last: z.boolean(),
  })
  .refine((c) => c.last || c.data.length > 0, { message: "only the last chunk may be empty", path: ["data"] });
export type RecordingChunk = z.infer<typeof RecordingChunk>;

export const RecordingPart = z.object({
  id: Id,
  channel: Channel,
  /** File name inside the session's folder (never a path). */
  file: z.string().regex(/^[a-z0-9-]{1,80}\.webm$/, "file name"),
  startedAt: EpochMs,
  /** open: being written, or cut off by a crash; ready: complete and
   *  seekable; damaged: kept as it was, but couldn't be completed. */
  status: z.enum(["open", "ready", "damaged"]),
  durationMs: OffsetMs.optional(),
});
export type RecordingPart = z.infer<typeof RecordingPart>;

/** The stretch of a session that is worth processing. The audio outside it
 *  is kept but neither transcribed nor searched for voices. */
export const Trim = z.object({ startMs: OffsetMs, endMs: OffsetMs }).refine((t) => t.endMs > t.startMs, { message: "end after start", path: ["endMs"] });
export type Trim = z.infer<typeof Trim>;

/** One way to cut a recording that the app offers. */
export const TrimOption = z.object({
  /** null = the whole recording. */
  trim: Trim.nullable(),
  /** How long nobody talks after its end. */
  quietMs: OffsetMs.optional(),
  /** Audio in it, without the time the laptop slept. */
  audioMs: OffsetMs,
  recommended: z.boolean(),
});
export type TrimOption = z.infer<typeof TrimOption>;

/** recording.json in a session's folder (rule D2). */
export const RecordingManifest = z.discriminatedUnion("schemaVersion", [
  z.object({ schemaVersion: z.literal(1), sessionId: Id, parts: z.array(RecordingPart),
    /** null: everything, on purpose; absent: not decided yet. */
    trim: Trim.nullable().optional(),
    /** What the app found when it listened. */
    trimOptions: z.array(TrimOption).optional() }),
]);
export type RecordingManifest = z.infer<typeof RecordingManifest>;

/** transcription.jsonl in a session's folder: the work done so far, one line
 *  per clip after a header that says how it was made (rule D2). */
export const TranscriptionLogHeader = z.object({
  schemaVersion: z.literal(1),
  engine: z.string().min(1).max(64),
  model: z.string().max(80).nullable(),
  languages: SessionLanguages,
  trim: Trim.optional(),
});
export type TranscriptionLogHeader = z.infer<typeof TranscriptionLogHeader>;
export const TranscriptionLogClip = z.object({
  partId: Id,
  startMs: OffsetMs,
  endMs: OffsetMs,
  lines: z.array(
    z.object({ channel: Channel, text: z.string().min(1), startMs: OffsetMs, endMs: OffsetMs, language: LanguageCode.optional(),
      /** The label of a service that tells speakers apart (2026-12-29). */
      speaker: z.string().min(1).max(16).optional() }),
  ),
});

/** Jobs handed to a transcription service whose results are not stored
 *  yet, by the recording part they are for (transcription-N.jobs.json). */
export const TranscriptionJobsFile = z.discriminatedUnion("schemaVersion", [
  z.object({ schemaVersion: z.literal(1), engine: z.string().min(1).max(64), jobs: z.record(Id, z.string().min(1).max(500)) }),
]);
export type TranscriptionJobsFile = z.infer<typeof TranscriptionJobsFile>;

/** How fast this computer's own transcriptions went, by the way and the
 *  model used (transcription-speed.json in the app's data folder). An
 *  estimate before transcribing comes from here, never from a guess. */
export const TranscriptionSpeedFile = z.discriminatedUnion("schemaVersion", [
  z.object({
    schemaVersion: z.literal(1),
    speeds: z
      .array(
        z.object({
          engine: TranscriberId,
          model: z.string().max(200),
          /** Audio transcribed, and the time that took. Earlier runs count less. */
          audioMs: z.number().positive(),
          workMs: z.number().positive(),
          measuredAt: EpochMs,
        }),
      )
      .max(64),
  }),
]);
export type TranscriptionSpeedFile = z.infer<typeof TranscriptionSpeedFile>;

/** Send a finished session to a connected app (desktop UI → main). */
export const ShareCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("share.send"), sessionId: Id, integrationId: IntegrationId }),
  /** What was sent of this session, to whom, and whether it still reads the same. */
  z.object({ type: z.literal("share.status"), sessionId: Id }),
]);
export type ShareCommand = z.infer<typeof ShareCommand>;

/** One sending of a finished session to an app: what the app was given. */
export const SentEntry = z.object({
  integrationId: IntegrationId,
  sentAt: EpochMs,
  /** The idempotency key of the sending's last delivery: when that one is
   *  through, the app has all of it. */
  lastKey: z.string().min(1).max(300),
  /** The title and the speakers' names as they were sent. */
  title: z.string(),
  names: z.array(z.object({ speaker: z.number().int().positive(), name: z.string() })),
  /** Which transcript of the recording was sent (1 = the first). */
  revision: z.number().int().positive(),
  /** When the summary that was sent was written; absent = none was sent. */
  summaryAt: EpochMs.optional(),
  lines: z.number().int().nonnegative(),
  /** When the app had all of it; absent until then. */
  deliveredAt: EpochMs.optional(),
});
export type SentEntry = z.infer<typeof SentEntry>;

/** sent.json in a session's folder: every sending of it, oldest first
 *  (rule D2: readers dispatch on schemaVersion). */
export const SessionSentFile = z.discriminatedUnion("schemaVersion", [z.object({ schemaVersion: z.literal(1), sent: z.array(SentEntry).max(200) })]);
export type SessionSentFile = z.infer<typeof SessionSentFile>;

/** What reads differently now than in what an app was sent. */
export const SentChange = z.enum(["title", "names", "transcript", "summary"]);
export type SentChange = z.infer<typeof SentChange>;

/** The newest sending of a session to one app, as its Share tab shows it. */
export const SentView = z.object({
  integrationId: IntegrationId,
  sentAt: EpochMs,
  /** The title it was sent under. */
  title: z.string(),
  /** sending: on its way; arrived: the app has all of it; failed: given up,
   *  Settings says why. */
  state: z.enum(["sending", "arrived", "failed"]),
  /** Empty when the app has the session as it reads now. */
  changed: z.array(SentChange),
});
export type SentView = z.infer<typeof SentView>;

/** Turning an audio or video file into a session (desktop UI → main). The
 *  window converts the file and hands it over in RecordingChunks. */
export const ImportCommand = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("import.start"),
    title: z.string().max(200),
    profile: z.string().min(1).max(64),
    languages: SessionLanguages,
    /** When the recording was made, as far as the file tells. */
    recordedAt: EpochMs,
  }),
  /** complete: false = cancelled or failed; the session is then marked so. */
  z.object({ type: z.literal("import.finish"), sessionId: Id, complete: z.boolean() }),
]);
export type ImportCommand = z.infer<typeof ImportCommand>;

/** voices.jsonl in a session's folder: the voices found so far, one line per
 *  block after the header (rule D2). Voice embeddings identify people: they
 *  stay in this file and are never sent anywhere. */
export const VoiceLogHeader = z.object({ schemaVersion: z.literal(1), analyzer: z.string().min(1).max(64), trim: Trim.optional() });
export const VoiceLogBlock = z.object({
  partId: Id,
  channel: Channel,
  startMs: OffsetMs,
  endMs: OffsetMs,
  voices: z.array(z.object({ embedding: z.array(z.number()).min(1).max(4096), speechMs: z.number().nonnegative() })),
  turns: z.array(z.object({ startMs: OffsetMs, endMs: OffsetMs, voice: z.number().int().nonnegative() })),
});

/** Telling a recording's speakers apart, as the desktop UI shows it. */
export const SpeakersStatus = z.object({
  sessionId: Id,
  /** none: not possible yet; ready: can start; partial: can continue. */
  state: z.enum(["none", "ready", "partial", "running", "done"]),
  /** What it is doing while running. */
  phase: z.enum(["download", "analyze"]).optional(),
  progress: z.number().min(0).max(1).default(0),
  lastError: z.string().optional(),
});
export type SpeakersStatus = z.infer<typeof SpeakersStatus>;

export const SpeakersCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("speakers.status"), sessionId: Id }),
  /** Start or continue. Again with another `expected` (number of people)
   *  only regroups the voices already found. */
  z.object({ type: z.literal("speakers.start"), sessionId: Id, expected: SessionSpeakers.shape.expected }),
  z.object({ type: z.literal("speakers.stop"), sessionId: Id }),
  /** An empty name takes the name back. */
  z.object({ type: z.literal("speakers.rename"), sessionId: Id, speaker: z.number().int().positive(), name: z.string().trim().max(80) }),
  /** Who sounds like somebody remembered. Local; nothing is applied. */
  z.object({ type: z.literal("speakers.recognize"), sessionId: Id }),
  /** Keep the voices of the speakers named in this session. */
  z.object({ type: z.literal("speakers.remember"), sessionId: Id }),
  /** Ask Claude who is who. Nothing is applied: the user confirms with a rename. */
  z.object({ type: z.literal("speakers.suggest"), sessionId: Id, expectedNames: z.array(z.string().trim().min(1).max(80)).max(20) }),
]);
export type SpeakersCommand = z.infer<typeof SpeakersCommand>;

/** Who a speaker might be, with the line that says so. */
export const NameSuggestion = z.object({
  speaker: z.number().int().positive(),
  name: z.string().trim().min(1).max(80),
  confident: z.boolean(),
  segmentId: Id,
});
export type NameSuggestion = z.infer<typeof NameSuggestion>;

/** summary.jsonl in a session's folder: the finished steps of a summary, so
 *  a failed one goes on without paying for them again (rule D2). */
export const SummaryLogHeader = z.object({
  schemaVersion: z.literal(1),
  model: z.string().min(1).max(80),
  profile: z.string().min(1).max(64),
  /** Fingerprint of the transcript and speaker names it was made from. */
  input: z.string().min(1).max(128),
});
export const SummaryLogStep = z.discriminatedUnion("step", [
  z.object({ step: z.literal("outline"), chapters: z.array(z.object({ title: z.string().min(1), firstSeq: z.number().int().nonnegative() })).min(1) }),
  z.object({ step: z.literal("chapter"), index: z.number().int().nonnegative(), brief: z.string(), details: z.array(NoteItem), sections: z.array(NoteSection) }),
]);
export type SummaryLogStep = z.infer<typeof SummaryLogStep>;

/** repair.jsonl in a session's folder: the stretches of the transcript that
 *  were read so far, so a stopped repair goes on without paying for them
 *  again (rule D2). */
export const RepairLogHeader = z.object({
  schemaVersion: z.literal(1),
  model: z.string().min(1).max(80),
  /** Fingerprint of the transcript, the names and the way it is cut up. */
  input: z.string().min(1).max(128),
});
export const RepairLogStep = z.object({
  /** Which stretch, counted from 0. */
  index: z.number().int().nonnegative(),
  lines: TranscriptRepair.shape.lines,
});
export type RepairLogStep = z.infer<typeof RepairLogStep>;

/** A person whose voice the user asked to remember. The embedding identifies
 *  them: it stays on this laptop, and is deleted when they are forgotten. */
export const KnownPerson = z.object({
  id: Id,
  name: z.string().trim().min(1).max(80),
  embedding: z.array(z.number()).min(1).max(4096),
  /** Which analyzer made the embedding: others can't be compared. */
  analyzer: z.string().min(1).max(64),
  /** How much speech it was made from. */
  speechMs: z.number().nonnegative(),
  sessionIds: z.array(Id),
  updatedAt: EpochMs,
});
export type KnownPerson = z.infer<typeof KnownPerson>;
/** voices.json in the app's data folder (rule D2). */
export const VoiceBookFile = z.discriminatedUnion("schemaVersion", [z.object({ schemaVersion: z.literal(1), people: z.array(KnownPerson).max(500) })]);
export type VoiceBookFile = z.infer<typeof VoiceBookFile>;

/** A speaker who sounds like somebody remembered. */
export const VoiceMatch = z.object({ speaker: z.number().int().positive(), personId: Id, name: z.string(), confident: z.boolean() });
export type VoiceMatch = z.infer<typeof VoiceMatch>;

/** Summarizing a transcribed recording, as the desktop UI shows it. */
export const SummaryStatus = z.object({
  sessionId: Id,
  state: z.enum(["none", "ready", "running", "done"]),
  progress: z.number().min(0).max(1).default(0),
  lastError: z.string().optional(),
});
export type SummaryStatus = z.infer<typeof SummaryStatus>;

export const SummaryCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("summary.status"), sessionId: Id }),
  /** standard: the default model; best: a stronger, dearer one. */
  z.object({ type: z.literal("summary.start"), sessionId: Id, quality: z.enum(["standard", "best"]).default("standard") }),
  z.object({ type: z.literal("summary.stop"), sessionId: Id }),
]);
export type SummaryCommand = z.infer<typeof SummaryCommand>;

export const RepairStatus = z.object({
  sessionId: Id,
  /** none: no transcript; ready: can start; partial: can continue. */
  state: z.enum(["none", "ready", "partial", "running", "done"]),
  progress: z.number().min(0).max(1).default(0),
  /** How many lines read differently, once it is done. */
  changed: z.number().int().nonnegative().optional(),
  lastError: z.string().optional(),
});
export type RepairStatus = z.infer<typeof RepairStatus>;

export const RepairCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("repair.status"), sessionId: Id }),
  /** Start or continue; on a repaired session, make it again. */
  z.object({ type: z.literal("repair.start"), sessionId: Id }),
  z.object({ type: z.literal("repair.stop"), sessionId: Id }),
]);
export type RepairCommand = z.infer<typeof RepairCommand>;

/** Transcribing a stored recording, as the desktop UI shows it. */
export const TranscriptionStatus = z.object({
  sessionId: Id,
  /** none: no recording; ready: can start; partial: can continue. */
  state: z.enum(["none", "ready", "partial", "running", "done"]),
  /** A new transcript for a session that has one, which stays until then. */
  again: z.literal(true).optional(),
  /** 0..1 while running. */
  progress: z.number().min(0).max(1).default(0),
  /** What it is doing while running. */
  phase: z.enum(["trim", "prepare", "transcribe", "upload", "wait"]).optional(),
  /** The service gave up on the whole recording, so it goes in pieces. */
  inPieces: z.literal(true).optional(),
  /** Audio gone through so far, and all there is to do. */
  doneMs: z.number().nonnegative().optional(),
  totalMs: z.number().nonnegative().optional(),
  /** Estimated time to go, once a few clips have been timed. */
  remainingMs: z.number().int().nonnegative().optional(),
  /** The model it runs (or would run) with; null when none is installed. */
  model: z.string().nullable(),
  /** The way it runs, or would run when started without naming one. */
  engine: TranscriberId.optional(),
  /** The ways to choose from, while it isn't running. */
  engines: z
    .array(
      z.object({
        id: TranscriberId,
        title: z.string().max(80),
        /** The audio leaves this computer. */
        cloud: z.boolean(),
        /** null: can't be used now (nothing installed, no key). */
        model: z.string().nullable(),
        /** Time it took per time of audio in this computer's earlier
         *  transcriptions this way; null = none yet, so no estimate. */
        speed: z.number().positive().nullable().optional(),
        /** What the user says it charges per hour of audio; null = not
         *  said. Absent for ways that cost nothing. */
        usdPerHour: UsdPerHour.nullable().optional(),
      }),
    )
    .optional(),
  /** Audio there is to transcribe (the chosen stretch), and the whole
   *  recording, which is what a service is sent; while it isn't running. */
  audioMs: z.number().nonnegative().optional(),
  recordingMs: z.number().nonnegative().optional(),
  /** The languages it continues with, or a suggestion for the start. */
  languages: SessionLanguages,
  /** The saved names and words, while it isn't running. */
  glossary: Glossary.optional(),
  /** Code of the last failure, until the next attempt. */
  lastError: z.string().optional(),
});
export type TranscriptionStatus = z.infer<typeof TranscriptionStatus>;

export const TranscriptionCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("transcription.status"), sessionId: Id }),
  /** Start, or continue where it stopped. A glossary replaces the saved one;
   *  clips that are finished stay as they are. */
  z.object({ type: z.literal("transcription.start"), sessionId: Id, languages: SessionLanguages, glossary: Glossary.optional(),
    /** Which way; without it the one a started transcript was made with,
     *  else the one used last. */
    engine: TranscriberId.optional(),
    /** Needed to replace a finished transcript. */
    again: z.boolean().default(false) }),
  z.object({ type: z.literal("transcription.stop"), sessionId: Id }),
]);
export type TranscriptionCommand = z.infer<typeof TranscriptionCommand>;

/** Desktop UI requests about a stored recording (IPC). */
export const RecordingCommand = z.discriminatedUnion("type", [
  /** Show the session's audio files in the file manager. */
  z.object({ type: z.literal("recording.reveal"), sessionId: Id }),
  /** The parts, to play them (see RECORDING_URL). */
  z.object({ type: z.literal("recording.parts"), sessionId: Id }),
  /** Process only this stretch; null = everything. */
  z.object({ type: z.literal("recording.trim"), sessionId: Id, trim: Trim.nullable() }),
  /** The ways to cut it. Listens first if that wasn't done yet (some
   *  seconds), and uses the recommended one unless the user chose. */
  z.object({ type: z.literal("recording.trimOptions"), sessionId: Id }),
]);
export type RecordingCommand = z.infer<typeof RecordingCommand>;

// ------------------------------------------------------------------ commands

/** Commands an integration or UI can send to the app (local API). */
export const NotetakerCommand = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.start"),
    title: z.string().max(200).default("Untitled session"),
    workspaceId: Id.optional(),
    profile: z.string().min(1).max(64).default("meeting"),
    channels: z.array(Channel).min(1).default(["mic"]),
    languages: SessionLanguages.default([]),
    /** Transcribe while recording (the 2026-11 live path). false = only
     *  record; the session's sttEngine is then "none". */
    liveTranscript: z.boolean().default(true),
    /** What transcribes while recording, when something does; without it
     *  the one on this computer. */
    liveEngine: TranscriberId.optional(),
    /** Installed integrations that receive this session; [] = private. */
    shareWith: z.array(IntegrationId).max(16).default([]),
  }),
  z.object({ type: z.literal("session.pause"), sessionId: Id }),
  z.object({ type: z.literal("session.resume"), sessionId: Id }),
  /** Goes on recording a stored session that was interrupted (the app quit
   *  or crashed) and wasn't turned into text yet. */
  z.object({ type: z.literal("session.continue"), sessionId: Id }),
  /** Has the live transcript try its speech service again after it gave up
   *  (no connection, no credit). The recording went on meanwhile. */
  z.object({ type: z.literal("transcript.retry"), sessionId: Id }),
  z.object({ type: z.literal("session.stop"), sessionId: Id }),
  /** Try the final summary again after a summary error. */
  z.object({ type: z.literal("summary.retry"), sessionId: Id }),
]);
export type NotetakerCommand = z.infer<typeof NotetakerCommand>;

// ----------------------------------------------------------------- local API

/** The ports the local API may listen on, on 127.0.0.1: the app takes the
 *  first that is free, and a client asks each in turn who is there
 *  (`GET /v1/hello`). The one list both sides go by (2027-01-02). */
export const LOCAL_API_PORTS = [47913, 47914, 47915, 38913, 28913] as const;
/** The first choice. */
export const LOCAL_API_PORT = LOCAL_API_PORTS[0];

/** GET /v1/hello, without a token: says that this is the notetaker, so a
 *  client looking for its port does not take another program for it. */
export const HelloResponse = z.object({ app: z.literal("notetaker"), protocolVersion: z.number().int().positive() });
export type HelloResponse = z.infer<typeof HelloResponse>;

/** POST /v1/pair: the code shown in the desktop app, and a name for the
 *  client ("dualityheart", "my script"). */
export const PairRequest = z.object({
  code: z.string().regex(/^\d{6}$/, "6-digit code"),
  name: z.string().trim().min(1).max(80),
});
export type PairRequest = z.infer<typeof PairRequest>;

export const PairResponse = z.object({ clientId: Id, token: z.string().min(20).max(200) });
export type PairResponse = z.infer<typeof PairResponse>;

/** Body of every non-2xx local API response. */
export const ApiError = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export type ApiError = z.infer<typeof ApiError>;

/** A paired client as the desktop UI lists it (never the token). */
export const ApiClientView = z.object({
  id: Id,
  name: z.string(),
  /** The web origin the client paired from; null for a non-browser client. */
  origin: z.string().nullable(),
  createdAt: EpochMs,
  lastUsedAt: EpochMs.optional(),
});
export type ApiClientView = z.infer<typeof ApiClientView>;

// ------------------------------------------------------------------ settings

/** An Anthropic API key as typed by the user (never sent back out). */
export const ClaudeApiKey = z.string().trim().regex(/^sk-ant-[A-Za-z0-9_-]{20,200}$/, "Anthropic API key");

/** A Soniox API key as typed by the user (never sent back out). Soniox
 *  doesn't document its shape, so this only asks for what an HTTP header
 *  can carry: visible ASCII, no spaces. Soniox itself says if it is right. */
export const SonioxApiKey = z.string().trim().regex(/^[\x21-\x7E]{16,400}$/, "Soniox API key");

/** Settings requests from the desktop UI to its main process (IPC). */
export const SettingsCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("settings.get") }),
  z.object({ type: z.literal("settings.setClaudeKey"), key: ClaudeApiKey }),
  z.object({ type: z.literal("settings.clearClaudeKey") }),
  z.object({ type: z.literal("settings.setSonioxKey"), key: SonioxApiKey }),
  z.object({ type: z.literal("settings.clearSonioxKey") }),
  /** A one-time code for pairing an app with the local API. */
  z.object({ type: z.literal("settings.createPairingCode") }),
  z.object({ type: z.literal("settings.revokeApiClient"), clientId: Id }),
  /** Send a failed delivery again (same idempotency key). */
  z.object({ type: z.literal("settings.retryDelivery"), deliveryId: z.number().int().nonnegative() }),
  /** Delete a remembered voice for good. */
  z.object({ type: z.literal("settings.forgetVoice"), personId: Id }),
  z.object({ type: z.literal("settings.setTheme"), theme: z.enum(["system", "light", "dark"]) }),
  /** Shortcuts that work while the app is in the background. */
  z.object({ type: z.literal("settings.setBackgroundShortcuts"), enabled: z.boolean() }),
  /** Which microphone records; null = the computer's default. */
  z.object({ type: z.literal("settings.setMicrophone"), microphone: MicrophoneChoice.nullable() }),
  /** What Soniox charges per hour of a recording, as the user says; null = forget it. */
  z.object({ type: z.literal("settings.setSonioxPrice"), usdPerHour: UsdPerHour.nullable() }),
  /** Show the operating system's sound settings (Windows). */
  z.object({ type: z.literal("settings.openSoundSettings") }),
  /** Asks the user for the folder new sessions are kept in: the main
   *  process shows the folder chooser, so no path comes from the window. */
  z.object({ type: z.literal("settings.chooseSessionsFolder") }),
  /** Back to the default folder. */
  z.object({ type: z.literal("settings.resetSessionsFolder") }),
  /** Shows the sessions folder in the file manager. */
  z.object({ type: z.literal("settings.openSessionsFolder") }),
  /** Asks the user for the folder Markdown copies are written to (the main
   *  process shows the chooser), which turns them on; or turns them off. */
  z.object({ type: z.literal("settings.chooseExportFolder") }),
  z.object({ type: z.literal("settings.clearExportFolder") }),
  /** Connect an integration with the code the other app shows (e.g. dualityheart's `dh1.…`). */
  z.object({ type: z.literal("settings.connectIntegration"), integrationId: IntegrationId, code: z.string().trim().min(1).max(4000) }),
  z.object({ type: z.literal("settings.disconnectIntegration"), integrationId: IntegrationId }),
]);
export type SettingsCommand = z.infer<typeof SettingsCommand>;

/** A delivery to an integration that hasn't gone through yet (delivered
 *  ones leave the outbox). */
export const DeliveryView = z.object({
  id: z.number().int(),
  integrationId: IntegrationId,
  integrationTitle: z.string(),
  sessionId: Id,
  sessionTitle: z.string(),
  kind: z.enum(["session.start", "segments", "notes", "summary", "session.end"]),
  /** waiting: not tried yet; retrying: failed, tried again later; failed: given up. */
  status: z.enum(["waiting", "retrying", "failed"]),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: EpochMs,
  createdAt: EpochMs,
});
export type DeliveryView = z.infer<typeof DeliveryView>;

/** What the UI may know about settings: whether secrets are set, never
 *  their values (rule S1). */
export const SettingsView = z.object({
  claudeKeySet: z.boolean(),
  /** A key for transcribing with Soniox is stored. */
  sonioxKeySet: z.boolean().default(false),
  /** false when the OS can't encrypt secrets (no keychain). */
  secretsAvailable: z.boolean(),
  /** The computer's sound (call audio) can be captured (Windows). */
  systemAudio: z.boolean(),
  /** Use the browser's echo cancellation, noise suppression and auto gain
   *  on the mic (development switch NOTETAKER_MIC_PROCESSING=0 turns it off). */
  micProcessing: z.boolean(),
  /** The chosen microphone; null = the computer's default. */
  microphone: MicrophoneChoice.nullable().default(null),
  /** The price used for cost estimates (null = none said), and what Soniox
   *  listed for a recording on the day somebody looked. */
  sonioxPrice: z.object({ usdPerHour: UsdPerHour.nullable(), listed: z.object({ usdPerHour: UsdPerHour, asOf: z.string().date() }) }).optional(),
  /** Where sessions are kept; absent from hosts that have no choice. */
  sessionsFolder: SessionsFolderView.optional(),
  /** Markdown copies of finished sessions: the folder they go to, null =
   *  off. Absent from hosts that don't offer it. */
  autoExport: z.object({ folder: z.string().nullable() }).optional(),
  /** The operating system's sound settings can be opened from here (Windows). */
  soundSettings: z.boolean().default(false),
  profiles: z.array(z.object({ id: z.string().min(1).max(64), title: z.string() })),
  /** Installed integrations a session can be shared with. */
  integrations: z.array(
    z.object({
      id: IntegrationId,
      title: z.string(),
      /** Needs a connection code from the other app before it can receive sessions. */
      connectable: z.boolean().default(false),
      /** What it is connected to (never the token); null when not connected. */
      connectedTo: PushConnectionInfo.shape.target.nullable().default(null),
    }),
  ),
  /** Deliveries still waiting, retrying or failed, oldest first. */
  deliveries: z.array(DeliveryView),
  /** Remembered voices, never the voice itself. */
  voices: z.array(z.object({ id: Id, name: z.string(), sessions: z.number().int() })),
  theme: z.enum(["system", "light", "dark"]),
  /** Off by default: when on, these keys stop working in other apps.
   *  `unavailable` lists keys another program already holds. */
  backgroundShortcuts: z.object({ enabled: z.boolean(), unavailable: z.array(z.string()) }),
  localApi: z.object({
    /** null when the API couldn't start (e.g. the port is taken). */
    port: z.number().int().nullable(),
    /** Why it isn't running, when that is known. */
    problem: z.literal("API_PORTS_TAKEN").optional(),
    clients: z.array(ApiClientView),
    /** Only in the reply to settings.createPairingCode. */
    pairing: z.object({ code: z.string(), expiresAt: EpochMs }).optional(),
  }),
});
export type SettingsView = z.infer<typeof SettingsView>;
