# Meeting Notetaker: Architecture (draft)

A desktop app that records in-person and video-call conversations (TTRPG
sessions, work meetings, anything in between), saves the recording, and
afterwards transcribes it with every speaker as their own entity and writes
summaries at three levels: a one-or-two-line keynote, a short summary per
section (expandable to detail), and a deep summary of everything. Other applications plug in through **integrations**.
The first one is dualityheart.com (the Daggerheart campaign manager).

## Engineering rules

Binding rules (SOLID layering, error codes, validation, security, testing, tooling)
live in `docs/best-practices.md`, adapted from dualityheart and Matière Atelier.

## Decisions so far

| Topic | Decision |
|---|---|
| Form | Desktop app first |
| Desktop stack | Electron + TypeScript (React UI) |
| Timing (2026-12-02, replaces live) | **Record first, process after.** The app records the whole session to disk; when it ends, the recording is transcribed, speakers are separated, and the summaries are written. No live transcript, no rolling notes. Processing time doesn't matter (overnight on CPU is fine). |
| Speech-to-text (2026-12-02) | **Local, no extra service.** Speech is mostly Macedonian. whisper.cpp running a Macedonian fine-tune of Whisper large-v3 (candidate: `BuzzASR/macedonian`, MIT, FLEURS-mk 10.7 WER, converted to ggml), with a glossary of names as the initial prompt. Plain large-v3 and smaller models are far weaker on Macedonian. Engines stay swappable; cloud fallback if the local result isn't good enough: Soniox (pay per use, ~$0.10/h, diarizes Macedonian). |
| Speakers (2026-12-02) | Every speaker is an entity. Local diarization (candidate: `sherpa-onnx` in Node; pyannote community-1 sidecar if quality needs it), with the speaker count given by the user. Speakers come out as Speaker 1..N; the user names them, Claude suggests names from introductions and address, the user confirms. Later: voiceprints kept locally to recognise people across sessions. |
| Summaries | Claude API |
| Audio storage | Upload to the user's OneDrive (Microsoft Graph), then delete the local copy |
| Summarizer (2026-11-13) | `packages/summarizer-claude` on `@anthropic-ai/sdk` with structured outputs; API key in `safeStorage` (main only), billed to the user's plan API credits. |
| Summaries (2026-12-02) | One pass over the finished transcript: split into sections → per section a 1–2 line summary, a detailed summary and entities → keynote + deep summary from the sections. Every bullet cites utterance ids, and ids that don't exist are rejected. Default model Sonnet, optional Opus re-run; transcript prompt-cached across the steps. Replaces the 3-minute rolling notes. |
| Integrations | Both directions: the app **pushes** data out to other apps, and other apps can **control/read** the app through a local API. Built generically so any app can have a wrapper. |

## Layout (pnpm monorepo)

```
packages/
  protocol/      Zod schemas: the stable contract every integration relies on
                 (Session, TranscriptSegment, NotesUpdate, Summary, commands, events)
  core/          Framework-free engine (no Electron imports)
                   session state machine (idle → recording → paused → finalizing → done)
                   SttEngine interface + adapters (deepgram, assemblyai, whisper-local)
                   transcript store (append-only segments, speaker labels, timestamps)
                   summarizer (rolling notes every N minutes + final summary, via Claude)
                   profiles (prompt templates: "meeting", "ttrpg-session", ...)
                   integration host (loads Integration plugins, fans out events)
  sdk/           Small TS client for the local API, used by wrappers running elsewhere
  integrations/
    dualityheart/  The dualityheart wrapper (sink + profile + pairing)
apps/
  desktop/       Electron: audio capture, UI, local API server, runs core in main process
```

## Audio capture (apps/desktop)

