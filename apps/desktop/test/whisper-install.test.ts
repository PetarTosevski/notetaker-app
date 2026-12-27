import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { batchModelName, locateBatchWhisper, locateWhisper, modelName } from "../src/main/whisper-install.js";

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

describe("locateBatchWhisper", () => {
  const find = (files: string[], languages: string[]) =>
    locateBatchWhisper({ dir: "/w", platform: "linux", env: {}, exists: (p) => ["/w/whisper-server", ...files.map((f) => `/w/${f}`)].includes(p) }, languages);
  const mk = "ggml-buzzasr-mk-large-v3-q8_0.bin";

  it("uses the Macedonian fine-tune only for Macedonian, and only in it", () => {
    expect(find([mk, "ggml-base.bin"], ["mk", "en"])).toMatchObject({ model: `/w/${mk}`, languages: ["mk"] });
    expect(find([mk, "ggml-base.bin"], ["en", "mk"])).toMatchObject({ model: "/w/ggml-base.bin", languages: ["en", "mk"] });
    expect(find([mk, "ggml-base.bin"], [])).toMatchObject({ model: "/w/ggml-base.bin", languages: [] });
    expect(find([mk], ["en"])).toBeUndefined();
  });

  it("offers the GPU only with the whole of it installed, and only for its model", () => {
    const gpu = ["openvino/node_modules/openvino-genai-node/package.json", "openvino/buzzasr-mk-int8/openvino_encoder_model.bin", "openvino/buzzasr-mk-int8/openvino_decoder_model.bin"];
    expect(find([mk, ...gpu], ["mk"])?.gpu).toEqual({ runtime: "/w/openvino", model: "/w/openvino/buzzasr-mk-int8", cacheDir: "/w/openvino/cache" });
    expect([find([mk, ...gpu], ["mk"]), find([mk], ["mk"])].map((i) => batchModelName(i!))).toEqual(["buzzasr-mk-int8-gpu", "buzzasr-mk-large-v3-q8_0"]);
    expect(find([mk, ...gpu.slice(0, 2)], ["mk"])).not.toHaveProperty("gpu");
    expect(find(["ggml-base.bin", ...gpu], ["en"])).not.toHaveProperty("gpu");
  });
});
