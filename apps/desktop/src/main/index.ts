/**
 * Composition root of the desktop app (rule 2): wires the real clock, ids,
 * whisper-server and the controller, and owns the window and IPC.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, session as electronSession, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { NotetakerError, randomIds, systemClock } from "@notetaker/core";
import { WhisperEngine, WhisperServerClient, WhisperServerProcess } from "@notetaker/stt-whisper";
import { IPC } from "../shared/bridge.js";
import { DesktopController } from "./controller.js";
import { locateWhisper } from "./whisper-install.js";

let win: BrowserWindow | undefined;
let server: WhisperServerProcess | undefined;

const controller = new DesktopController({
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