- **Microphone:** `getUserMedia` in the app window's renderer: an
  AudioWorklet at 16 kHz, batched into 100 ms Int16 frames, sent over IPC
  (`AudioChunk`, validated in main). Moves to a hidden capture window if
  recording must survive the main window closing.
  The microphone is the one chosen on the New session page
  (`preferences.json` `microphone`: device id and name; absent = the
  computer's default). When the chosen one isn't connected, at the start or
  when the device is opened again, the default records and the session says so.
- **Local Whisper:** main runs whisper.cpp's `whisper-server` on a free
  `127.0.0.1` port and talks to it over HTTP (`packages/stt-whisper`); an
  energy segmenter cuts audio into utterances at pauses, and a long one in
  the quietest gap before 25 s, never at a fixed point mid-word.
  Experimental alternative (`NOTETAKER_STT_MODE=streaming`, dev only):
  `WhisperStreamingEngine` re-transcribes a growing buffer, finalizes the
  words two passes agree on and trims only after finalized words. It costs
  more CPU; large-v3-turbo on 4 CPU threads ran at ~1× real time on an 11 s
  clip (2026-11-14), so it is not the default.
- **Video-call audio (other participants):** Electron system-audio loopback
  (`setDisplayMediaRequestHandler` with `audio: 'loopback'`) on Windows.
  Built (2026-11-13): the *Call audio* option starts the session with
  channels `mic` + `system`; the renderer calls `getDisplayMedia`, main
  answers only our window with a screen source plus loopback audio, the
  renderer stops the screen track and streams the audio as channel
  `system` through the same worklet. If it can't be captured the session
  continues with the mic (`SYSTEM_AUDIO_FAILED`, non-fatal). Use headphones:
  remote voices played on speakers would also reach the mic.
- Mic and system audio are kept as **two channels**. That separates "people in
  the room" from "remote callers" before speaker diarization, and avoids
  transcribing the same voice twice.
- 16 kHz mono PCM frames are streamed to the active `SttEngine`.

> WSL note: the app must run as a **Windows** program to reach the mic and
> system audio reliably. Code can live in WSL, but `electron` runs and builds
> on the Windows side.

## Pipeline (2026-12-02: record first, process after)

```
recording (live)                       processing (after Stop, can take hours)
mic ─┐                                  recording ─► transcribe (whisper.cpp, mk model)
     ├─► Opus/WebM chunks on disk                 ─► diarize (speaker turns)
sys ─┘   (one track per channel,                  ─► merge: utterances with speaker + time
          crash-safe, resumable)                  ─► user: speaker count / names (confirm)
                                                  ─► summarize: sections → keynote + deep
                                                  ─► integrations (push)
```

- **Recording** must survive a crash, a sleeping laptop and a lost mic:
  chunks are appended to disk every few seconds with a manifest, and an
  interrupted session can be resumed or processed as it is. 4 h of Opus is
  roughly 60–115 MB per track.
  Built (2026-12-24, mnt-2b1.1): the renderer's `MediaRecorder` makes 5 s
  chunks (`audio/capture.ts`), `ChunkSender` hands them to main in order and
  repeats one that couldn't be written, and `RecordingStore` fsyncs each
  before acknowledging it. A pause, lost device or stall ends the part and a
  new one starts; parts keep their wall-clock start. `finalizeWebm` rewrites
  the container with a duration and index, without re-encoding and without
  ffmpeg. A record-only session has no `SttEngine` (`sttEngine: "none"`).
  Noise suppression is off for recordings: it removes people far from the mic.
- **Processing** is a resumable job per session (each step's output is saved,
  so a crash restarts at the failed step) with progress shown in the app.
  Built for transcription (2026-12-24, mnt-2b1.3): `transcribeRecording`
  (core) cuts each part into clips of up to 28 s at the quietest moment,
  because Whisper spends a full 30 s window on any clip, and sends them to a
  `BatchTranscriber`. Finished clips go to `transcription.jsonl`; the
  transcript is appended at the end, in time order. Chromium decodes the Opus
  audio in a hidden sandboxed window, in 2-minute slices.
  With call audio played through speakers the mic hears the call too:
  `withoutEcho` (core) leaves out mic lines whose words are in the call
  channel's text at the same time (2026-12-28, mnt-u2c.5; the log keeps
  them, and the 70% threshold is not measured on a real call yet).
  Built for the Intel GPU (2026-12-27, mnt-2b1.15): `OpenVinoTranscriber`
  (`packages/stt-openvino`) is a second `WhisperTranscriber`, with OpenVINO
  GenAI in an Electron utility process. A clip that ends in a loop (laughter,
  shouting) is heard again in halves. `FallbackTranscriber` goes over to
  whisper.cpp for the rest of the job when the GPU fails or hangs.
  Measured (2026-12-28) on a real 245-minute game, BuzzASR int8 on the
  Arc 140T: 3 h 26 min, 0.84x real time. Against the transcript from before
  the lost-speech fix (mnt-2b1.17): clips under 4 characters per second 86
  -> 8 of 613, empty clips 26 -> 0, 21% more text.
  Of those 8, the 6 with people audibly talking had lost their speech too
  (a start 2 s earlier or a cut in two gave normal text). Since 2026-12-29
  (mnt-2b1.19) `WhisperBatchTranscriber` hears such a clip again as two
  halves cut at a pause and keeps them when they say more: 5 of the 6 came
  back with 123 to 254 characters, one stayed "...". Two clips where a word
  loops in the middle are as they were.
  Built for speakers (2026-12-24, mnt-2b1.4): `analyzeVoices` (core) finds
  the voices in 10-minute blocks through a `VoiceAnalyzer`, and `linkVoices`
  matches them across blocks to the number of people the user gives. Only
  voices with 2 s of speech count as people: sub-second fragments otherwise
  take a person's place and push two real people together. Speaker turns are
  a derived view next to the append-only transcript (`SessionSpeakers`);
  `speakerOf` gives a line the person who talks most during it, so lines are
  kept short: they end at pauses found in the audio (Whisper's segments also
  break mid-word) and after 8 s. sherpa-onnx runs in an Electron
  utility process.
  Built for a choice of transcriber (2026-12-29, mnt-i1h; the user asked to
  switch between the local model and Soniox): `stt-soniox` is a second
  `BatchTranscriber` (upload a wav, create a job, poll, read tokens, delete
  both). A transcriber may name its clip length (`maxClipMs`: Soniox 5 min,
  Whisper keeps 28 s). The desktop registers the ways in one list in the
  composition root; `TranscriptionService` takes the engine named in
  `transcription.start`, else the one that made the clips already there,
  else the one used last. A failure with a code (key rejected, no credit)
  is passed on instead of being retried. The Soniox key is in `SecretStore`.
  Whole recordings (mnt-u2c.11, same day): port `JobTranscriber` (submit /
  result / discard) and `transcribeRecordingByJobs`, one job per stored
  file, so the service's speaker labels mean the same person throughout.
  The job's name is kept in `transcription-N.jobs.json` until its lines are
  in the work log, so a restart asks the same job instead of uploading
  again. A job the service gave up on is removed and sent once more; then
  `STT_JOB_FAILED` makes `TranscriptionService` go on in pieces. The
  service's turns are stored as `SessionSpeakers`. The log of such a run
  has no trim: another stretch is cut from the same result.
  Live (mnt-u2c.12, 2026-12-30): `SonioxLiveEngine` is a second `SttEngine`
  (WebSocket, one connection per channel, the key in the subprotocol).
  `session.start` names the live engine (`liveEngine`); the composition root
  has a map of them. A fatal engine error ends the session and with it the
  recording, so this engine reports nothing as fatal: a refused key or an
  empty account is one non-fatal error with its own code, a dropped
  connection is made again after a few seconds of audio. An idle
  connection is ended and a later one placed by the audio pushed so far.
  Not yet run against the real service.
  Gaps and trying again (mnt-011.4, 2027-01-01): the recording is written by
  the capture window and never depends on the engine. Audio that got no
  text is reported by the engine (`SttCallbacks.onGap`) once text is back or
  the stream closes; the session emits `transcript.gap`, stored as
  `SessionRecord.gaps` beside the lines (rule 8: no made-up line) and shown
  in their place. A new transcript of the recording starts without gaps.
  After the engine gave up (six failed connections, or no credit),
  `transcript.retry` calls the stream's optional `retry()`; engines without
  one answer STT_RETRY_UNSUPPORTED. The window also asks again by itself
  when the network comes back.
  Built for repair (2026-12-29, mnt-2b1.21, after the user judged the local
  text of a real game far too poor): `repairTranscript` (core) sends the
  transcript to a `TranscriptRepairer` 80 lines at a time, each with the 12
  lines before it as heard, so stretches are independent and resumable
  (`repair.jsonl`). The result is a `TranscriptRepair`: corrected text by
  line id, stored next to the transcript, which is never edited (rule 8).
  `acceptedRepairs` takes only lines of the stretch, once each, and refuses
  text much longer or shorter than what was heard. `repairedSegments` gives
  the corrected reading to the summary, the Markdown export and
  `IntegrationHost.send`. Not yet measured on a real game.
  Built for names and summaries (2026-12-24, mnt-2b1.5, mnt-2b1.6):
  `summarizeRecording` (core) asks a `RecordingSummarizer` for an outline of
  the full transcript, then for each chapter from its own lines, then for the
  whole from the chapter notes. Only the outline reads everything, which is
  cheaper than sending a cached transcript with every step. The result is the
  protocol's `Summary` with an optional `keynote` and `chapters`, so
  integrations keep working. Renames are appended to `SessionSpeakers`;
  `SpeakerNamer` only suggests. `VoiceBook` keeps voices the user asked to
  remember, and `matchVoices` suggests their names in later sessions
  (2026-12-26, mnt-2b1.14); its thresholds are not tuned on real sessions yet. `IntegrationHost.send` delivers a finished
  session to an integration when the user asks (2026-12-26, mnt-kzr).
