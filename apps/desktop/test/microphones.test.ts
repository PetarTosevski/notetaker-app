import { describe, expect, it } from "vitest";
import type { MicrophoneChoice } from "@notetaker/protocol";
import { findMicrophone, openChosenMicrophone } from "../src/renderer/microphones.js";

const TABLE: MicrophoneChoice = { deviceId: "mic-table", label: "Table mic" };
const HEADSET: MicrophoneChoice = { deviceId: "mic-head", label: "Headset" };

/** A browser with these microphones; `refuse` makes opening that id fail. */
function access(devices: MicrophoneChoice[] | "unlistable", refuse?: { deviceId: string; name: string }) {
  const opened: (string | undefined)[] = [];
  return {
    opened,
    list: async () => {
      if (devices === "unlistable") throw new Error("no devices");
      return devices;
    },
    open: async (deviceId?: string) => {
      opened.push(deviceId);
      if (refuse && deviceId === refuse.deviceId) throw new DOMException("refused", refuse.name);
      return deviceId ?? "default";
    },
  };
}

describe("findMicrophone", () => {
  it("finds the same id, then the same name, and nothing for a microphone that is gone", () => {
    expect(findMicrophone([TABLE, HEADSET], HEADSET)).toBe(HEADSET);
    expect(findMicrophone([TABLE, HEADSET], { deviceId: "old", label: "Headset" })).toBe(HEADSET);
    expect(findMicrophone([TABLE], HEADSET)).toBeUndefined();
    // Two microphones without a name are not the same one.
    expect(findMicrophone([{ deviceId: "a", label: "" }], { deviceId: "b", label: "" })).toBeUndefined();
  });
});

describe("openChosenMicrophone", () => {
  it("opens the default when none was chosen, without listing anything", async () => {
    const a = access("unlistable");
    expect(await openChosenMicrophone(a, null)).toEqual({ stream: "default" });
    expect(await openChosenMicrophone(a, undefined)).toEqual({ stream: "default" });
    expect(a.opened).toEqual([undefined, undefined]);
  });

  it("opens the chosen microphone when it is connected", async () => {
    const a = access([TABLE, HEADSET]);
    expect(await openChosenMicrophone(a, HEADSET)).toEqual({ stream: "mic-head" });
    expect(a.opened).toEqual(["mic-head"]);
  });

  it("records with the default when the chosen one is missing, and says which one that was", async () => {
    const a = access([TABLE]);
    expect(await openChosenMicrophone(a, HEADSET)).toEqual({ stream: "default", missing: HEADSET });
    expect(a.opened).toEqual([undefined]);
    // Also when the devices can't be listed at all.
    expect(await openChosenMicrophone(access("unlistable"), HEADSET)).toEqual({ stream: "default", missing: HEADSET });
  });

  it("falls back as well when the microphone goes away between listing and opening", async () => {
    const a = access([HEADSET], { deviceId: "mic-head", name: "OverconstrainedError" });
    expect(await openChosenMicrophone(a, HEADSET)).toEqual({ stream: "default", missing: HEADSET });
    expect(a.opened).toEqual(["mic-head", undefined]);
  });

  it("doesn't hide a microphone that is there but refused", async () => {
    const a = access([HEADSET], { deviceId: "mic-head", name: "NotAllowedError" });
    await expect(openChosenMicrophone(a, HEADSET)).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(a.opened).toEqual(["mic-head"]);
  });
});
