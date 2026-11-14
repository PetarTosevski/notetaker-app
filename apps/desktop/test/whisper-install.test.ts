import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { locateWhisper, modelName } from "../src/main/whisper-install.js";

const dir = join("data", "whisper");
const has = (...files: string[]) => (p: string) => files.map((f) => join(dir, f)).includes(p) || files.includes(p);

describe("modelName", () => {
  it("names a model file the way sessions record it", () => {
    expect(modelName("C:\\Users\\p\\AppData\\Roaming\\Notetaker\\whisper\\ggml-large-v3-turbo-q5_0.bin")).toBe("large-v3-turbo-q5_0");
    expect(modelName("/m/custom.bin")).toBe("custom");
  });
});

describe("locateWhisper", () => {
  it("finds the binary and the best model in the install directory", () => {
    const r = locateWhisper({ dir, platform: "win32", env: {}, exists: has("whisper-server.exe", "ggml-base.bin", "ggml-small.bin") });
    expect(r).toEqual({ found: true, binary: join(dir, "whisper-server.exe"), model: join(dir, "ggml-small.bin") });
  });

  it("uses the preferred model when it is installed, else the best one", () => {
    const exists = has("whisper-server.exe", "ggml-base.bin", "ggml-small.bin");
    expect(locateWhisper({ dir, platform: "win32", env: {}, exists, preferred: "ggml-base.bin" })).toMatchObject({ model: join(dir, "ggml-base.bin") });
    expect(locateWhisper({ dir, platform: "win32", env: {}, exists, preferred: "ggml-tiny.bin" })).toMatchObject({ model: join(dir, "ggml-small.bin") });
  });

  it("uses the platform's binary name", () => {
    const r = locateWhisper({ dir, platform: "linux", env: {}, exists: has("whisper-server", "ggml-tiny.bin") });
    expect(r).toMatchObject({ found: true, binary: join(dir, "whisper-server") });
  });

  it("prefers environment overrides", () => {
    const env = { NOTETAKER_WHISPER_BIN: "/opt/ws", NOTETAKER_WHISPER_MODEL: "/m/custom.bin" };
    const r = locateWhisper({ dir, platform: "linux", env, exists: has("/opt/ws", "/m/custom.bin") });
    expect(r).toEqual({ found: true, binary: "/opt/ws", model: "/m/custom.bin" });
  });

  it("says what is missing", () => {
    expect(locateWhisper({ dir, platform: "win32", env: {}, exists: has() })).toEqual({ found: false, dir, missing: ["binary", "model"] });
    expect(locateWhisper({ dir, platform: "win32", env: {}, exists: has("whisper-server.exe") })).toMatchObject({ missing: ["model"] });
    const badOverride = { NOTETAKER_WHISPER_MODEL: "/nope.bin" };
    expect(locateWhisper({ dir, platform: "win32", env: badOverride, exists: has("whisper-server.exe") })).toMatchObject({ missing: ["model"] });
  });
});