- **Import:** an existing audio or video file goes through the same processing.
  Built (2026-12-24, mnt-2b1.8): the window converts the file with
  `mediabunny` and hands it over in the same chunks a recording is made of
  (`ImportService`). Playback reads parts through the `notetaker-audio:`
  scheme (`recording-protocol.ts`), by session and part id, never by path.
- The 2026-11 live path (below) stays in the code until the new path replaces
  it, then is removed.

### Superseded: live pipeline (2026-11)

The summarizer worked incrementally: each pass sends the previous notes plus
only the new transcript, which keeps cost and latency flat over a 4-hour
session. Prompt caching covers the fixed profile prompt. `SessionNotes`
(core) subscribes to the session's events and drives the `Summarizer` port;
a failed pass is a non-fatal `SUMMARY_FAILED` error and is retried on the
next interval, and the final summary can be retried from the UI. The model
cites transcript lines by short per-request refs (S1, S2, ...) that the
adapter maps back to segment ids, so the UI can jump from a note to its
source.

## Session storage (local)

`SessionRecorder` (core) writes a session's events to a `SessionStore` port
as they happen. The desktop app's `FileSessionStore` keeps one folder per
session under `<sessions folder>/<id>/`: `session.json` (snapshot, latest
notes and summary, `schemaVersion`, replaced atomically) and
`segments.jsonl` (final segments, append-only). Transcribing a recording
again (2026-12-27, `replaceTranscript`) never edits it: the new transcript is
a file of its own (`segments-2.jsonl`, with new line ids), and one atomic
rename of `session.json` (`revision`) switches to it. Notes and summary cite
lines, so they stay with the old one in `session-1.json`; speakers go by time
and carry over. Reads are validated with
the protocol schemas; a torn last line or a corrupt file is skipped with a
warning. `NotetakerQuery` (`sessions.list`, `sessions.get`) serves the
History view now and the local API later. The list also says how far each
session has come (`SessionProgress`: transcribed, people found and named,
summarized, the keynote, the step running now), worked out from the stored
session by `SessionStore.overview`, never stored; History shows it as the
next thing to do and as the "Not finished" filter (mnt-011.10). A session stored as recording or
paused was interrupted and opens as failed. While it has no transcript and
its last audio is under 3 hours old (`canContinue`), `session.continue`
starts a `RecordingSession` with the stored id and start, so new parts land
on the same timeline; the cut that was chosen for it is forgotten.

