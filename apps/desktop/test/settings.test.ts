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
  const revoked: string[] = [];
  let port: number | null = 47913;
  const api = {
    port: () => port,
    createPairingCode: () => ({ code: "123456", expiresAt: 99 }),
    list: async () => [{ id: "cli_1", name: "dualityheart", origin: "https://dualityheart.com", createdAt: 1 }],
    revoke: async (id: string) => void revoked.push(id),
  };
  const service = new SettingsService(secrets, new ProfileRegistry(builtInProfiles), api);
  return { service, secrets, revoked, stopApi: () => (port = null) };
}

describe("SettingsService", () => {
  it("reports settings without ever returning the key", async () => {
    const { service, secrets } = setup();
    expect(await service.handle({ type: "settings.get" })).toEqual({
      ok: true,
      settings: {
        claudeKeySet: false,
        secretsAvailable: true,
        systemAudio: false,
        micProcessing: true,
        profiles: [
          { id: "meeting", title: "Meeting" },
          { id: "ttrpg-session", title: "TTRPG session" },
        ],
        integrations: [],
        localApi: { port: 47913, clients: [{ id: "cli_1", name: "dualityheart", origin: "https://dualityheart.com", createdAt: 1 }] },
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

  it("hands out a pairing code only on request, and revokes clients", async () => {
    const { service, revoked, stopApi } = setup();
    expect(await service.handle({ type: "settings.createPairingCode" })).toMatchObject({ ok: true, settings: { localApi: { pairing: { code: "123456" } } } });
    const plain = await service.handle({ type: "settings.get" });
    expect(plain.ok && plain.settings.localApi.pairing).toBeUndefined();
    await service.handle({ type: "settings.revokeApiClient", clientId: "cli_1" });
    expect(revoked).toEqual(["cli_1"]);
    stopApi();
    expect(await service.handle({ type: "settings.createPairingCode" })).toMatchObject({ ok: false, code: "API_NOT_FOUND" });
  });
});
