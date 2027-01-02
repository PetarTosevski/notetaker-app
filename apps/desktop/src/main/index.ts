/**
 * Composition root of the desktop app (rule 2): wires the real clock, ids,
 * whisper-server and the controller, and owns the window and IPC.
 */
import { execFile } from "node:child_process";
import { existsSync, openAsBlob, readFileSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { promisify } from "node:util";
import { access, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeTheme, Notification, powerSaveBlocker, protocol, safeStorage, shell, session as electronSession, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { builtInProfiles, IntegrationHost, NotetakerError, ProfileRegistry, randomIds, systemClock, toMarkdown, type BatchTranscriber, type Integration, type JobTranscriber, type SttEngine } from "@notetaker/core";
import { FallbackTranscriber, patientFetch, type OpenTranscriber, WhisperBatchTranscriber, WhisperEngine, WhisperServerClient, WhisperServerProcess, WhisperStreamingEngine } from "@notetaker/stt-whisper";
import { ApiClientRegistry, ApiClientsFile, LocalApiServer } from "@notetaker/local-api";
import { FolderExportFile, LOCAL_API_PORTS, PreferencesFile, RecordingCommand, ShareCommand, SpeakersCommand, TranscriptionSpeedFile, VoiceBookFile, type NotetakerEvent } from "@notetaker/protocol";
import { createClaudeRecordingSummarizer, createClaudeSummarizer } from "@notetaker/summarizer-claude";
import { DUALITYHEART_ID, DualityheartIntegration, HttpPushClient, parseConnectionCode } from "@notetaker/integration-dualityheart";
import { IPC, RECORDING_SCHEME, type PartsResult, type RecordingResult, type ShareResult, type TrimResult } from "../shared/bridge.js";
import { SentBook, sentViews } from "./sent-book.js";
import { DEV_KEYS_FILE, devKeys } from "./dev-keys.js";
import { FOLDER_EXPORT_ID, FolderExportIntegration } from "./folder-export.js";
import { SHORTCUTS } from "../shared/shortcuts.js";
import { DesktopController } from "./controller.js";
import { FileOutboxStore } from "./file-outbox-store.js";
import { jsonFile } from "./json-file.js";
import { WavFileTap } from "./audio-tap.js";
import { FileSessionStore } from "./file-session-store.js";
import { SecretStore } from "./secrets.js";
import { TrimService } from "./trim-service.js";
import { ImportService } from "./import-service.js";
import { serveRecording } from "./recording-protocol.js";
import { RecordingStore } from "./recording-store.js";
import { defaultSessionsFolder, SessionsFolder } from "./sessions-folder.js";
import { Preferences } from "./preferences.js";
import { PushConnections } from "./push-connections.js";
import { batchModelName, locateBatchWhisper, modelName } from "./whisper-install.js";
import { AudioDecoderWindow } from "./audio-decoder.js";
import { RepairService } from "./repair-service.js";
import { SummaryService } from "./summary-service.js";
import { VoiceBook } from "./voice-book.js";
import { SpeakerService } from "./speaker-service.js";
import { provisionSpeakerModels } from "./speaker-models.js";
import { openOpenVinoWorker } from "./openvino-worker-process.js";
import { openVoiceWorker } from "./voice-worker-process.js";
import { checkSonioxKey, SonioxBatchTranscriber, SonioxJobTranscriber, SonioxLiveEngine, SONIOX_LISTED_PRICE, SONIOX_MODEL } from "@notetaker/stt-soniox";
import { TranscriptionService, type TranscriptionEngine } from "./transcription-service.js";
import { SessionExporter } from "./session-export.js";
import { SettingsService } from "./settings.js";
import { WhisperSetup } from "./whisper-setup.js";

let win: BrowserWindow | undefined;
let quitting = false;

/** Electron captures system audio ("loopback") on Windows only. */
const SYSTEM_AUDIO = process.platform === "win32";
/** Development switches for tuning transcription (ignored in installed builds):
 *  NOTETAKER_SAVE_AUDIO=1 keeps each session's audio as WAV next to its
 *  transcript; NOTETAKER_MIC_PROCESSING=0 records the mic without the
 *  browser's echo cancellation, noise suppression and auto gain;
 *  NOTETAKER_STT_MODE=streaming transcribes with WhisperStreamingEngine
 *  (re-transcribes a growing buffer, no fixed clips) instead of clips. */
const SAVE_AUDIO = !app.isPackaged && process.env.NOTETAKER_SAVE_AUDIO === "1";
const MIC_PROCESSING = app.isPackaged || process.env.NOTETAKER_MIC_PROCESSING !== "0";
const STREAMING_STT = !app.isPackaged && process.env.NOTETAKER_STT_MODE === "streaming";
let server: WhisperServerProcess | undefined;

const profiles = new ProfileRegistry(builtInProfiles);

/** Every event goes to the window and to local-API subscribers. */
/** Keeps the laptop from going to sleep by itself while a session records or
 *  a long job runs. (Closing the lid still suspends it, depending on
 *  Windows' settings.) */
const awakeFor = new Set<"recording" | "transcription" | "speakers">();
let awake: number | undefined;
function keepAwake(reason: "recording" | "transcription" | "speakers", on: boolean): void {
  if (on) awakeFor.add(reason);
  else awakeFor.delete(reason);
  if (awakeFor.size > 0) awake ??= powerSaveBlocker.start("prevent-app-suspension");
  else if (awake !== undefined) {
    powerSaveBlocker.stop(awake);
    awake = undefined;
  }
}

/** A Windows notification when a job of hours ends, well or not. Nothing
 *  when the user stopped it. */
const jobsRunning = new Set<string>();
function tellWhenOver(job: string, status: { state: string; lastError?: string | undefined }, ready: string, stopped: string): void {
  if (status.state === "running") {
    jobsRunning.add(job);
    return;
  }
  if (!jobsRunning.delete(job)) return;
  if (status.lastError === undefined && status.state !== "done") return;
  const failed = status.lastError !== undefined;
  const note = new Notification({ title: failed ? stopped : ready, body: failed ? "What is done so far is saved. Open Notetaker to continue." : "Open Notetaker to see it.", ...(failed && { timeoutType: "never" as const }) });
  note.on("click", () => {
    win?.show();
    win?.focus();
  });
  note.show();
}

const eventListeners = new Set<(event: NotetakerEvent) => void>();
function broadcast(event: NotetakerEvent): void {
  // A session summarized while it was live: its copy follows.
  if (event.type === "summary.ready") void exportCopy(event.sessionId);
  if (event.type === "session.started") keepAwake("recording", true);
  else if (event.type === "session.ended" || (event.type === "error" && event.fatal)) keepAwake("recording", false);
  if (win && !win.isDestroyed()) win.webContents.send(IPC.event, event);
  for (const listener of eventListeners) {
    try {
      listener(event);
    } catch (e) {
      console.warn("event listener failed", e);
    }
  }
}

/** The text of ~/.config/notetaker-dev.env, when there is one (development only). */
function readDevKeysFile(): string | undefined {
  try {
    return readFileSync(join(homedir(), ...DEV_KEYS_FILE), "utf8");
  } catch {
    return undefined;
  }
}

/** Secrets live encrypted in <userData>/secrets.json (rule S1). Created
 *  lazily: userData and safeStorage are usable once the app is ready. */
let secretStore: SecretStore | undefined;
function secrets(): SecretStore {
  secretStore ??= new SecretStore(
    safeStorage,
    {
      read: async () => {
        const file = join(app.getPath("userData"), "secrets.json");
        return existsSync(file) ? readFile(file, "utf8") : undefined;
      },
      write: async (contents) => {
        const file = join(app.getPath("userData"), "secrets.json");
        await writeFile(`${file}.tmp`, contents, { mode: 0o600 });
        await rename(`${file}.tmp`, file);
      },
    },
    (message) => console.warn(message),
    app.isPackaged ? {} : devKeys(process.env, readDevKeysFile(), (message) => console.warn(message)),
  );
  return secretStore;
}
/**
 * Where sessions are kept: the one place that knows (mnt-u2c.13). Only the
 * sessions live there; secrets, preferences, the outbox, voices and speech
 * models stay in the app's own folder. Started in whenReady, before
 * anything reads a session.
 */
const sessionsFolder = new SessionsFolder({
  get fallback() {
    return join(app.getPath("userData"), "sessions");
  },
  defaultFolder: () =>
    defaultSessionsFolder({
      platform: process.platform,
      env: process.env,
      documents: () => app.getPath("documents"),
      kernel: () => readFile("/proc/version", "utf8"),
      run: async (file, args) => (await promisify(execFile)(file, args, { timeout: 5_000, windowsHide: true })).stdout,
    }),
  preferences: { load: () => preferences().load(), update: (patch) => preferences().update(patch) },
  warn: (m) => console.warn(m),
});

let fileStore: FileSessionStore | undefined;
function sessionStore(): FileSessionStore {
  fileStore ??= new FileSessionStore(sessionsFolder, (m) => console.warn(m));
  return fileStore;
}

let recordingStore: RecordingStore | undefined;
function recordings(): RecordingStore {
  recordingStore ??= new RecordingStore(sessionsFolder, (m) => console.warn(m));
  return recordingStore;
}

/** Paired local-API clients: token hashes in api-clients.json (rule S2). */
let apiClients: ApiClientRegistry | undefined;
function clients(): ApiClientRegistry {
  apiClients ??= new ApiClientRegistry(
    jsonFile(join(app.getPath("userData"), "api-clients.json"), ApiClientsFile, (m) => console.warn(m)),
    systemClock,
    randomIds,
  );
  return apiClients;
}
/** preferences.json (Whisper model, theme). */
let preferencesStore: Preferences | undefined;
const preferences = () =>
  (preferencesStore ??= new Preferences(jsonFile(join(app.getPath("userData"), "preferences.json"), PreferencesFile, (m) => console.warn(m))));

/** voices.json: people whose voice the user asked to remember. */
let voiceBookStore: VoiceBook | undefined;
const voiceBook = () =>
  (voiceBookStore ??= new VoiceBook({ file: jsonFile(join(app.getPath("userData"), "voices.json"), VoiceBookFile, (m) => console.warn(m)), clock: systemClock, ids: randomIds }));

/** Shortcuts that work while the app is in the background: off unless
 *  turned on in Settings, because they take the keys from every other app. */
let shortcutsUnavailable: string[] = [];
function applyBackgroundShortcuts(enabled: boolean): void {
  globalShortcut.unregisterAll();
  shortcutsUnavailable = [];
  if (!enabled) return;
  for (const s of SHORTCUTS) {
    if (s.accelerator === undefined) continue;
    const ok = globalShortcut.register(s.accelerator, () => {
      if (win && !win.isDestroyed()) win.webContents.send(IPC.shortcut, s.action);
    });
    if (!ok) shortcutsUnavailable.push(s.keys);
  }
}

/** First-run download of whisper-server and a model (mnt-u2c.1). */
let whisperSetup: WhisperSetup | undefined;
function whisper(): WhisperSetup {
  whisperSetup ??= new WhisperSetup(
    {
      dir: join(app.getPath("userData"), "whisper"),
      platform: process.platform,
      env: process.env,
      exists: existsSync,
      preferences: preferences(),
      // Windows 10+ ships bsdtar as tar.exe, which unpacks zip files.
      extractZip: async (zip, into) => {
        const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
        await promisify(execFile)(tar, ["-xf", zip, "-C", into], { windowsHide: true });
      },
    },
    (status) => {
      if (win && !win.isDestroyed()) win.webContents.send(IPC.whisperStatus, status);
    },
  );
  return whisperSetup;
}

let apiServer: LocalApiServer | undefined;
let apiPort: number | null = null;
/** Why the local API isn't running, when that is known. */
let apiProblem: "API_PORTS_TAKEN" | undefined;

const settings = {
  handle: (raw: unknown) =>
    new SettingsService(secrets(), profiles, {
      port: () => apiPort,
      problem: () => apiProblem,
      createPairingCode: () => clients().createPairingCode(),
      list: () => clients().list(),
      revoke: (id) => clients().revoke(id),
    }, {
      capture: { systemAudio: SYSTEM_AUDIO, micProcessing: MIC_PROCESSING },
      checkSonioxKey: (apiKey) => checkSonioxKey({ apiKey }),
      integrations: () => integrations.list().filter((i) => !automatic.has(i.id)),
      autoExport: {
        folder: () => exportFolder ?? null,
        choose: async () => {
          const options = { title: "Write Markdown copies to", ...(exportFolder !== undefined && { defaultPath: exportFolder }), properties: ["openDirectory", "createDirectory"] } satisfies Electron.OpenDialogOptions;
          const picked = await (win && !win.isDestroyed() ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));
          const folder = picked.canceled ? undefined : picked.filePaths[0];
          if (folder === undefined) return;
          await preferences().update({ exportFolder: folder });
          exportFolder = folder;
        },
        clear: async () => {
          await preferences().update({ exportFolder: undefined });
          exportFolder = undefined;
        },
      },
      connections: pushConnections(),
      voices: voiceBook(),
      deliveries: { list: () => integrations.deliveries(), retry: (id) => integrations.retryDead(id) },
      backgroundShortcuts: {
        get: async () => ({ enabled: (await preferences().load())?.backgroundShortcuts ?? false, unavailable: shortcutsUnavailable }),
        set: async (enabled) => {
          await preferences().update({ backgroundShortcuts: enabled });
          applyBackgroundShortcuts(enabled);
        },
      },
      microphone: {
        get: async () => (await preferences().load())?.microphone ?? null,
        set: async (microphone) => void (await preferences().update({ microphone: microphone ?? undefined })),
      },
      sonioxPrice: {
        get: async () => (await preferences().load())?.sonioxUsdPerHour ?? null,
        set: async (usdPerHour) => void (await preferences().update({ sonioxUsdPerHour: usdPerHour ?? undefined })),
        listed: SONIOX_LISTED_PRICE,
      },
      // Windows has a settings page for sound; elsewhere there is nothing to open.
      ...(process.platform === "win32" && { openSoundSettings: () => shell.openExternal("ms-settings:sound") }),
      sessionsFolder: {
        view: () => sessionsFolder.view(),
        choose: async () => {
          const options = { title: "Keep sessions in", defaultPath: sessionsFolder.view().path, properties: ["openDirectory", "createDirectory"] } satisfies Electron.OpenDialogOptions;
          const picked = await (win && !win.isDestroyed() ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));
          const folder = picked.canceled ? undefined : picked.filePaths[0];
          if (folder !== undefined) await sessionsFolder.choose(folder);
        },
        reset: () => sessionsFolder.reset(),
        open: async () => void (await shell.openPath(sessionsFolder.view().path)),
      },
      theme: {
        get: async () => (await preferences().load())?.theme ?? "system",
        set: async (theme) => {
          await preferences().update({ theme });
          nativeTheme.themeSource = theme;
        },
      },
    }).handle(raw),
};