**The sessions folder (mnt-u2c.13, user decision 2027-01-01).** `SessionsFolder`
(`apps/desktop/src/main/sessions-folder.ts`) is the one place that knows
where sessions are; stores and services ask it for a session's folder
(`sessionDir`) instead of joining a root. New sessions go to the folder
chosen in Settings (`preferences.json`: `sessionsFolder`), else to
`Documents/Notetaker`, else to `<userData>/sessions`. Under WSL the default
is the Windows Documents folder through the mounted drive (Windows is asked
where it is), so a recording made there opens on Windows; measured
2027-01-01, the 5-second fsynced chunk append costs the same there as on
the Linux disk (median 4 to 6 ms), only completing a part is slower (0.2 to
0.5 s for 10 minutes, about 3 s for 4 hours). Sessions are never moved: every
folder ever used is remembered (`sessionsFoldersUsed`) and read, together
with `<userData>/sessions`, and a session stays in the folder it was made
in. A chosen folder that is gone or not writable at start is not made
again (its drive may be unplugged): new sessions go to `<userData>/sessions`
and the settings view carries `SESSIONS_FOLDER_UNUSABLE` for the screen.
The folder chooser runs in the main process, so no path comes from the
window. Only sessions move: secrets, preferences, the outbox, voices and
speech models stay in `<userData>`.

