import type { MicrophoneChoice } from "@notetaker/protocol";
import { micErrorCode } from "./errors.js";

/** What opening the chosen microphone needs from the browser. */
export interface MicrophoneAccess<Stream> {
  /** The microphones connected now. */
  list(): Promise<MicrophoneChoice[]>;
  /** Opens that microphone; without an id, the computer's default. */
  open(deviceId?: string): Promise<Stream>;
}

/**
 * The connected microphone a saved choice stands for: the same id, or the
 * same name when the id changed (ids are made anew when the app's data is
 * cleared). Undefined when it isn't connected.
 */
export function findMicrophone(devices: readonly MicrophoneChoice[], choice: MicrophoneChoice): MicrophoneChoice | undefined {
  return devices.find((d) => d.deviceId === choice.deviceId) ?? (choice.label === "" ? undefined : devices.find((d) => d.label === choice.label));
}

/**
 * Opens the chosen microphone. When it isn't there (unplugged, or it went
 * away between listing and opening), the recording is made with the
 * computer's default instead, and `missing` is the choice that wasn't
 * used, to be said on screen. Any other failure is the caller's.
 */
export async function openChosenMicrophone<Stream>(access: MicrophoneAccess<Stream>, choice: MicrophoneChoice | null | undefined): Promise<{ stream: Stream; missing?: MicrophoneChoice }> {
  if (!choice) return { stream: await access.open() };
  const found = findMicrophone(await access.list().catch(() => []), choice);
  if (found) {
    try {
      return { stream: await access.open(found.deviceId) };
    } catch (e) {
      if (micErrorCode(e) !== "MIC_NOT_FOUND") throw e;
    }
  }
  return { stream: await access.open(), missing: choice };
}
