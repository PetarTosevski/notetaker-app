import { describe, expect, it } from "vitest";
import { SecretStore, type Encryptor, type SecretFiles } from "../src/main/secrets.js";

/** Reversible stand-in for safeStorage. */
const fakeEncryptor = (available = true): Encryptor => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async (s) => Buffer.from([...s].reverse().join(""), "utf8"),
  decryptStringAsync: async (b) => ({ result: [...b.toString("utf8")].reverse().join(""), shouldReEncrypt: false }),
});

function memoryFiles(initial?: string): SecretFiles & { contents: string | undefined } {
  const files = {
    contents: initial,
    read: async () => files.contents,
    write: async (c: string) => void (files.contents = c),
  };
  return files;
}

const KEY = `sk-ant-api03-${"x".repeat(40)}`;

describe("SecretStore", () => {
  it("stores the key encrypted, with schemaVersion, and reads it back", async () => {
    const files = memoryFiles();
    const store = new SecretStore(fakeEncryptor(), files);
    expect(await store.hasClaudeKey()).toBe(false);
    expect(await store.setClaudeKey(KEY)).toBe(true);
    expect(files.contents).not.toContain(KEY);
    expect(JSON.parse(files.contents ?? "")).toMatchObject({ schemaVersion: 1 });

    const reopened = new SecretStore(fakeEncryptor(), files);
    expect(await reopened.hasClaudeKey()).toBe(true);
    expect(await reopened.claudeKey()).toBe(KEY);

    await reopened.clearClaudeKey();
    expect(await reopened.claudeKey()).toBeUndefined();
    expect(JSON.parse(files.contents ?? "")).toEqual({ schemaVersion: 1 });
  });

  it("keeps a Soniox key next to the Anthropic key, each on its own", async () => {
    const files = memoryFiles();
    const store = new SecretStore(fakeEncryptor(), files);
    await store.setClaudeKey(KEY);
    expect(await store.hasSonioxKey()).toBe(false);
    expect(await store.setSonioxKey("soniox-secret-0123456789")).toBe(true);
    expect(files.contents).not.toContain("soniox-secret");
    const reopened = new SecretStore(fakeEncryptor(), files);
    expect(await reopened.sonioxKey()).toBe("soniox-secret-0123456789");
    await reopened.clearSonioxKey();
    expect(await reopened.hasSonioxKey()).toBe(false);
    expect(await reopened.claudeKey()).toBe(KEY);
    expect(await new SecretStore(fakeEncryptor(false), memoryFiles()).setSonioxKey("x")).toBe(false);
  });

  it("refuses to store a key when the OS can't encrypt", async () => {
    const files = memoryFiles();
    const store = new SecretStore(fakeEncryptor(false), files);
    expect(await store.available()).toBe(false);
    expect(await store.setClaudeKey(KEY)).toBe(false);
    expect(files.contents).toBeUndefined();
  });

  it("treats a corrupt, unknown or unreadable file as empty, with a warning", async () => {
    for (const files of [
      memoryFiles("{not json"),
      memoryFiles(JSON.stringify({ schemaVersion: 2, claudeApiKey: "x" })),
      { read: () => Promise.reject(new Error("EACCES")), write: async () => undefined },
    ]) {
      const warnings: string[] = [];
      const store = new SecretStore(fakeEncryptor(), files, (m) => warnings.push(m));
      expect(await store.hasClaudeKey()).toBe(false);
      expect(warnings).toHaveLength(1);
    }
  });

  it("returns no key when it can't be decrypted", async () => {
    const files = memoryFiles(JSON.stringify({ schemaVersion: 1, claudeApiKey: "AAAA" }));
    const broken: Encryptor = { ...fakeEncryptor(), decryptStringAsync: () => Promise.reject(new Error("bad")) };
    const warnings: string[] = [];
    const store = new SecretStore(broken, files, (m) => warnings.push(m));
    expect(await store.claudeKey()).toBeUndefined();
    expect(warnings[0]).toMatch(/decrypt/);
  });

  it("re-encrypts the key when the OS asks for it", async () => {
    const files = memoryFiles();
    let rotated = false;
    const enc: Encryptor = {
      ...fakeEncryptor(),
      encryptStringAsync: async (s) => Buffer.from(`${rotated ? "v2" : "v1"}:${s}`),
      decryptStringAsync: async (b) => {
        const [version, plain = ""] = b.toString().split(/:(.*)/s);
        return { result: plain, shouldReEncrypt: version !== "v2" };
      },
    };
    const store = new SecretStore(enc, files);
    await store.setClaudeKey(KEY);
    rotated = true;
    expect(await store.claudeKey()).toBe(KEY);
    const { claudeApiKey = "" } = JSON.parse(files.contents ?? "{}") as { claudeApiKey?: string };
    const stored = Buffer.from(claudeApiKey, "base64").toString();
    expect(stored).toBe(`v2:${KEY}`);
  });

  it("falls back to the development keys when none is stored", async () => {
    const store = new SecretStore(fakeEncryptor(false), memoryFiles(), undefined, { claudeKey: "sk-ant-dev", sonioxKey: "soniox-dev" });
    expect(await store.hasClaudeKey()).toBe(true);
    expect(await store.claudeKey()).toBe("sk-ant-dev");
    expect(await store.hasSonioxKey()).toBe(true);
    expect(await store.sonioxKey()).toBe("soniox-dev");
  });

  it("prefers a stored key to a development key", async () => {
    const store = new SecretStore(fakeEncryptor(), memoryFiles(), undefined, { claudeKey: "sk-ant-dev", sonioxKey: "soniox-dev" });
    await store.setSonioxKey("soniox-stored-0123456789");
    await store.setClaudeKey(KEY);
    expect(await store.sonioxKey()).toBe("soniox-stored-0123456789");
    expect(await store.claudeKey()).toBe(KEY);
  });

  it("has no Soniox key without a stored or a development one", async () => {
    const store = new SecretStore(fakeEncryptor(false), memoryFiles(), undefined, { claudeKey: "sk-ant-dev" });
    expect(await store.hasSonioxKey()).toBe(false);
    expect(await store.sonioxKey()).toBeUndefined();
  });
});
