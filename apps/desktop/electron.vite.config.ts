import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

// Everything main needs is bundled (only electron and Node built-ins stay
// external), so the packaged app ships no node_modules: electron-builder
// then never has to walk pnpm's symlinked install.
export default defineConfig({
  main: {
    build: { externalizeDeps: false },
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
