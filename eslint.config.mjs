// Lint rules: see docs/best-practices.md. Each block names the rule it enforces.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/out/**", "coverage/**", ".beads/**", ".omc/**", ".claude/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // T1: typed rules that catch real bugs (from dualityheart CH2 / Matière).
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      // async methods that satisfy a Promise-returning interface are fine.
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      // C4: engine code is deterministic; time comes from the injected Clock.
      "no-restricted-properties": [
        "error",
        { object: "Date", property: "now", message: "Use the injected Clock (ports.ts)." },
      ],
    },
  },
  {
    // A1: protocol is the stable contract; it depends on zod only.
    files: ["packages/protocol/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ regex: "^(?!zod$)[^.]", message: "@notetaker/protocol may import only zod." }] },
      ],
    },
  },
  {
    // A1: core is framework-free so the desktop app, tests and future hosts share it.
    files: ["packages/core/src/**/*.ts"],
    ignores: ["packages/core/src/testing/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["electron", "electron/*"], message: "Core must not depend on Electron (A1)." },
            { group: ["react", "react-dom", "react/*"], message: "Core must not depend on React (A1)." },
            { group: ["vitest", "vitest/*"], message: "Test helpers live in src/testing only." },
          ],
        },
      ],
    },
  },
  {
    // The composition roots may read the real clock.
    files: ["packages/core/src/ports.ts", "**/test/**", "**/*.config.*"],
    rules: { "no-restricted-properties": "off" },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...tseslint.configs.disableTypeChecked,
  },
);
