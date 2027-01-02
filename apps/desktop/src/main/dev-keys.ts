import { z } from "zod";

/** Keys for development builds, used when none is stored: WSL and CI have
 *  no OS keychain, so safeStorage can't keep one there. */
export interface DevKeys {
  claudeKey?: string;
  sonioxKey?: string;
}

/** The file's place under the home folder: outside the repo, so it is never
 *  committed, and outside userData, so a throwaway data folder can't lose it. */
export const DEV_KEYS_FILE = [".config", "notetaker-dev.env"] as const;

/** Something a header can carry, on one line. */
const Key = z.string().regex(/^[\x21-\x7e]{1,500}$/);
const NAMES = { ANTHROPIC_API_KEY: "claudeKey", SONIOX_API_KEY: "sonioxKey" } as const;

/**
 * Reads the development keys from the environment and from the text of the
 * dev file (`NAME=value` lines; `#` starts a comment; quotes around the
 * value are dropped). The environment wins. Anything else in the file, and
 * a value that can't be a key, is ignored: the values are never reported.
 */
export function devKeys(env: Readonly<Record<string, string | undefined>>, file: string | undefined, warn: (message: string) => void = () => undefined): DevKeys {
  const found: Record<string, string> = {};
  for (const line of (file ?? "").split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || !(match[1]! in NAMES)) continue;
    const value = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
    if (value !== "") found[match[1]!] = value;
  }
  const keys: DevKeys = {};
  for (const [name, field] of Object.entries(NAMES) as [keyof typeof NAMES, keyof DevKeys][]) {
    const value = env[name] || found[name];
    if (value === undefined) continue;
    if (Key.safeParse(value).success) keys[field] = value;
    else warn(`dev keys: ${name} is not a key on one line; ignored`);
  }
  return keys;
}
