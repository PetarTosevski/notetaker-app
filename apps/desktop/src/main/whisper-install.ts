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

/** Models for finished recordings, best first; these may be slower than
 *  real time. A model with `languages` is a fine-tune: it is used only when
 *  the first language asked for is one of them, and then only in that one. */
export const BATCH_MODELS: readonly { file: string; languages?: readonly string[]; gpu?: string }[] = [
  { file: "ggml-buzzasr-mk-large-v3-q8_0.bin", languages: ["mk"], gpu: "buzzasr-mk-int8" },
  { file: "ggml-buzzasr-mk-large-v3-q5_0.bin", languages: ["mk"], gpu: "buzzasr-mk-int8" },
  { file: "ggml-buzzasr-mk-large-v3.bin", languages: ["mk"], gpu: "buzzasr-mk-int8" },
  ...MODEL_PREFERENCE.map((file) => ({ file })),
];

export interface BatchInstall {
  binary: string;
  model: string;
  /** What to ask the model for. */
  languages: readonly string[];
  /** The same model for the Intel GPU, when it is installed too. */
  gpu?: GpuInstall;
}

/** OpenVINO's runtime and a model converted for it. */
export interface GpuInstall {
  /** Folder whose node_modules has openvino-genai-node. */
  runtime: string;
  model: string;
  cacheDir: string;
}

/** <whisper>/openvino: node_modules, the model's folder, and a cache. */
function locateGpu({ dir, exists }: Pick<LocateOptions, "dir" | "exists">, model: string): GpuInstall | undefined {
  const runtime = join(dir, "openvino");
  const install = { runtime, model: join(runtime, model), cacheDir: join(runtime, "cache") };
  const needed = [join(runtime, "node_modules", "openvino-genai-node", "package.json"), join(install.model, "openvino_encoder_model.bin"), join(install.model, "openvino_decoder_model.bin")];
  return needed.every(exists) ? install : undefined;
}

/** What a transcript records as its model. The GPU's has its own name: the
 *  two don't hear the same, so a job begun on one isn't continued on the other. */
export function batchModelName(install: BatchInstall): string {
  return install.gpu ? `${modelName(install.gpu.model)}-gpu` : modelName(install.model);
}

/** whisper-server and the best installed model for a recording. */
export function locateBatchWhisper({ dir, platform, env, exists }: Omit<LocateOptions, "preferred">, languages: readonly string[]): BatchInstall | undefined {
  const binary = env.NOTETAKER_WHISPER_BIN ?? join(dir, platform === "win32" ? "whisper-server.exe" : "whisper-server");
  if (!exists(binary)) return undefined;
  if (env.NOTETAKER_WHISPER_MODEL !== undefined) return { binary, model: env.NOTETAKER_WHISPER_MODEL, languages };
  const first = languages[0];
  for (const m of BATCH_MODELS) {
    if (m.languages && (first === undefined || !m.languages.includes(first))) continue;
    const model = join(dir, m.file);
    if (!exists(model)) continue;
    const gpu = m.gpu !== undefined ? locateGpu({ dir, exists }, m.gpu) : undefined;
    return { binary, model, languages: m.languages && first !== undefined ? [first] : languages, ...(gpu && { gpu }) };
  }
  return undefined;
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
