import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

// Workspace packages export TypeScript source, so they are bundled rather
// than loaded from node_modules at runtime.
const workspace = ["@notetaker/core", "@notetaker/protocol", "@notetaker/stt-whisper", "@notetaker/summarizer-claude", "@notetaker/local-api"];

export default defineConfig({
  main: {
    build: { externalizeDeps: { exclude: workspace } },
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