/** Push integrations connected with a code from the other app (mnt-kzr). */
const httpPush = new HttpPushClient((url, init) => fetch(url, init));
let pushConnectionsStore: PushConnections | undefined;
const pushConnections = () =>
  (pushConnectionsStore ??= new PushConnections(secrets(), (conn) => httpPush.connectionInfo(conn), [{ id: DUALITYHEART_ID, parseCode: parseConnectionCode }]));

/** The folder Markdown copies go to, as last read from the preferences
 *  (the integration has to know without waiting). undefined = off. */
let exportFolder: string | undefined;
const folderExport = new FolderExportIntegration({
  folder: () => exportFolder,
  read: (sessionId) => sessionStore().get(sessionId),
  render: (record) => toMarkdown(record, profiles.has(record.session.profile) ? { profileTitle: profiles.get(record.session.profile).title } : {}),
  written: jsonFile(join(app.getPath("userData"), "folder-export.json"), FolderExportFile, (m) => console.warn(m)),
  files: {
    exists: (path) => access(path).then(() => true, () => false),
    write: async (path, contents) => {
      await writeFile(`${path}.tmp`, contents, { encoding: "utf8", flush: true });
      await rename(`${path}.tmp`, path);
    },
    remove: (path) => rm(path, { force: true }),
  },
});
/** Integrations that work by themselves: not offered where a session is
 *  shared with an app by hand. */
