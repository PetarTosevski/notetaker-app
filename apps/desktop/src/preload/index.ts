import { contextBridge, ipcRenderer } from "electron";
import type { NotetakerEvent, RepairStatus, SessionRecord, SpeakersStatus, SummaryStatus, TranscriptionStatus, WhisperStatus } from "@notetaker/protocol";
import type { ShortcutAction } from "../shared/shortcuts.js";
import { IPC, type CommandResult, type ExportResult, type NotetakerBridge, type PartsResult, type QueryResult, type RecordingResult, type RepairResult, type SettingsResult, type ShareResult, type SpeakersResult, type SummaryResult, type TranscriptionResult, type TrimResult, type WhisperResult } from "../shared/bridge.js";

const bridge: NotetakerBridge = {
  command: (command) => ipcRenderer.invoke(IPC.command, command) as Promise<CommandResult>,
  pushAudio: (chunk) => ipcRenderer.send(IPC.audio, chunk),
  pushRecording: (chunk) => ipcRenderer.invoke(IPC.recordingChunk, chunk) as Promise<RecordingResult>,
  recordingParts: (sessionId) => ipcRenderer.invoke(IPC.recording, { type: "recording.parts", sessionId }) as Promise<PartsResult>,
  trimOptions: (sessionId) => ipcRenderer.invoke(IPC.recording, { type: "recording.trimOptions", sessionId }) as Promise<TrimResult>,
  setTrim: (sessionId, trim) => ipcRenderer.invoke(IPC.recording, { type: "recording.trim", sessionId, trim }) as Promise<TrimResult>,
  share: (command) => ipcRenderer.invoke(IPC.share, command) as Promise<ShareResult>,
  import: (command) => ipcRenderer.invoke(IPC.import, command) as Promise<CommandResult>,
  pushImport: (chunk) => ipcRenderer.invoke(IPC.importChunk, chunk) as Promise<RecordingResult>,
  attach: () => ipcRenderer.invoke(IPC.attach) as Promise<SessionRecord | undefined>,
  recording: (command) => ipcRenderer.invoke(IPC.recording, command) as Promise<RecordingResult>,
  query: (query) => ipcRenderer.invoke(IPC.query, query) as Promise<QueryResult>,
  settings: (command) => ipcRenderer.invoke(IPC.settings, command) as Promise<SettingsResult>,
  whisper: (command) => ipcRenderer.invoke(IPC.whisper, command) as Promise<WhisperResult>,
  exportSession: (request) => ipcRenderer.invoke(IPC.export, request) as Promise<ExportResult>,
  onWhisperStatus: (listener) => {
    const handler = (_: unknown, status: WhisperStatus) => listener(status);
    ipcRenderer.on(IPC.whisperStatus, handler);
    return () => void ipcRenderer.removeListener(IPC.whisperStatus, handler);
  },
  transcription: (command) => ipcRenderer.invoke(IPC.transcription, command) as Promise<TranscriptionResult>,
  onTranscription: (listener) => {
    const handler = (_: unknown, status: TranscriptionStatus) => listener(status);
    ipcRenderer.on(IPC.transcriptionStatus, handler);
    return () => void ipcRenderer.removeListener(IPC.transcriptionStatus, handler);
  },
  speakers: (command) => ipcRenderer.invoke(IPC.speakers, command) as Promise<SpeakersResult>,
  onSpeakers: (listener) => {
    const handler = (_: unknown, status: SpeakersStatus) => listener(status);
    ipcRenderer.on(IPC.speakersStatus, handler);
    return () => void ipcRenderer.removeListener(IPC.speakersStatus, handler);
  },
  repair: (command) => ipcRenderer.invoke(IPC.repair, command) as Promise<RepairResult>,
  onRepair: (listener) => {
    const handler = (_: unknown, status: RepairStatus) => listener(status);
    ipcRenderer.on(IPC.repairStatus, handler);
    return () => void ipcRenderer.removeListener(IPC.repairStatus, handler);
  },
  summary: (command) => ipcRenderer.invoke(IPC.summary, command) as Promise<SummaryResult>,
  onSummary: (listener) => {
    const handler = (_: unknown, status: SummaryStatus) => listener(status);
    ipcRenderer.on(IPC.summaryStatus, handler);
    return () => void ipcRenderer.removeListener(IPC.summaryStatus, handler);
  },
  onShortcut: (listener) => {
    const handler = (_: unknown, action: ShortcutAction) => listener(action);
    ipcRenderer.on(IPC.shortcut, handler);
    return () => void ipcRenderer.removeListener(IPC.shortcut, handler);
  },
  onEvent: (listener) => {
    const handler = (_: unknown, event: NotetakerEvent) => listener(event);
    ipcRenderer.on(IPC.event, handler);
    return () => void ipcRenderer.removeListener(IPC.event, handler);
  },
};

contextBridge.exposeInMainWorld("notetaker", bridge);