**Time and cost before transcribing (mnt-011.2, user decision 2027-01-02).**
Nothing is guessed. `TranscriptionService` times its own work: per clip on
this laptop (waits for a recording to end are left out, clips read back
from the log count for nothing), and from upload to result for a service
that takes the recording whole (only from a fresh start: a job picked up
after a restart was under way for an unknown time). `addSpeedRun` (core,
pure, clock passed in) keeps work per audio by way and model in
`<userData>/transcription-speed.json` (`TranscriptionSpeedFile`,
`schemaVersion` 1); earlier runs count half, and a run under a minute of
audio is not kept. The status carries `speed` per way (null = never
measured here) and the audio there is (`audioMs` for the chosen stretch,
`recordingMs` for the whole recording, which is what a service is sent);
the form turns that into "about N minutes" or says there is no estimate
yet. Cost is the whole recording times the price per hour the user saved in
Settings (`preferences.json`: `sonioxUsdPerHour`); the app only suggests what
Soniox listed on the day somebody looked (`SONIOX_LISTED_PRICE`: $0.10 per
hour for recordings, soniox.com/pricing, 2027-01-02) and shows no cost until
a price is saved. A way that charges says so by having `usdPerHour()`
(rule 3: no engine name in the service).

## Audio storage (OneDrive)

- Sign in to Microsoft in the app (OAuth with PKCE, `Files.ReadWrite` scope,
  token kept in the OS keychain through Electron `safeStorage`).
- Audio is written locally in chunks (Opus/WebM) during recording. When the
  session ends it goes to `OneDrive/Apps/MeetingNotetaker/<workspace>/<session>/`
  through a resumable Graph upload session.
- The local file is deleted **only after** OneDrive confirms the upload (size
  and hash match). A failed upload stays queued and retries on the next launch.
- Playback streams the file back from OneDrive.

## Integration model

Two complementary surfaces, both defined in `packages/protocol`:

1. **Integration plugins (push).** In-process modules implementing:
   ```ts
   interface Integration {
     id: string;
     profile?: string;                 // e.g. "ttrpg-session"
     // Every hook is optional (interface segregation): implement only what you use.
     onSessionStart?(s: Session): Promise<void>;
     onSegment?(seg: TranscriptSegment): Promise<void>;   // batched
     onNotes?(n: NotesUpdate): Promise<void>;
     onSummary?(sum: Summary): Promise<void>;
     onSessionEnd?(s: Session): Promise<void>;
   }
   ```
   Delivery uses a durable outbox (retry with backoff), so a network drop
   mid-session loses nothing.

   Built (2026-11-13): `IntegrationHost` (core) turns session events into
   `Delivery` rows (protocol) for each integration the session was shared
   with and that `accepts(session)` and implements the hook. Private by
   default (2026-11-14): `session.start` carries `shareWith` (integration
   ids, default none), chosen on the Start screen; the host ignores every
   integration not listed, and an id that isn't installed is refused with
   `INTEGRATION_UNKNOWN`. Segments go in batches
   (20 segments or 5 s). Every row is written to the `OutboxStore` first
   and carries an idempotency key that never changes across retries
   (`<session>:start`, `<session>:segments:<first>-<last>`,
   `<session>:notes:<version>`, `<session>:summary`, `<session>:end`).
   Rows go out in order per integration, independently of other
   integrations; a failure backs off (5 s doubling to 15 min, 30 attempts)
   and holds that integration's later rows back. `INTEGRATION_REJECTED`
   gives up at once. Dead rows are kept 30 days. The desktop app keeps the
   outbox in `<userData>/outbox.json` (`schemaVersion`) and pumps it every
   5 s and at startup. Every integration passes `describeIntegrationContract`,
   which checks that a repeated delivery is applied once.

