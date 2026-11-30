import { describe, expect, it } from "vitest";
import { builtInProfiles, errorCode, NotetakerError, ProfileRegistry } from "@notetaker/core";
import { formatConnectionCode, parseConnectionCode } from "@notetaker/integration-dualityheart";
import { SettingsView, type PushConnection } from "@notetaker/protocol";
import { PushConnections, type VerifyConnection } from "../src/main/push-connections.js";
import { SecretStore, type Encryptor } from "../src/main/secrets.js";
import { SettingsService } from "../src/main/settings.js";

const conn: PushConnection = { url: "https://happy-otter-123.convex.site", token: "dhn_0123456789abcdef0123" };
const CODE = formatConnectionCode(conn);
const target = { kind: "campaign", name: "Ashfall" };

function setup(opts: { available?: boolean; verify?: VerifyConnection } = {}) {
  const available = opts.available ?? true;
  const encryptor: Encryptor = {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (s) => Buffer.from([...s].reverse().join("")),
    decryptStringAsync: async (b) => ({ result: [...b.toString()].reverse().join(""), shouldReEncrypt: false }),
  };
  const files = { contents: undefined as string | undefined, read: async () => files.contents, write: async (c: string) => void (files.contents = c) };
  const secrets = new SecretStore(encryptor, files);
  const verified: PushConnection[] = [];
  const verify: VerifyConnection =
    opts.verify ??
    (async (c) => {
      verified.push(c);
      return { target };
    });
  const connections = new PushConnections(secrets, verify, [{ id: "dualityheart", parseCode: parseConnectionCode }]);
  return { secrets, files, connections, verified, encryptor };
}

const codeOf = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => errorCode(e));

describe("PushConnections", () => {
  it("checks the code with the other side, stores the token encrypted and survives a restart", async () => {
    const { connections, files, verified, encryptor, secrets } = setup();
    expect(connections.isConnected("dualityheart")).toBe(false);
    expect(await connections.connect("dualityheart", CODE)).toEqual(target);
    expect(verified).toEqual([conn]);
    expect(connections.isConnected("dualityheart")).toBe(true);
    expect(connections.target("dualityheart")).toEqual(target);
    expect(files.contents).not.toContain(conn.token);
    expect(JSON.parse(files.contents ?? "")).toMatchObject({ schemaVersion: 1, pushConnections: { dualityheart: { url: conn.url, target } } });

    const reopened = new PushConnections(new SecretStore(encryptor, files), async () => ({ target }), [{ id: "dualityheart", parseCode: parseConnectionCode }]);
    expect(reopened.isConnected("dualityheart")).toBe(false);
    await reopened.load();
    expect(reopened.isConnected("dualityheart")).toBe(true);
    expect(await reopened.connection("dualityheart")).toEqual(conn);
    expect(await secrets.claudeKey()).toBeUndefined();
  });

  it("disconnects, removing the stored token", async () => {
    const { connections, files } = setup();
    await connections.connect("dualityheart", CODE);
    await connections.disconnect("dualityheart");
    expect(connections.isConnected("dualityheart")).toBe(false);
    expect(await connections.connection("dualityheart")).toBeUndefined();
    expect(JSON.parse(files.contents ?? "")).toEqual({ schemaVersion: 1 });
  });

  it("stores nothing when the code is invalid, refused or unreachable, or the OS can't encrypt", async () => {
    const refuse: VerifyConnection = () => Promise.reject(new NotetakerError("INTEGRATION_REJECTED"));
    const cases: [ReturnType<typeof setup>, string, string][] = [
      [setup(), "dh1.garbage!", "INTEGRATION_CODE_INVALID"],
      [setup({ verify: refuse }), CODE, "INTEGRATION_REJECTED"],
      [setup({ verify: () => Promise.reject(new NotetakerError("INTEGRATION_FAILED")) }), CODE, "INTEGRATION_FAILED"],
      [setup({ available: false }), CODE, "SECRETS_UNAVAILABLE"],
    ];
    for (const [{ connections, files }, code, expected] of cases) {
      expect(await codeOf(connections.connect("dualityheart", code))).toBe(expected);
      expect(connections.isConnected("dualityheart")).toBe(false);
      expect(files.contents).toBeUndefined();
    }
  });

  it("refuses integrations that aren't connectable", async () => {
    const { connections } = setup();
    expect(connections.isConnectable("notion")).toBe(false);
    expect(await codeOf(connections.connect("notion", CODE))).toBe("INTEGRATION_UNKNOWN");
    expect(await codeOf(connections.disconnect("notion"))).toBe("INTEGRATION_UNKNOWN");
  });
});

describe("SettingsService: connecting integrations", () => {
  function service(s: ReturnType<typeof setup>) {
    const api = { port: () => null, createPairingCode: () => ({ code: "1", expiresAt: 1 }), list: async () => [], revoke: async () => undefined };
    return new SettingsService(s.secrets, new ProfileRegistry(builtInProfiles), api, {
      integrations: () => [
        { id: "dualityheart", title: "dualityheart" },
        { id: "folder", title: "Markdown folder" },
      ],
      connections: s.connections,
    });
  }

  it("shows what each integration is connected to, never the token", async () => {
    const s = setup();
    const settings = service(s);
    const before = await settings.handle({ type: "settings.get" });
    expect(before).toMatchObject({
      settings: {
        integrations: [
          { id: "dualityheart", connectable: true, connectedTo: null },
          { id: "folder", connectable: false, connectedTo: null },
        ],
      },
    });
    const after = await settings.handle({ type: "settings.connectIntegration", integrationId: "dualityheart", code: `  ${CODE} ` });
    expect(after).toMatchObject({ ok: true, settings: { integrations: [{ id: "dualityheart", connectedTo: target }, { id: "folder" }] } });
    expect(JSON.stringify(after)).not.toContain(conn.token);
    if (after.ok) expect(SettingsView.safeParse(after.settings).success).toBe(true);

    expect(await settings.handle({ type: "settings.disconnectIntegration", integrationId: "dualityheart" })).toMatchObject({
      settings: { integrations: [{ id: "dualityheart", connectedTo: null }, { id: "folder" }] },
    });
  });

  it("reports failures by code", async () => {
    const settings = service(setup());
    expect(await settings.handle({ type: "settings.connectIntegration", integrationId: "dualityheart", code: "nope" })).toMatchObject({ ok: false, code: "INTEGRATION_CODE_INVALID" });
    expect(await settings.handle({ type: "settings.connectIntegration", integrationId: "folder", code: CODE })).toMatchObject({ ok: false, code: "INTEGRATION_UNKNOWN" });
    expect(await settings.handle({ type: "settings.connectIntegration", integrationId: "dualityheart", code: "" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });

  it("lets a programming error through", async () => {
    const settings = service(setup({ verify: () => Promise.reject(new TypeError("bug")) }));
    await expect(settings.handle({ type: "settings.connectIntegration", integrationId: "dualityheart", code: CODE })).rejects.toThrow(TypeError);
  });
});
