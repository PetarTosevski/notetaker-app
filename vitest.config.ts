import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/test/**/*.test.ts"],
    // `pnpm test:coverage`: thresholds keep the engine's pure logic tested
    // (rule Q5). Raise them as coverage grows, never lower them.
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["**/testing/**", "**/index.ts"],
      reporter: ["text-summary", "html"],
      reportsDirectory: "coverage",
      thresholds: { lines: 90, branches: 85, functions: 90, statements: 90 },
    },
  },
});
