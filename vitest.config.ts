import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/test/**/*.test.ts", "apps/*/test/**/*.test.{ts,tsx}"],
    // `pnpm test:coverage`: thresholds keep the engine's pure logic tested
    // (rule Q5). Raise them as coverage grows, never lower them.
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts", "packages/integrations/*/src/**/*.ts", "apps/*/src/**/*.ts"],
      // Entry points and browser-only glue (getUserMedia, AudioWorklet, MediaRecorder) are
      // exercised by running the app, not by unit tests.
      exclude: ["**/testing/**", "**/index.ts", "**/*.d.ts", "apps/desktop/src/renderer/audio/mic.ts", "apps/desktop/src/renderer/audio/capture.ts", "apps/desktop/src/renderer/audio/import-file.ts", "apps/desktop/src/main/audio-decoder.ts", "apps/desktop/src/main/voice-worker-process.ts", "apps/desktop/src/main/openvino-worker-process.ts", "apps/desktop/src/worker/**"],
      reporter: ["text-summary", "html"],
      reportsDirectory: "coverage",
      thresholds: { lines: 90, branches: 85, functions: 90, statements: 90 },
    },
  },
});