2. **Local API (control/read).** HTTP + WebSocket on `127.0.0.1` only:
   start/stop/pause, list sessions, subscribe to live events.
   Secured by a **pairing token** plus an **Origin allowlist**. Without those,
   any website open in the browser could switch the mic on.

   Built (2026-11-13, `packages/local-api` + `packages/sdk`): HTTP on
   `127.0.0.1:47913`, or, when another program holds that port, the next
   free one of `LOCAL_API_PORTS` (one list in `packages/protocol`; user
   decision 2027-01-02, mnt-u2c.14). A client finds it with
   `NotetakerClient.discover()`: every port of the list is asked
   `GET /v1/hello` (no token, open to any origin like pairing, and it uses
   up no pairing attempt), and only an answer `{ app: "notetaker" }` counts,
   so another program's open port is not taken for the notetaker. A token is
   bound to its Origin, not to a port, so it works wherever the app is
   found. When every port is taken, `listen()` rejects with
   `API_PORTS_TAKEN` and Settings says so. The desktop user presses *Pair an app* and reads a
   6-digit code (valid 2 min, one use; 5 wrong codes lock pairing for a
   minute) to the other app, which POSTs it to `/v1/pair` and gets a token.
   Only the token's SHA-256 is stored (`api-clients.json`), bound to the
   Origin it paired from; the set of paired origins is the CORS allowlist
   (with Chrome's Private Network Access header), and a browser token is
   refused from any other origin or without one. Every request must carry
   `Host: 127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding). Clients
   are listed and revoked in Settings. Endpoints: `GET /v1/status`,
   `GET /v1/sessions`, `GET /v1/sessions/:id`, `POST /v1/commands`
   (NotetakerCommand), `GET /v1/events` (SSE, read with fetch so the token
   stays in a header). A session started through the API opens the mic in
   the app window, the same as pressing Start.

## dualityheart wrapper (integrations/dualityheart)

- **Profile `ttrpg-session`:** notes organized as scenes, NPCs met, locations,
  loot and items, combat outcomes, open plot threads, player decisions and
  memorable quotes, alongside the verbatim transcript.
- **Where the data lands (user decision 2026-11-30):** transcript segments go
  in dualityheart's notes table (the Notes board: journals, journal pages,
  journal entries), under a separate notes tab named **The Scribe** (called Overseer until 2027-01-02; dualityheart's code
  and `?tab=overseer` keep the old word), which also
  links each session's summary. The token is campaign-scoped, so the
  dualityheart side picks the page for a notetaker session (one per
  `session.id`).
- **Connecting:** the GM opens The Scribe tab in dualityheart, creates a
  connection and copies a **connection code**: `dh1.` + base64url of
  `{url, token}` (`url` = the deployment's `.convex.site` origin; https, or
  http on loopback for a local backend). dualityheart stores only the token's
  hash and can revoke it. The GM pastes the code into the notetaker's
  Settings; the app checks it with `GET /notetaker/v1/connection` (which
  names the campaign) and stores it with `safeStorage`.
- **Push (HTTP push v1, `packages/protocol`):** every outbox row is a
  `POST /notetaker/v1/deliveries` with `Authorization: Bearer <token>`,
  `Idempotency-Key: <delivery.idempotencyKey>` and body
  `{ schemaVersion: 1, delivery }`; the answer is `{ ok: true, duplicate? }`.
  A repeated key is acknowledged without being applied again. A whole
  transcript sent at once (**Send to dualityheart**) carries
  `transcriptVersion` on its `segments` deliveries; the receiver keeps only
  the lines of the highest version, so sending again after naming speakers
  or transcribing again replaces the old lines. 401, 403, 404,
  410 and other 4xx stop retries (`INTEGRATION_REJECTED`); network errors,
  timeouts (20 s), 408, 429, 5xx and malformed answers are retried
  (`INTEGRATION_FAILED`). Redirects are refused so the token never travels
  elsewhere. Built in `packages/integrations/dualityheart` (2026-11-30),
  tested against a stub receiver that follows these rules.
- **What was sent (mnt-011.6, 2027-01-02):** `IntegrationHost.send` notes each
  sending through the `SentLog` port once its rows are in the outbox
  (`sentSnapshot`: title, names by speaker, which transcript and summary,
  the key of its last delivery), and every delivery that goes through is
  reported to the log, which marks the sending as arrived when it is that
  last one. The desktop keeps it in `sent.json` in the session's folder
  (`SentBook`, `SessionSentFile`, `schemaVersion` 1, newest 50), so it goes
  with the session. The Share tab asks `share.status` and shows, per app,
  the newest sending as on its way, arrived or failed (failed = not arrived
  and nothing of it left in the outbox, or only given-up rows), and
  `changedSince` says what reads differently here since: then the tab says
  the app still has the old title or names and offers to send again.
  Renaming never sends by itself: a session leaves the laptop only when
  asked.

**Markdown copies in a folder (mnt-u2c.15, user decision 2027-01-02).** A
built-in integration, `FolderExportIntegration`
(`apps/desktop/src/main/folder-export.ts`, id `markdown-folder`), passes the
Integration contract suite. It is off until a folder is chosen in Settings
(`preferences.json`: `exportFolder`; the chooser runs in the main process).
When a summary is finished, and when a speaker is renamed in a session that
already has a copy, the app queues one `session.end` delivery for it through
the outbox (`IntegrationHost.send`). The hook writes the stored session's
Markdown (the same text as "Save .md") as it is at that moment, so a
repeated delivery writes the same file again. A session has one file:
`<userData>/folder-export.json` (`FolderExportFile`, `schemaVersion` 1)
remembers it, a new name replaces the old file in the same folder, two
sessions with the same title and day get `-2`, `-3`, and a file that is not
the app's own is never overwritten. A folder that can't be written to is an
ordinary failure: `INTEGRATION_FAILED`, retried with backoff, listed under
Delivery status. It is not offered where a session is shared with an app by
hand (Start page, Share tab).
- **Control:** a dualityheart UI component uses `sdk` against the local API to
  start and stop recording from the campaign page on the GM's laptop.
- Changes on the dualityheart side follow that repo's rules (Convex wrappers,
  `permissionFor`, authz-matrix tests, tracer-bullet plans).

## Ideas adopted from Pamti (a colleague's app, pamti.codechem.io)

Pamti is a web workspace that processes recordings after the meeting, not a
live desktop notetaker. These parts of it are worth borrowing:

- **Import a recording:** run an existing audio or video file through the
  same pipeline (same engines, same summarizer), useful for sessions recorded
  elsewhere.
- **Synced playback:** clicking a transcript line plays that moment from the
  audio stored on OneDrive.
- **Workspaces:** group sessions by project or client. For dualityheart this
  maps to campaign → session.
- **Private by default, share selectively:** nothing leaves the laptop until a
  session is linked to an integration.
- **Exports and API keys:** Markdown/JSON export, plus the local API, which an
  MCP server can sit on top of later.

## Build order (tracer bullets)

From 2026-12-02 the order is tracked in beads (epic "Record first, process
after"). The list below is the original 2026-11 order.


1. `protocol` + `core` skeleton with a fake STT engine and tests.
2. Electron shell: capture mic → local Whisper → live transcript on screen.
3. System-audio loopback + two-channel handling.
4. Summarizer: rolling notes + final summary (Claude).
5. OneDrive storage: sign-in, upload, verified local delete, playback.
6. Local API + `sdk` (pairing token, Origin allowlist).
7. Integration host + outbox.
8. dualityheart integration (wrapper here + Convex endpoints there).
9. Cloud STT engine (Deepgram or AssemblyAI).

## Open questions

- Is local Macedonian transcription and diarization good enough on a real
  table recording? The whole 2026-12-24 game is transcribed (numbers under
  "Built for the Intel GPU"); the user reads it and decides. Soniox is the
  fallback if not.
- Should players consent to recording in the app (an indicator or announcement)?
  Recording laws vary, and some places require everyone's consent.
- GPU or CPU build of whisper.cpp: speed no longer matters, so the CPU build
  is the default; a GPU build is an optional speed-up.
