/**
 * Runs sherpa-onnx in an Electron utility process: finding voices blocks its
 * thread for minutes. Arguments: the folder with the native packages, the
 * two models, the number of threads.
 */
import { createRequire } from "node:module";
import { constants, setPriority } from "node:os";
import { join } from "node:path";
import { makeSherpaAnalyzer, WorkerRequest, type Sherpa, type WorkerReply } from "@notetaker/diarize-sherpa";

const [nativeDir, segmentation, embedding, threads] = process.argv.slice(2) as [string, string, string, string];
try {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
} catch {
  // it only runs at normal priority then
}

let analyze: ReturnType<typeof makeSherpaAnalyzer> | undefined;
process.parentPort.on("message", (event: { data: unknown }) => {
  const { id, samples } = WorkerRequest.parse(event.data);
  let reply: WorkerReply;
  try {
    analyze ??= makeSherpaAnalyzer(createRequire(join(nativeDir, "sherpa-onnx-node", "package.json"))("./sherpa-onnx.js") as Sherpa, { segmentation, embedding }, Number(threads));
    reply = { id, result: analyze(samples) };
  } catch (e) {
    reply = { id, error: e instanceof Error ? e.message : String(e) };
  }
  process.parentPort.postMessage(reply);
});
