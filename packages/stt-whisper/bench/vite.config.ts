import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

/** Bundles bench/replay.ts into one Node script with no dependencies, so it
 *  also runs with Windows Node against a Windows whisper-server. Plain
 *  object: this package doesn't depend on vite; the desktop app's runs it. */
export default {
  build: {
    ssr: true,
    outDir: fileURLToPath(new URL("dist", import.meta.url)),
    emptyOutDir: true,
    target: "node22",
    rollupOptions: {
      input: fileURLToPath(new URL("replay.ts", import.meta.url)),
      output: { entryFileNames: "replay.mjs", format: "es" },
      external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
    },
  },
  ssr: { noExternal: true },
};
