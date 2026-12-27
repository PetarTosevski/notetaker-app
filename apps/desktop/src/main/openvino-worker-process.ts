import { fileURLToPath } from "node:url";
import { utilityProcess } from "electron";
import { OpenVinoTranscriber } from "@notetaker/stt-openvino";
import type { OpenTranscriber } from "@notetaker/stt-whisper";
import type { GpuInstall } from "./whisper-install.js";

/** Starts the OpenVINO worker (worker/openvino-worker.ts). */
export function openOpenVinoWorker(install: GpuInstall, timeoutMs: number): OpenTranscriber {
  const child = utilityProcess.fork(
    fileURLToPath(new URL("./openvino-worker.js", import.meta.url)),
    [install.runtime, install.model, "GPU", install.cacheDir],
    { serviceName: "Notetaker transcription", stdio: "ignore" },
  );
  const transcriber = new OpenVinoTranscriber(
    {
      post: (request) => child.postMessage(request),
      onMessage: (listener) => child.on("message", listener),
      onExit: (listener) => child.on("exit", listener),
      kill: () => void child.kill(),
    },
    timeoutMs,
  );
  return { transcriber, close: () => transcriber.close() };
}
