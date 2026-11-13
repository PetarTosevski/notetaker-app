import type { AudioChunk, NotetakerEvent, Session, SettingsView } from "@notetaker/protocol";
import type { NotetakerErrorCode } from "@notetaker/core";

/** IPC channel names between the renderer (via preload) and main. */
export const IPC = {
  command: "notetaker:command",
  audio: "notetaker:audio",
  event: "notetaker:event",
  settings: "notetaker:settings",
} as const;

export type CommandResult =
  | { ok: true; session: Session }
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
  /** A SettingsCommand. Secrets go in; only whether they are set comes out. */
  settings(command: unknown): Promise<SettingsResult>;
  /** Returns the unsubscribe function. */
  onEvent(listener: (event: NotetakerEvent) => void): () => void;
}
