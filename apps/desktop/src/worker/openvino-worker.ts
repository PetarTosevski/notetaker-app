/**
 * Runs OpenVINO GenAI in an Electron utility process: native code and the
 * graphics driver stay out of the app. Arguments: the folder with
 * openvino-genai-node, the model, the device, the folder for compiled programs.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { openPipeline, OpenVinoRequest, type Listen, type OpenVinoGenAi, type OpenVinoReply } from "@notetaker/stt-openvino";

const [runtime, model, device, cacheDir] = process.argv.slice(2) as [string, string, string, string];

let listen: Promise<Listen> | undefined;
/** Loads on the first message, so a failure is an answer, not a crash. */
const pipeline = () => (listen ??= (async () => openPipeline(createRequire(join(runtime, "package.json"))("openvino-genai-node") as OpenVinoGenAi, { model, device, cacheDir }))());

process.parentPort.on("message", (event: { data: unknown }) => {
  const { id, samples, language, prompt } = OpenVinoRequest.parse(event.data);
  const reply = (message: OpenVinoReply) => process.parentPort.postMessage(message);
  pipeline()
    .then((hear) => hear(samples, language, prompt))
    .then(
      (result) => reply({ id, result }),
      (e: unknown) => reply({ id, error: e instanceof Error ? e.message : String(e) }),
    );
});
