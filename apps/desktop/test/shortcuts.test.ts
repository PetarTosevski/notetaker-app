import { describe, expect, it } from "vitest";
import { keysFor, shortcutFor } from "../src/shared/shortcuts.js";

const key = (code: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({
  code,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe("shortcutFor", () => {
  it("maps Ctrl+Shift+R/P/S and End to their actions", () => {
    expect(shortcutFor(key("KeyR", { ctrlKey: true, shiftKey: true }))).toBe("start");
    expect(shortcutFor(key("KeyP", { ctrlKey: true, shiftKey: true }))).toBe("pause-resume");
    expect(shortcutFor(key("KeyS", { metaKey: true, shiftKey: true }))).toBe("stop");
    expect(shortcutFor(key("End"))).toBe("jump-to-live");
  });

  it("ignores other modifiers and plain letters", () => {
    expect(shortcutFor(key("KeyR"))).toBeUndefined();
    expect(shortcutFor(key("KeyR", { ctrlKey: true }))).toBeUndefined();
    // AltGr arrives as Ctrl+Alt on Windows: never a shortcut.
    expect(shortcutFor(key("KeyS", { ctrlKey: true, shiftKey: true, altKey: true }))).toBeUndefined();
    expect(shortcutFor(key("End", { shiftKey: true }))).toBeUndefined();
  });

  it("labels each action", () => {
    expect(keysFor("pause-resume")).toBe("Ctrl+Shift+P");
  });
});
