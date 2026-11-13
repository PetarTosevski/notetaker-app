import { describe, expect, it } from "vitest";
import { builtInProfiles, ProfileRegistry } from "@notetaker/core";
import { SecretStore, type Encryptor } from "../src/main/secrets.js";
import { SettingsService } from "../src/main/settings.js";

const KEY = `sk-ant-api03-${"k".repeat(40)}`;

function setup(available = true) {
  const encryptor: Encryptor = {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (s) => Buffer.from(s.split("").reverse().join("")),
    decryptStringAsync: async (b) => ({ result: b.toString().split("").reverse().join(""), shouldReEncrypt: false }),
  };
  let contents: string | undefined;
  const secrets = new SecretStore(encryptor, { read: async () => contents, write: async (c) => void (contents = c) });
  const service = new SettingsService(secrets, new ProfileRegistry(builtInProfiles));
  return { service, secrets };
}

describe("SettingsService", () => {
  it("reports settings without ever returning the key", async () => {
    const { service, secrets } = setup();
    expect(await service.handle({ type: "settings.get" })).toEqual({
      ok: true,
      settings: {
        claudeKeySet: false,
        secretsAvailable: true,
        profiles: [
          { id: "meeting", title: "Meeting" },
          { id: "ttrpg-session", title: "TTRPG session" },
        ],
      },
    });
    const set = await service.handle({ type: "settings.setClaudeKey", key: ` ${KEY} ` });
    expect(set).toMatchObject({ ok: true, settings: { claudeKeySet: true } });
    expect(JSON.stringify(set)).not.toContain(KEY);
    expect(await secrets.claudeKey()).toBe(KEY);

    expect(await service.handle({ type: "settings.clearClaudeKey" })).toMatchObject({ ok: true, settings: { claudeKeySet: false } });
  });

  it("rejects invalid requests and keys by code", async () => {
    const { service } = setup();
    expect(await service.handle({ type: "settings.setClaudeKey", key: "hunter2" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle("settings.get")).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });

  it("refuses to save a key when secrets can't be encrypted", async () => {
    const { service } = setup(false);
    expect(await service.handle({ type: "settings.setClaudeKey", key: KEY })).toMatchObject({ ok: false, code: "SECRETS_UNAVAILABLE" });
  });
});
