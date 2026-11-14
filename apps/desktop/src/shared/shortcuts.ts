/** Keyboard shortcuts, shared by main (background shortcuts) and the
 *  renderer (in-window keys and labels). */
export type ShortcutAction = "start" | "pause-resume" | "stop" | "jump-to-live";

export interface Shortcut {
  action: ShortcutAction;
  label: string;
  /** Shown to people. */
  keys: string;
  /** Electron accelerator for the background shortcut; none = window only. */
  accelerator?: string;
  /** In-window match: KeyboardEvent.code plus modifiers. */
  code: string;
  ctrlShift: boolean;
}

export const SHORTCUTS: readonly Shortcut[] = [
  { action: "start", label: "Start listening", keys: "Ctrl+Shift+R", accelerator: "CommandOrControl+Shift+R", code: "KeyR", ctrlShift: true },
  { action: "pause-resume", label: "Pause or resume", keys: "Ctrl+Shift+P", accelerator: "CommandOrControl+Shift+P", code: "KeyP", ctrlShift: true },
  { action: "stop", label: "Stop and write summary", keys: "Ctrl+Shift+S", accelerator: "CommandOrControl+Shift+S", code: "KeyS", ctrlShift: true },
  { action: "jump-to-live", label: "Jump to live transcript", keys: "End", code: "End", ctrlShift: false },
];

/** The action a key press in the window triggers, if any. Uses the
 *  physical key (code), so it works on Cyrillic and other layouts. */
export function shortcutFor(e: { code: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }): ShortcutAction | undefined {
  if (e.altKey) return undefined;
  const ctrlShift = (e.ctrlKey || e.metaKey) && e.shiftKey;
  const plain = !e.ctrlKey && !e.metaKey && !e.shiftKey;
  return SHORTCUTS.find((s) => s.code === e.code && (s.ctrlShift ? ctrlShift : plain))?.action;
}

export function keysFor(action: ShortcutAction): string {
  return SHORTCUTS.find((s) => s.action === action)?.keys ?? "";
}
