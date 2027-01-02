import { describe, expect, it } from "vitest";
import { devKeys } from "../src/main/dev-keys.js";

describe("devKeys", () => {
  it("reads both keys from the file: comments, export, quotes and Windows line ends", () => {
    const file = ["# keys for development", "export ANTHROPIC_API_KEY='sk-ant-file'", '  SONIOX_API_KEY = "soniox-file"  ', "OTHER=1", "not a line"].join("\r\n");
    expect(devKeys({}, file)).toEqual({ claudeKey: "sk-ant-file", sonioxKey: "soniox-file" });
  });

  it("lets the environment win over the file, key by key", () => {
    expect(devKeys({ SONIOX_API_KEY: "soniox-env" }, "ANTHROPIC_API_KEY=sk-ant-file\nSONIOX_API_KEY=soniox-file")).toEqual({ claudeKey: "sk-ant-file", sonioxKey: "soniox-env" });
  });

  it("has no keys without a file, with an empty one, or with empty values", () => {
    expect(devKeys({}, undefined)).toEqual({});
    expect(devKeys({ ANTHROPIC_API_KEY: "" }, "SONIOX_API_KEY=\nANTHROPIC_API_KEY=''")).toEqual({});
  });

  it("ignores a value that can't be a key and says which name, never the value", () => {
    const warnings: string[] = [];
    expect(devKeys({}, "SONIOX_API_KEY=two words\nANTHROPIC_API_KEY=sk-ant-ok", (m) => warnings.push(m))).toEqual({ claudeKey: "sk-ant-ok" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("SONIOX_API_KEY");
    expect(warnings[0]).not.toContain("two words");
  });
});
