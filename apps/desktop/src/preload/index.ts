import { contextBridge, ipcRenderer } from "electron";
import type { NotetakerEvent } from "@notetaker/protocol";
import { IPC, type CommandResult, type NotetakerBridge, type SettingsResult } from "../shared/bridge.js";

const bridge: NotetakerBridge = {
  command: (command) => ipcRenderer.invoke(IPC.command, command) as Promise<CommandResult>,
  pushAudio: (chunk) => ipcRenderer.send(IPC.audio, chunk),
  settings: (command) => ipcRenderer.invoke(IPC.settings, command) as Promise<SettingsResult>,
  onEvent: (listener) => {
    const handler = (_: unknown, event: NotetakerEvent) => listener(event);
    ipcRenderer.on(IPC.event, handler);
    return () => void ipcRenderer.removeListener(IPC.event, handler);
  },
};

contextBridge.exposeInMainWorld("notetaker", bridge);