const automatic = new Set([FOLDER_EXPORT_ID]);

/**
 * Writes the session's Markdown copy again, through the outbox. `again`:
 * only when it already has one (a rename is no reason for a first copy).
 */
async function exportCopy(sessionId: string, again = false): Promise<void> {
  try {
    if (!folderExport.accepts() || (again && !(await folderExport.has(sessionId)))) return;
    const record = await sessionStore().get(sessionId);
    if (record && record.segments.length > 0) await integrations.send(FOLDER_EXPORT_ID, record);
  } catch (e) {
    console.warn(`folder export: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Installed integrations. */
const installedIntegrations: Integration[] = [
  folderExport,
  new DualityheartIntegration({
    client: httpPush,
    connection: () => pushConnections().connection(DUALITYHEART_ID),
    isConnected: () => pushConnections().isConnected(DUALITYHEART_ID),
  }),
];
let outboxStore: FileOutboxStore | undefined;
const outbox = () => (outboxStore ??= new FileOutboxStore(join(app.getPath("userData"), "outbox.json"), (m) => console.warn(m)));
let sentBookStore: SentBook | undefined;
const sentBook = () => (sentBookStore ??= new SentBook(sessionsFolder, (m) => console.warn(m)));
const integrations = new IntegrationHost({
  integrations: installedIntegrations,
  clock: systemClock,
  sent: {
    queued: (sessionId, entry) => sentBook().queued(sessionId, entry),
    delivered: (sessionId, integrationId, key, at) => sentBook().delivered(sessionId, integrationId, key, at),
  },
  emit: (event) => {
    console.warn(`integration: ${event.type === "error" ? event.code : event.type}`);
    broadcast(event);
  },
  outbox: {
    add: (rows) => outbox().add(rows),
    heads: () => outbox().heads(),
    remove: (id) => outbox().remove(id),
    update: (id, change) => outbox().update(id, change),
    pruneDead: (before) => outbox().pruneDead(before),
    pendingCounts: () => outbox().pendingCounts(),
    list: () => outbox().list(),
    revive: (id, now) => outbox().revive(id, now),
  },
});

/** The step each session is being worked on right now, from what the
 *  services publish, for the History list. */
const runningSteps = new Map<string, { step: "transcript" | "speakers" | "summary" | "repair"; progress: number }>();
function noteStep(step: "transcript" | "speakers" | "summary" | "repair", status: { sessionId: string; state: string; progress: number }): void {
  if (status.state === "running") runningSteps.set(status.sessionId, { step, progress: Math.min(1, Math.max(0, status.progress)) });
  else if (runningSteps.get(status.sessionId)?.step === step) runningSteps.delete(status.sessionId);
}

const controller = new DesktopController({
  ...(SAVE_AUDIO && { audioTap: new WavFileTap((id) => sessionsFolder.dir(id), (m) => console.warn(m)) }),
  recordings: {
    isOpen: (id) => recordings().isOpen(id),
    write: (chunk) => recordings().write(chunk),
    whenDrained: (ms) => recordings().whenDrained(ms),
    close: () => recordings().close(),
    get: (id) => recordings().get(id),
    clearTrim: (id) => recordings().clearTrim(id),
  },
  running: (id) => runningSteps.get(id),
  isProcessing: (id) =>
    (importService?.isImporting(id) ?? false) || (transcriptionService?.isRunningFor(id) ?? false) || (speakerService?.isRunning ?? false) || (summaryService?.isRunningFor(id) ?? false),
  profiles,
  integrations,
  // Created before app.ready, but only touched by commands after it.
  store: {
    putSession: (s) => sessionStore().putSession(s),
    replaceTranscript: (s, segments) => sessionStore().replaceTranscript(s, segments),
    appendSegment: (s) => sessionStore().appendSegment(s),
    appendGap: (id, gap) => sessionStore().appendGap(id, gap),
    putNotes: (n) => sessionStore().putNotes(n),
    putSummary: (s) => sessionStore().putSummary(s),
    putRepair: (r) => sessionStore().putRepair(r),
    putSpeakers: (s) => sessionStore().putSpeakers(s),
    list: (n) => sessionStore().list(n),
    overview: (n) => sessionStore().overview(n),
    get: (id) => sessionStore().get(id),
  },
  makeSummarizer: async () => {
    const key = await secrets().claudeKey();
    return key === undefined ? undefined : createClaudeSummarizer(key);
  },
  clock: systemClock,
  ids: randomIds,
  emit: broadcast,
  makeEngine: async (engine = "local") => {
    const other = liveEngines.get(engine);
    if (other) return other();
    if (engine !== "local") throw new NotetakerError("INPUT_INVALID");
    const install = await whisper().locate();
    if (!install.found) {
      console.warn(`whisper: missing ${install.missing.join(" and ")} in ${install.dir}`);
      throw new NotetakerError("STT_ENGINE_MISSING");
    }
    // A model switched in Settings takes effect here, at the next session.
    if (server && (server.model !== install.model)) {
      await server.stop();
      server = undefined;
    }
    server ??= new WhisperServerProcess({ binary: install.binary, model: install.model });
    await server.start();
    const client = new WhisperServerClient({ baseUrl: server.baseUrl });
    const model = modelName(install.model);
    return STREAMING_STT ? new WhisperStreamingEngine(client, { model }) : new WhisperEngine(client, { interimMs: 1000, model });
  },
});

let trimService: TrimService | undefined;
const trims = () =>
  (trimService ??= new TrimService({
    recordings: recordings(),
    store: sessionStore(),
    decode: (webm) => decoder.decode(webm),
    isBusy: (id) => controller.activeSessionId === id || (transcriptionService?.isRunning ?? false) || (speakerService?.isRunning ?? false),
  }));
let importService: ImportService | undefined;
const imports = () => (importService ??= new ImportService({ recordings: recordings(), store: sessionStore(), clock: systemClock, ids: randomIds, hasProfile: (id) => profiles.has(id) }));

/** One clip may take minutes on a slow or throttled laptop. */
const BATCH_CLIP_TIMEOUT_MS = 20 * 60_000;
/** Ways to transcribe while recording, besides Whisper on this computer.
 *  A new one is one more entry (rule 3). */
const liveEngines = new Map<string, () => Promise<SttEngine>>([
  [
    "soniox",
    async () => {
      // Read here and kept in this process only (rule 9).
      const apiKey = await secrets().sonioxKey();
      if (apiKey === undefined) throw new NotetakerError("STT_KEY_MISSING");
      return new SonioxLiveEngine({ apiKey, glossary: (await preferences().load())?.glossary ?? [] });
    },
  ],
]);

/** A way to transcribe a recording that can be chosen in the Transcribe form.
 *  A new one is one more entry in `transcribers` (rule 3). */
interface Transcriber extends TranscriptionEngine {
  locate(languages: readonly string[]): Promise<{ model: string; languages: readonly string[] } | undefined>;
  open(languages: readonly string[]): Promise<{ transcriber: BatchTranscriber; close(): Promise<void> }>;
  /** Its service for a whole recording file as one job, when it has one. */
  openJobs?(): Promise<{ transcriber: JobTranscriber; close(): Promise<void> }>;
}
const batchWhisper = (languages: readonly string[]) =>
  locateBatchWhisper({ dir: join(app.getPath("userData"), "whisper"), platform: process.platform, env: app.isPackaged ? {} : process.env, exists: existsSync }, languages);
const SONIOX_ID = "soniox";
const transcribers: Transcriber[] = [
  {
    id: "local",
    title: "On this laptop",
    cloud: false,
    made: (id) => id !== SONIOX_ID,
    locate: (languages) => {
      const install = batchWhisper(languages);
      return Promise.resolve(install && { model: batchModelName(install), languages: install.languages });
    },
    open: async (languages) => {
      const install = batchWhisper(languages);
      if (!install) throw new NotetakerError("STT_ENGINE_MISSING");
      const onCpu = async (): Promise<OpenTranscriber> => {
        // Normal priority: Windows keeps a low-priority background process on a
        // few slow cores, which made this take twice as long (2026-12-26).
        const server = new WhisperServerProcess({ binary: install.binary, model: install.model, threads: availableParallelism() });
        await server.start();
        return { transcriber: new WhisperServerClient({ baseUrl: server.baseUrl, timeoutMs: BATCH_CLIP_TIMEOUT_MS, fetch: patientFetch }), close: () => server.stop() };
      };
      const { gpu } = install;
      const engine = new FallbackTranscriber(gpu ? () => Promise.resolve(openOpenVinoWorker(gpu, GPU_CLIP_TIMEOUT_MS)) : onCpu, onCpu, (cause) =>
        console.warn(`transcription: going on without the GPU: ${cause instanceof Error ? cause.message : String(cause)}`),
      );
      await engine.ready();
      return { transcriber: new WhisperBatchTranscriber(engine, batchModelName(install)), close: () => engine.close() };
    },
  },
  {
    id: SONIOX_ID,
    title: "Soniox",
    cloud: true,
    // "soniox" in pieces, "soniox-whole" as one job per file.
    made: (id) => id.startsWith(SONIOX_ID),
    locate: async (languages) => ((await secrets().hasSonioxKey()) ? { model: SONIOX_MODEL, languages } : undefined),
    open: async () => {
      // Read here and kept in this process only (rule 9).
      const apiKey = await secrets().sonioxKey();
      if (apiKey === undefined) throw new NotetakerError("STT_KEY_MISSING");
      const transcriber = new SonioxBatchTranscriber({ apiKey, warn: (m) => console.warn(m) });
      return { transcriber, close: () => transcriber.close() };
    },
    openJobs: async () => {
      const apiKey = await secrets().sonioxKey();
      if (apiKey === undefined) throw new NotetakerError("STT_KEY_MISSING");
      const transcriber = new SonioxJobTranscriber({ apiKey, warn: (m) => console.warn(m) });
      return { transcriber, close: () => transcriber.close() };
    },
    usdPerHour: async () => (await preferences().load())?.sonioxUsdPerHour,
  },
];
function transcriberOf(id: string): Transcriber {
  const found = transcribers.find((t) => t.id === id);
  if (!found) throw new NotetakerError("INPUT_INVALID");
  return found;
}

/** The first one also waits for the model to load. */
const GPU_CLIP_TIMEOUT_MS = 6 * 60_000;
const decoder = new AudioDecoderWindow();
let transcriptionService: TranscriptionService | undefined;
const transcription = () =>
  (transcriptionService ??= new TranscriptionService({
    root: sessionsFolder,
    recordings: recordings(),
    store: sessionStore(),
    activeSessionId: () => controller.activeSessionId,
    isBusy: (id) => (speakerService?.isRunning ?? false) || (summaryService?.isRunningFor(id) ?? false) || (repairService?.isRunningFor(id) ?? false),
    decideTrim: (id) => trims().decide(id),
    glossary: {
      load: async () => (await preferences().load())?.glossary ?? [],
      save: async (glossary) => void (await preferences().update({ glossary })),
    },
    clock: systemClock,
    decode: (webm) => decoder.decode(webm),
    engines: transcribers,
    preferred: {
      load: async () => (await preferences().load())?.transcriber,
      save: async (transcriber) => void (await preferences().update({ transcriber })),
    },
    locate: (languages, engine) => transcriberOf(engine).locate(languages),
    open: (languages, engine) => transcriberOf(engine).open(languages),
    openJobs: async (engine) => transcriberOf(engine).openJobs?.(),
    // Read from the disk as it is sent, not held in memory.
    upload: (path) => openAsBlob(path, { type: "audio/webm" }),
    speeds: jsonFile(join(app.getPath("userData"), "transcription-speed.json"), TranscriptionSpeedFile, (m) => console.warn(m)),
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
    publish: (status) => {
      keepAwake("transcription", status.state === "running");
      tellWhenOver("transcription", status, "The transcript is ready", "The transcription stopped");
      noteStep("transcript", status);
      if (win && !win.isDestroyed()) win.webContents.send(IPC.transcriptionStatus, status);
    },
    warn: (m) => console.warn(m),
  }));

let speakerService: SpeakerService | undefined;
const speakersDir = () => join(app.getPath("userData"), "speakers");
const speakers = () =>
  (speakerService ??= new SpeakerService({
    root: sessionsFolder,
    recordings: recordings(),
    store: sessionStore(),
    clock: systemClock,
    voiceBook: voiceBook(),
    activeSessionId: () => controller.activeSessionId,
    isBusy: () => transcriptionService?.isRunning ?? false,
    decode: (webm) => decoder.decode(webm),
    prepare: (onProgress, signal) => provisionSpeakerModels({ dir: speakersDir(), exists: existsSync }, onProgress, signal),
    open: async () => openVoiceWorker(speakersDir(), Math.max(2, Math.floor(availableParallelism() / 2))),
    makeNamer: async () => {
      const key = await secrets().claudeKey();
      return key === undefined ? undefined : createClaudeRecordingSummarizer(key, "standard");
    },
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
    publish: (status) => {
      keepAwake("speakers", status.state === "running");
      tellWhenOver("speakers", status, "The speakers are found", "Finding the speakers stopped");
      noteStep("speakers", status);
      if (win && !win.isDestroyed()) win.webContents.send(IPC.speakersStatus, status);
    },
    warn: (m) => console.warn(m),
  }));

let summaryService: SummaryService | undefined;
/** Sessions whose summary is being written. */
const summarizing = new Set<string>();
const summaries = () =>
  (summaryService ??= new SummaryService({
    root: sessionsFolder,
    store: sessionStore(),
    profiles,
    clock: systemClock,
    activeSessionId: () => controller.activeSessionId,
    // A repair in progress changes what the summary would read.
    isTranscribing: (id) => (transcriptionService?.isRunningFor(id) ?? false) || (repairService?.isRunningFor(id) ?? false),
    makeSummarizer: async (quality, signal) => {
      const key = await secrets().claudeKey();
      return key === undefined ? undefined : createClaudeRecordingSummarizer(key, quality, signal);
    },
    publish: (status) => {
      noteStep("summary", status);
      if (win && !win.isDestroyed()) win.webContents.send(IPC.summaryStatus, status);
      // A summary that was being written is there now: the copy follows.
      if (status.state === "running") summarizing.add(status.sessionId);
      else if (summarizing.delete(status.sessionId) && status.state === "done" && status.lastError === undefined) void exportCopy(status.sessionId);
    },
    warn: (m) => console.warn(m),
  }));

let repairService: RepairService | undefined;
const repairs = () =>
  (repairService ??= new RepairService({
    root: sessionsFolder,
    store: sessionStore(),
    clock: systemClock,
    activeSessionId: () => controller.activeSessionId,
    isBusy: (id) => (transcriptionService?.isRunningFor(id) ?? false) || (summaryService?.isRunningFor(id) ?? false),
    glossary: async () => (await preferences().load())?.glossary ?? [],
    makeRepairer: async (signal) => {
      const key = await secrets().claudeKey();
      return key === undefined ? undefined : createClaudeRecordingSummarizer(key, "standard", signal);
    },
    publish: (status) => {
      noteStep("repair", status);
      if (win && !win.isDestroyed()) win.webContents.send(IPC.repairStatus, status);
    },
    warn: (m) => console.warn(m),
  }));

/** IPC is accepted only from our own window's main frame. */
function fromOurWindow(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return win !== undefined && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
}

ipcMain.handle(IPC.command, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return controller.command(raw);
});

ipcMain.on(IPC.audio, (e, raw: unknown) => {
  if (fromOurWindow(e)) controller.audio(raw);
});

ipcMain.handle(IPC.recordingChunk, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return controller.recordingChunk(raw);
});

ipcMain.handle(IPC.transcription, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return transcription().handle(raw);
});

ipcMain.handle(IPC.speakers, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  const result = await speakers().handle(raw);
  // New names read differently in the copy that was written: write it again.
  const command = SpeakersCommand.safeParse(raw);
  if (result.ok && command.success && command.data.type === "speakers.rename") void exportCopy(command.data.sessionId, true);
  return result;
});

ipcMain.handle(IPC.share, async (e, raw: unknown): Promise<ShareResult> => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  const parsed = ShareCommand.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "INPUT_INVALID", message: "" };
  const command = parsed.data;
  const record = await sessionStore().get(command.sessionId);
  if (!record) return { ok: false, code: "SESSION_NOT_FOUND", message: "" };
  try {
    if (command.type === "share.send") {
      if (record.segments.length === 0) return { ok: false, code: "TRANSCRIPT_MISSING", message: "" };
      await integrations.send(command.integrationId, record);
    }
    // Copies written by themselves are not something sent to an app.
    const sent = (await sentBook().list(command.sessionId)).filter((s) => !automatic.has(s.integrationId));
    return { ok: true, sent: sentViews(record, sent, await integrations.deliveries()) };
  } catch (err) {
    if (err instanceof NotetakerError) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
});

ipcMain.handle(IPC.import, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return imports().handle(raw);
});

ipcMain.handle(IPC.importChunk, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return imports().chunk(raw);
});

ipcMain.handle(IPC.repair, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return repairs().handle(raw);
});

ipcMain.handle(IPC.summary, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return summaries().handle(raw);
});

ipcMain.handle(IPC.attach, async (e) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return controller.attach();
});

ipcMain.handle(IPC.recording, async (e, raw: unknown): Promise<RecordingResult | PartsResult | TrimResult> => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  const parsed = RecordingCommand.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "INPUT_INVALID", message: "" };
  if (parsed.data.type === "recording.trim" || parsed.data.type === "recording.trimOptions") return trims().handle(parsed.data);
  const parts = await recordings().get(parsed.data.sessionId);
  if (parsed.data.type === "recording.parts") return { ok: true, parts: parts ?? [], trim: await recordings().trim(parsed.data.sessionId) };
  const part = parts?.[0];
  if (!part) return { ok: false, code: "RECORDING_NOT_FOUND", message: "" };
  shell.showItemInFolder(recordings().path(parsed.data.sessionId, part));
  return { ok: true };
});

ipcMain.handle(IPC.whisper, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return whisper().handle(raw);
});

ipcMain.handle(IPC.query, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return controller.query(raw);
});

const exporter = new SessionExporter({
  store: { get: (id) => sessionStore().get(id) },
  profiles,
  clock: systemClock,
  chooseFile: async (defaultName, format) => {
    const options = {
      defaultPath: join(app.getPath("documents"), defaultName),
      filters: [format === "markdown" ? { name: "Markdown", extensions: ["md"] } : { name: "JSON", extensions: ["json"] }],
    };
    const r = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    return r.canceled ? undefined : r.filePath;
  },
  writeFile: (path, contents) => writeFile(path, contents, "utf8"),
});

ipcMain.handle(IPC.export, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return exporter.handle(raw);
});

ipcMain.handle(IPC.settings, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return settings.handle(raw);
});

// Rolling notes during long silences, and integration deliveries/retries.
setInterval(() => void controller.tick(), 5_000).unref();

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 960,
    height: 720,
    title: "Notetaker",
    backgroundColor: "#111318",
    webPreferences: {
      preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The recording is watched by a timer, also while the window is hidden.
      backgroundThrottling: false,
    },
  });
  // A crashed window is loaded again; it then attaches to the running session.
  w.webContents.on("render-process-gone", (_e, details) => {
    if (quitting || details.reason === "clean-exit") return;
    console.warn(`window: ${details.reason}, loading it again`);
    setTimeout(() => {
      if (!w.isDestroyed()) w.webContents.reload();
    }, 500);
  });
  w.on("closed", () => decoder.close());
  w.on("close", (e) => {
    if (!controller.isRecording || quitting) return;
    const choice = dialog.showMessageBoxSync(w, {
      type: "warning",
      message: "A session is still being recorded.",
      detail: "Closing Notetaker stops the recording. What was recorded so far is kept.",
      buttons: ["Keep recording", "Stop and close"],
      defaultId: 0,
      cancelId: 0,
    });
    e.preventDefault();
    // Quit with the window still open, so it can hand over its last audio.
    if (choice === 1) app.quit();
  });
  // The window never navigates or opens other windows.
  w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  w.webContents.on("will-navigate", (e) => e.preventDefault());

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && devUrl) void w.loadURL(devUrl);
  else void w.loadFile(fileURLToPath(new URL("../renderer/index.html", import.meta.url)));
  return w;
}

// Has to happen before the app is ready. `stream` lets <audio> seek, but
// only for a `standard` scheme: without it, seeking ends in a read error.
protocol.registerSchemesAsPrivileged([{ scheme: RECORDING_SCHEME, privileges: { standard: true, secure: true, stream: true } }]);

void app.whenReady().then(async () => {
  protocol.handle(RECORDING_SCHEME, (request) => serveRecording(request, recordings()));
  // Choices from Settings: theme ("system" follows Windows), background shortcuts.
  const prefs = await preferences().load().catch(() => undefined);
  nativeTheme.themeSource = prefs?.theme ?? "system";
  applyBackgroundShortcuts(prefs?.backgroundShortcuts ?? false);
  // No reload keys: Ctrl+R mid-session would drop the microphone, and the
  // app's own shortcuts use Ctrl+Shift+R/P/S. Development keeps DevTools
  // and a reload on F5.
  Menu.setApplicationMenu(
    app.isPackaged
      ? null
      : Menu.buildFromTemplate([{ label: "Develop", submenu: [{ role: "toggleDevTools" }, { role: "reload", accelerator: "F5" }] }]),
  );
  // Windows shows notifications only from an app with an id.
  if (process.platform === "win32") app.setAppUserModelId(app.isPackaged ? "app.notetaker.desktop" : process.execPath);
  // Only the microphone, notifications (and, through the handler below, system audio), and only for our window.
  electronSession.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const audioOnly = permission === "media" && (details as { mediaTypes?: string[] }).mediaTypes?.every((t) => t === "audio");
    callback(wc === win?.webContents && (audioOnly === true || permission === "notifications" || (SYSTEM_AUDIO && permission === "display-capture")));
  });
  // Call audio: getDisplayMedia answered with Windows loopback audio. A
  // screen source is required by the API; the renderer stops that track.
  electronSession.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!SYSTEM_AUDIO || !win || request.frame !== win.webContents.mainFrame) return callback(null);
    void desktopCapturer
      .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => callback(sources[0] ? { video: sources[0], audio: "loopback" } : null))
      .catch(() => callback(null));
  });
  await pushConnections()
    .load()
    .catch(() => console.warn("integrations: stored connections can't be read"));
  // Where sessions are kept, before anything reads or writes one.
  await sessionsFolder.start();
  // Complete recordings that a crash cut off, before a new one can start.
  void recordings().recover();
  win = createWindow();
  exportFolder = (await preferences().load().catch(() => undefined))?.exportFolder;
  // Deliver whatever the last run left in the outbox.
  void integrations.pump();
  void startLocalApi();
});

/** The local API (rule 10): 127.0.0.1 only, pairing token, Origin allowlist. */
async function startLocalApi(): Promise<void> {
  const server = new LocalApiServer({
    host: {
      command: (raw) => controller.command(raw),
      query: (raw) => controller.query(raw),
      subscribe: (listener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
    },
    clients: clients(),
    port: LOCAL_API_PORTS,
    log: (m) => console.warn(m),
  });
  try {
    apiPort = await server.listen();
    apiServer = server;
  } catch (e) {
    if (e instanceof NotetakerError && e.code === "API_PORTS_TAKEN") apiProblem = "API_PORTS_TAKEN";
    console.warn(`local-api: not started (${e instanceof Error ? e.message : String(e)})`);
  }
}

app.on("before-quit", (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  void apiServer?.close();
  void transcriptionService?.shutdown();
  void speakerService?.shutdown();
  void summaryService?.shutdown();
  void repairService?.shutdown();
  void controller
    .shutdown(win !== undefined && !win.isDestroyed())
    .catch((err: unknown) => console.error("shutdown failed", err))
    .finally(() => {
      void (server?.stop() ?? Promise.resolve()).finally(() => app.quit());
    });
});

// The decoder's hidden window must not keep the app running.
app.on("window-all-closed", () => app.quit());
app.on("will-quit", () => globalShortcut.unregisterAll());
