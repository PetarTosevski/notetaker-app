/**
 * Composition root of the desktop app (rule 2): wires the real clock, ids,
 * whisper-server and the controller, and owns the window and IPC.
 */
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, safeStorage, session as electronSession, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { builtInProfiles, NotetakerError, ProfileRegistry, randomIds, systemClock } from "@notetaker/core";
import { WhisperEngine, WhisperServerClient, WhisperServerProcess } from "@notetaker/stt-whisper";
import { createClaudeSummarizer } from "@notetaker/summarizer-claude";
import { IPC } from "../shared/bridge.js";
import { DesktopController } from "./controller.js";
import { FileSessionStore } from "./file-session-store.js";
import { SecretStore } from "./secrets.js";
import { SettingsService } from "./settings.js";
import { locateWhisper } from "./whisper-install.js";

let win: BrowserWindow | undefined;
let server: WhisperServerProcess | undefined;

const profiles = new ProfileRegistry(builtInProfiles);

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
    app.isPackaged ? undefined : process.env.ANTHROPIC_API_KEY,
  );
  return secretStore;
}
let fileStore: FileSessionStore | undefined;
function sessionStore(): FileSessionStore {
  fileStore ??= new FileSessionStore(join(app.getPath("userData"), "sessions"), (m) => console.warn(m));
  return fileStore;
}

const settings = { handle: (raw: unknown) => new SettingsService(secrets(), profiles).handle(raw) };

const controller = new DesktopController({
  profiles,
  // Created before app.ready, but only touched by commands after it.
  store: {
    putSession: (s) => sessionStore().putSession(s),
    appendSegment: (s) => sessionStore().appendSegment(s),
    putNotes: (n) => sessionStore().putNotes(n),
    putSummary: (s) => sessionStore().putSummary(s),
    list: (n) => sessionStore().list(n),
    get: (id) => sessionStore().get(id),
  },
  makeSummarizer: async () => {
    const key = await secrets().claudeKey();
    return key === undefined ? undefined : createClaudeSummarizer(key);
  },
  clock: systemClock,
  ids: randomIds,
  emit: (event) => {
    if (win && !win.isDestroyed()) win.webContents.send(IPC.event, event);
  },
  makeEngine: async () => {
    const install = locateWhisper({
      dir: join(app.getPath("userData"), "whisper"),
      platform: process.platform,
      env: process.env,
      exists: existsSync,
    });
    if (!install.found) {
      console.warn(`whisper: missing ${install.missing.join(" and ")} in ${install.dir}`);
      throw new NotetakerError("STT_ENGINE_MISSING");
    }
    server ??= new WhisperServerProcess({ binary: install.binary, model: install.model });
    await server.start();
    return new WhisperEngine(new WhisperServerClient({ baseUrl: server.baseUrl }), { interimMs: 1000 });
  },
});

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

ipcMain.handle(IPC.query, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return controller.query(raw);
});

ipcMain.handle(IPC.settings, async (e, raw: unknown) => {
  if (!fromOurWindow(e)) throw new Error("IPC from an unknown sender");
  return settings.handle(raw);
});

// Rolling notes also run during long silences.
setInterval(() => void controller.tick(), 15_000).unref();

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
    },
  });
  // The window never navigates or opens other windows.
  w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  w.webContents.on("will-navigate", (e) => e.preventDefault());

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && devUrl) void w.loadURL(devUrl);
  else void w.loadFile(fileURLToPath(new URL("../renderer/index.html", import.meta.url)));
  return w;
}

void app.whenReady().then(() => {
  // Only the microphone, and only for our window.
  electronSession.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const audioOnly = permission === "media" && (details as { mediaTypes?: string[] }).mediaTypes?.every((t) => t === "audio");
    callback(wc === win?.webContents && audioOnly === true);
  });
  win = createWindow();
});

let quitting = false;
app.on("before-quit", (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  void controller
    .shutdown()
    .catch((err: unknown) => console.error("shutdown failed", err))
    .finally(() => {
      void (server?.stop() ?? Promise.resolve()).finally(() => app.quit());
    });
});

app.on("window-all-closed", () => app.quit());
