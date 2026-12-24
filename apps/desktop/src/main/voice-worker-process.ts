import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { utilityProcess } from "electron";
import { NotetakerError, type VoiceAnalyzer } from "@notetaker/core";
import { SherpaVoiceAnalyzer } from "@notetaker/diarize-sherpa";
import { SPEAKER_MODELS } from "./speaker-models.js";

/** Native code can't be loaded from inside the installer's asar archive. */
const NATIVE = fileURLToPath(new URL("../native", import.meta.url)).replace("app.asar", "app.asar.unpacked");

/** Starts the voice worker (worker/voice-worker.ts). */
export function openVoiceWorker(modelsDir: string, threads: number): { analyzer: VoiceAnalyzer; close(): void } {
  const platform = `${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
  if (!existsSync(join(NATIVE, `sherpa-onnx-${platform}`))) throw new NotetakerError("SPEAKERS_UNSUPPORTED");
  const child = utilityProcess.fork(
    fileURLToPath(new URL("./voice-worker.js", import.meta.url)),
    [NATIVE, join(modelsDir, SPEAKER_MODELS.segmentation.file), join(modelsDir, SPEAKER_MODELS.embedding.file), String(threads)],
    { serviceName: "Notetaker voices", stdio: "ignore" },
  );
  const analyzer = new SherpaVoiceAnalyzer({
    post: (request) => child.postMessage(request),
    onMessage: (listener) => child.on("message", listener),
    onExit: (listener) => child.on("exit", listener),
    kill: () => void child.kill(),
  });
  return { analyzer, close: () => analyzer.close() };
}
