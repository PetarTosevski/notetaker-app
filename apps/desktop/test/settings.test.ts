import { describe, expect, it } from "vitest";
import { builtInProfiles, NotetakerError, ProfileRegistry } from "@notetaker/core";
import { SecretStore, type Encryptor } from "../src/main/secrets.js";
import { SettingsService, type SettingsOptions } from "../src/main/settings.js";

const KEY = `sk-ant-api03-${"k".repeat(40)}`;

function setup(available = true, options: SettingsOptions = {}) {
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
  const service = new SettingsService(secrets, new ProfileRegistry(builtInProfiles), api, options);
  return { service, secrets, revoked, stopApi: () => (port = null) };
}

describe("SettingsService", () => {
  it("lists deliveries, sends a failed one again, saves the theme and background shortcuts", async () => {
    const retried: number[] = [];
    let theme: "system" | "light" | "dark" = "system";
    let shortcuts = false;
    const failed = { id: 7, integrationId: "dh", integrationTitle: "Dualityheart", sessionId: "ses_1", sessionTitle: "S7", kind: "summary" as const, status: "failed" as const, attempts: 30, nextAttemptAt: 1, createdAt: 1 };
    const { service } = setup(true, {
      deliveries: {
        list: async () => (retried.length > 0 ? [] : [failed]),
        retry: async (id) => {
          if (id !== 7) throw new NotetakerError("DELIVERY_NOT_FOUND");
          retried.push(id);
        },
      },
      theme: { get: async () => theme, set: async (t) => void (theme = t) },
      backgroundShortcuts: { get: async () => ({ enabled: shortcuts, unavailable: shortcuts ? ["Ctrl+Shift+P"] : [] }), set: async (on) => void (shortcuts = on) },
    });
    expect(await service.handle({ type: "settings.get" })).toMatchObject({ settings: { deliveries: [failed], theme: "system" } });
    expect(await service.handle({ type: "settings.retryDelivery", deliveryId: 7 })).toMatchObject({ ok: true, settings: { deliveries: [] } });
    expect(await service.handle({ type: "settings.retryDelivery", deliveryId: 8 })).toMatchObject({ ok: false, code: "DELIVERY_NOT_FOUND" });
    expect(await service.handle({ type: "settings.setTheme", theme: "dark" })).toMatchObject({ settings: { theme: "dark" } });
    expect(await service.handle({ type: "settings.setTheme", theme: "sepia" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ type: "settings.setBackgroundShortcuts", enabled: true })).toMatchObject({
      settings: { backgroundShortcuts: { enabled: true, unavailable: ["Ctrl+Shift+P"] } },
    });
  });

  it("reports settings without ever returning the key", async () => {
    const { service, secrets } = setup();
    expect(await service.handle({ type: "settings.get" })).toEqual({
      ok: true,
      settings: {
        claudeKeySet: false,
        sonioxKeySet: false,
        secretsAvailable: true,
        systemAudio: false,
        micProcessing: true,
        microphone: null,
        soundSettings: false,
        profiles: [
          { id: "meeting", title: "Meeting" },
          { id: "ttrpg-session", title: "TTRPG session" },
        ],
        integrations: [],
        voices: [],
        deliveries: [],
        theme: "system",
        backgroundShortcuts: { enabled: false, unavailable: [] },
        localApi: { port: 47913, clients: [{ id: "cli_1", name: "dualityheart", origin: "https://dualityheart.com", createdAt: 1 }] },
      },
    });
    const set = await service.handle({ type: "settings.setClaudeKey", key: ` ${KEY} ` });
    expect(set).toMatchObject({ ok: true, settings: { claudeKeySet: true } });
    expect(JSON.stringify(set)).not.toContain(KEY);
    expect(await secrets.claudeKey()).toBe(KEY);

    expect(await service.handle({ type: "settings.clearClaudeKey" })).toMatchObject({ ok: true, settings: { claudeKeySet: false } });
  });

  it("remembers which microphone records, and opens the sound settings where there are some", async () => {
    let microphone: { deviceId: string; label: string } | null = null;
    let opened = 0;
    const { service } = setup(true, { microphone: { get: async () => microphone, set: async (m) => void (microphone = m) }, openSoundSettings: async () => void opened++ });
    expect(await service.handle({ type: "settings.get" })).toMatchObject({ settings: { microphone: null, soundSettings: true } });
    const headset = { deviceId: "mic-head", label: "Headset" };
    expect(await service.handle({ type: "settings.setMicrophone", microphone: headset })).toMatchObject({ ok: true, settings: { microphone: headset } });
    expect(await service.handle({ type: "settings.setMicrophone", microphone: { deviceId: "", label: "Headset" } })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(microphone).toEqual(headset);
    expect(await service.handle({ type: "settings.setMicrophone", microphone: null })).toMatchObject({ ok: true, settings: { microphone: null } });
    expect(await service.handle({ type: "settings.openSoundSettings" })).toMatchObject({ ok: true });
    expect(opened).toBe(1);
    // Without either (a system with no sound settings page): nothing to open, the default records.
    const bare = setup().service;
    expect(await bare.handle({ type: "settings.setMicrophone", microphone: headset })).toMatchObject({ ok: true, settings: { microphone: null, soundSettings: false } });
    expect(await bare.handle({ type: "settings.openSoundSettings" })).toMatchObject({ ok: true });
  });

  it("shows where sessions are kept, and changes the folder through the host's chooser", async () => {
    let view: { path: string; chosen: boolean } = { path: "/docs/Notetaker", chosen: false };
    const did: string[] = [];
    let refuse = false;
    const { service } = setup(true, {
      sessionsFolder: {
        view: () => view,
        choose: async () => {
          if (refuse) throw new NotetakerError("SESSIONS_FOLDER_UNUSABLE");
          view = { path: "/picked", chosen: true };
        },
        reset: async () => void (view = { path: "/docs/Notetaker", chosen: false }),
        open: async () => void did.push("open"),
      },
    });
    expect(await service.handle({ type: "settings.get" })).toMatchObject({ settings: { sessionsFolder: { path: "/docs/Notetaker", chosen: false } } });
    expect(await service.handle({ type: "settings.chooseSessionsFolder" })).toMatchObject({ ok: true, settings: { sessionsFolder: { path: "/picked", chosen: true } } });
    expect(await service.handle({ type: "settings.openSessionsFolder" })).toMatchObject({ ok: true });
    expect(did).toEqual(["open"]);
    expect(await service.handle({ type: "settings.resetSessionsFolder" })).toMatchObject({ ok: true, settings: { sessionsFolder: { chosen: false } } });
    refuse = true;
    expect(await service.handle({ type: "settings.chooseSessionsFolder" })).toMatchObject({ ok: false, code: "SESSIONS_FOLDER_UNUSABLE" });
    // The window can't name a folder itself: a path in the command is no part of it.
    expect(await service.handle({ type: "settings.setSessionsFolder", path: "/etc" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    // A host without a choice says nothing about folders.
    const bare = await setup().service.handle({ type: "settings.chooseSessionsFolder" });
    expect(bare.ok && bare.settings.sessionsFolder).toBeUndefined();
  });

  it("asks Soniox about a key before saving it: an unknown one isn't saved, an unreachable Soniox doesn't block", async () => {
    let answer: "known" | "unknown" | "offline" = "unknown";
    const asked: string[] = [];
    const { service, secrets } = setup(true, {
      checkSonioxKey: async (key) => {
        asked.push(key);
        if (answer === "unknown") throw new NotetakerError("STT_KEY_INVALID");
        if (answer === "offline") throw new Error("fetch failed");
      },
    });
    const key = "0123456789abcdefABCDEF";
    expect(await service.handle({ type: "settings.setSonioxKey", key: `${key}  ` })).toMatchObject({ ok: false, code: "STT_KEY_INVALID" });
    expect(await secrets.sonioxKey()).toBeUndefined();
    answer = "offline";
    expect(await service.handle({ type: "settings.setSonioxKey", key })).toMatchObject({ ok: true, settings: { sonioxKeySet: true } });
    await service.handle({ type: "settings.clearSonioxKey" });
    answer = "known";
    expect(await service.handle({ type: "settings.setSonioxKey", key })).toMatchObject({ ok: true });
    expect(asked).toEqual([key, key, key]);
    // Something that can't be a key is refused without asking anyone.
    expect(await service.handle({ type: "settings.setSonioxKey", key: "two words in it 1234567" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(asked).toHaveLength(3);
  });

  it("saves and removes a Soniox key, and only says whether one is set", async () => {
    const { service, secrets } = setup();
    const saved = await service.handle({ type: "settings.setSonioxKey", key: " 0123456789abcdefABCDEF_-xyz " });
    expect(saved).toMatchObject({ ok: true, settings: { sonioxKeySet: true, claudeKeySet: false } });
    expect(JSON.stringify(saved)).not.toContain("0123456789abcdef");
    expect(await secrets.sonioxKey()).toBe("0123456789abcdefABCDEF_-xyz");
    expect(await service.handle({ type: "settings.setSonioxKey", key: "too short" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    // Its shape isn't documented: anything a header can carry is taken.
    expect(await service.handle({ type: "settings.setSonioxKey", key: "abc.DEF/ghi+jkl=mno:pqr" })).toMatchObject({ ok: true });
    expect(await service.handle({ type: "settings.clearSonioxKey" })).toMatchObject({ ok: true, settings: { sonioxKeySet: false } });
    expect(await secrets.sonioxKey()).toBeUndefined();
    const { service: bare } = setup(false);
    expect(await bare.handle({ type: "settings.setSonioxKey", key: "0123456789abcdefABCDEF" })).toMatchObject({ ok: false, code: "SECRETS_UNAVAILABLE" });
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

describe("SettingsService, the Soniox price", () => {
  it("keeps the price the user gives, shows what Soniox listed, and forgets it on request", async () => {
    let price: number | null = null;
    const listed = { usdPerHour: 0.1, asOf: "2027-01-02" };
    const { service } = setup(true, { sonioxPrice: { get: async () => price, set: async (p) => void (price = p), listed } });
    expect(await service.handle({ type: "settings.get" })).toMatchObject({ settings: { sonioxPrice: { usdPerHour: null, listed } } });
    expect(await service.handle({ type: "settings.setSonioxPrice", usdPerHour: 0.12 })).toMatchObject({ ok: true, settings: { sonioxPrice: { usdPerHour: 0.12, listed } } });
    expect(await service.handle({ type: "settings.setSonioxPrice", usdPerHour: 0 })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ type: "settings.setSonioxPrice", usdPerHour: "0.1" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(price).toBe(0.12);
    expect(await service.handle({ type: "settings.setSonioxPrice", usdPerHour: null })).toMatchObject({ ok: true, settings: { sonioxPrice: { usdPerHour: null } } });
  });

  it("says nothing about a price where there is none to set", async () => {
    const { service } = setup();
    const r = await service.handle({ type: "settings.setSonioxPrice", usdPerHour: 0.1 });
    expect(r.ok && "sonioxPrice" in r.settings).toBe(false);
  });
});

describe("SettingsService, a local API that could not start", () => {
  it("says by code that every port was taken", async () => {
    const secrets = new SecretStore({ isAsyncEncryptionAvailable: async () => false, encryptStringAsync: async (s) => Buffer.from(s), decryptStringAsync: async (b) => ({ result: b.toString(), shouldReEncrypt: false }) }, { read: async () => undefined, write: async () => undefined });
    const api = { port: () => null, problem: () => "API_PORTS_TAKEN" as const, createPairingCode: () => ({ code: "123456", expiresAt: 99 }), list: async () => [], revoke: async () => undefined };
    const service = new SettingsService(secrets, new ProfileRegistry(builtInProfiles), api);
    expect(await service.handle({ type: "settings.get" })).toMatchObject({ ok: true, settings: { localApi: { port: null, problem: "API_PORTS_TAKEN", clients: [] } } });
    expect(await service.handle({ type: "settings.createPairingCode" })).toMatchObject({ ok: false, code: "API_NOT_FOUND" });
  });
});

describe("SettingsService, Markdown copies", () => {
  it("turns them on with a folder the main process asks for, and off again", async () => {
    let folder: string | null = null;
    const { service } = setup(true, { autoExport: { folder: () => folder, choose: async () => void (folder = "/home/ana/Notes"), clear: async () => void (folder = null) } });
    expect(await service.handle({ type: "settings.get" })).toMatchObject({ settings: { autoExport: { folder: null } } });
    // The window names no path: whatever it adds is not looked at.
    expect(await service.handle({ type: "settings.chooseExportFolder", folder: "/etc" })).toMatchObject({ ok: true, settings: { autoExport: { folder: "/home/ana/Notes" } } });
    expect(await service.handle({ type: "settings.clearExportFolder" })).toMatchObject({ ok: true, settings: { autoExport: { folder: null } } });
  });

  it("offers nothing where the host has none", async () => {
    const { service } = setup();
    const r = await service.handle({ type: "settings.chooseExportFolder" });
    expect(r.ok && "autoExport" in r.settings).toBe(false);
  });
});
