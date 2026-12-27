import { cpSync, existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

const here = dirname(fileURLToPath(import.meta.url));

/** sherpa-onnx has native code, which can't be bundled: its wrapper and the
 *  binaries installed for each system are copied to out/native. */
function copySherpa() {
  return {
    name: "copy-sherpa-onnx",
    closeBundle() {
      const from = createRequire(join(here, "../../packages/diarize-sherpa/package.json"));
      const wrapper = dirname(realpathSync(from.resolve("sherpa-onnx-node/package.json")));
      const out = join(here, "out/native");
      rmSync(out, { recursive: true, force: true });
      cpSync(wrapper, join(out, "sherpa-onnx-node"), { recursive: true, dereference: true });
      const siblings = dirname(wrapper);
      const binaries = existsSync(siblings) ? readdirSync(siblings).filter((n) => /^sherpa-onnx-(win|linux|darwin)-(x64|arm64)$/.test(n)) : [];
      for (const name of binaries) cpSync(realpathSync(join(siblings, name)), join(out, name), { recursive: true, dereference: true });
    },
  };
}

// Everything main needs is bundled (only electron and Node built-ins stay
// external, and sherpa-onnx, above), so the packaged app ships no
// node_modules: electron-builder then never has to walk pnpm's symlinked
// install.
export default defineConfig({
  main: {
    plugins: [copySherpa()],
    build: {
      externalizeDeps: false,
      rollupOptions: { input: { index: join(here, "src/main/index.ts"), "voice-worker": join(here, "src/worker/voice-worker.ts"), "openvino-worker": join(here, "src/worker/openvino-worker.ts") } },
    },
  },
  preload: {
    // A sandboxed preload must be one CommonJS file (rule S1: sandbox: true).
    build: {
      externalizeDeps: false,
      rollupOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } },
    },
  },
  renderer: {
    plugins: [react()],
  },
});
