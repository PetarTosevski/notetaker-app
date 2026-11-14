import { join } from "node:path";

/** Models we look for, best first. Multilingual models only: the session
 *  language list may include any Whisper language. */
export const MODEL_PREFERENCE = [
  "ggml-large-v3-turbo-q5_0.bin",
  "ggml-large-v3-turbo.bin",
  "ggml-small.bin",
  "ggml-base.bin",
  "ggml-tiny.bin",
] as const;

/** "ggml-large-v3-turbo-q5_0.bin" → "large-v3-turbo-q5_0": what a session
 *  records as its speech model when the label isn't known. */
export function modelName(path: string): string {
  const file = path.split(/[\\/]/).at(-1) ?? path;
  return file.replace(/^ggml-/, "").replace(/\.bin$/, "");
}

export type WhisperInstall =
  | { found: true; binary: string; model: string }
  | { found: false; dir: string; missing: ("binary" | "model")[] };

export interface LocateOptions {
  /** <userData>/whisper is the default install directory. */
  dir: string;
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  exists: (path: string) => boolean;
  /** Model file the user selected; used when it is present. */
  preferred?: string | undefined;
}

/**
 * Finds whisper-server and a model: the preferred one when it is present,
 * else the best one installed. NOTETAKER_WHISPER_BIN and
 * NOTETAKER_WHISPER_MODEL override the install directory (development).
 */
export function locateWhisper({ dir, platform, env, exists, preferred }: LocateOptions): WhisperInstall {
  const binary = env.NOTETAKER_WHISPER_BIN ?? join(dir, platform === "win32" ? "whisper-server.exe" : "whisper-server");
  const candidates = [...(preferred !== undefined ? [preferred] : []), ...MODEL_PREFERENCE].map((m) => join(dir, m));
  const model = env.NOTETAKER_WHISPER_MODEL ?? candidates.find(exists);

  const missing: ("binary" | "model")[] = [];
  if (!exists(binary)) missing.push("binary");
  if (model === undefined || !exists(model)) missing.push("model");
  if (missing.length > 0 || model === undefined) return { found: false, dir, missing };
  return { found: true, binary, model };
}
