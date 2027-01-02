import { IntegrationId, PushConnection, PushConnectionInfo } from "@notetaker/protocol";
import { z } from "zod";
import type { DevKeys } from "./dev-keys.js";

/** What a push integration is connected to (shown in Settings, not secret). */
export type PushTarget = PushConnectionInfo["target"];

/** Electron's safeStorage (async API), narrowed to what we use and
 *  fakeable in tests. */
export interface Encryptor {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(cipher: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

export interface SecretFiles {
  read(): Promise<string | undefined>;
  /** Writes atomically (temp file + rename). */
  write(contents: string): Promise<void>;
}

/** On disk: secrets encrypted by the OS keychain, base64 (rule D2: the file
 *  carries schemaVersion and readers dispatch on it). */
const SecretsFileV1 = z.object({
  schemaVersion: z.literal(1),
  claudeApiKey: z.string().optional(),
  /** Added 2026-12-29 as an optional field (widening). */
  sonioxApiKey: z.string().optional(),
  /** Push integrations (dualityheart): the url and target in plain text,
   *  the token encrypted. Added 2026-11-30 as an optional field (widening). */
  pushConnections: z
    .record(IntegrationId, z.object({ url: PushConnection.shape.url, token: z.string(), target: PushConnectionInfo.shape.target }))
    .optional(),
});
const SecretsFile = z.discriminatedUnion("schemaVersion", [SecretsFileV1]);
type SecretsFile = z.infer<typeof SecretsFile>;

/**
 * Secrets of the main process (rule S1): kept encrypted with safeStorage,
 * decrypted only when a backend needs them, never sent to the renderer.
 * An unreadable or corrupt file counts as "no secrets" so the app still
 * starts; the user re-enters the key.
 */
export class SecretStore {
  private cache: SecretsFile | undefined;

  constructor(
    private readonly encryptor: Encryptor,
    private readonly files: SecretFiles,
    private readonly warn: (message: string) => void = () => undefined,
    /** Development only: keys from the environment or the dev file, used
     *  when none is stored (WSL and CI have no OS keychain). Never set in
     *  packaged builds. */
    private readonly dev: DevKeys = {},
  ) {}

  available(): Promise<boolean> {
    return this.encryptor.isAsyncEncryptionAvailable();
  }

  async hasClaudeKey(): Promise<boolean> {
    return (await this.load()).claudeApiKey !== undefined || this.dev.claudeKey !== undefined;
  }

  async claudeKey(): Promise<string | undefined> {
    const stored = (await this.load()).claudeApiKey;
    if (stored === undefined || !(await this.available())) return this.dev.claudeKey;
    const plain = await this.decrypt(stored, "the Claude key");
    // The OS rotated its key: store the secret again under the new one.
    if (plain?.reEncrypt) await this.setClaudeKey(plain.value);
    return plain?.value;
  }

  /** Returns false when the OS can't encrypt (the key is not stored in plain text). */
  async setClaudeKey(key: string): Promise<boolean> {
    if (!(await this.available())) return false;
    const claudeApiKey = (await this.encryptor.encryptStringAsync(key)).toString("base64");
    await this.save({ ...(await this.load()), claudeApiKey });
    return true;
  }

  async clearClaudeKey(): Promise<void> {
    const next = { ...(await this.load()) };
    delete next.claudeApiKey;
    await this.save(next);
  }

  async hasSonioxKey(): Promise<boolean> {
    return (await this.load()).sonioxApiKey !== undefined || this.dev.sonioxKey !== undefined;
  }

  async sonioxKey(): Promise<string | undefined> {
    const stored = (await this.load()).sonioxApiKey;
    if (stored === undefined || !(await this.available())) return this.dev.sonioxKey;
    const plain = await this.decrypt(stored, "the Soniox key");
    if (plain?.reEncrypt) await this.setSonioxKey(plain.value);
    return plain?.value;
  }

  /** Returns false when the OS can't encrypt (the key is not stored in plain text). */
  async setSonioxKey(key: string): Promise<boolean> {
    if (!(await this.available())) return false;
    const sonioxApiKey = (await this.encryptor.encryptStringAsync(key)).toString("base64");
    await this.save({ ...(await this.load()), sonioxApiKey });
    return true;
  }

  async clearSonioxKey(): Promise<void> {
    const next = { ...(await this.load()) };
    delete next.sonioxApiKey;
    await this.save(next);
  }

  /** Connected push integrations and what each is connected to. */
  async pushTargets(): Promise<Record<string, PushTarget>> {
    const all = (await this.load()).pushConnections ?? {};
    return Object.fromEntries(Object.entries(all).map(([id, c]) => [id, c.target]));
  }

  async pushConnection(integrationId: string): Promise<PushConnection | undefined> {
    const stored = (await this.load()).pushConnections?.[integrationId];
    if (stored === undefined || !(await this.available())) return undefined;
    const plain = await this.decrypt(stored.token, `the ${integrationId} token`);
    if (plain === undefined) return undefined;
    const conn = { url: stored.url, token: plain.value };
    if (plain.reEncrypt) await this.setPushConnection(integrationId, conn, stored.target);
    return conn;
  }

  /** Returns false when the OS can't encrypt (nothing is stored). */
  async setPushConnection(integrationId: string, conn: PushConnection, target: PushTarget): Promise<boolean> {
    if (!(await this.available())) return false;
    const token = (await this.encryptor.encryptStringAsync(conn.token)).toString("base64");
    const file = await this.load();
    await this.save({ ...file, pushConnections: { ...file.pushConnections, [integrationId]: { url: conn.url, token, target } } });
    return true;
  }

  async clearPushConnection(integrationId: string): Promise<void> {
    const file = await this.load();
    const rest = Object.fromEntries(Object.entries(file.pushConnections ?? {}).filter(([id]) => id !== integrationId));
    const next: SecretsFile = { ...file, pushConnections: rest };
    if (Object.keys(rest).length === 0) delete next.pushConnections;
    await this.save(next);
  }

  private async decrypt(stored: string, what: string): Promise<{ value: string; reEncrypt: boolean } | undefined> {
    try {
      const d = await this.encryptor.decryptStringAsync(Buffer.from(stored, "base64"));
      return { value: d.result, reEncrypt: d.shouldReEncrypt };
    } catch {
      this.warn(`secrets: ${what} can't be decrypted (keychain changed?)`);
      return undefined;
    }
  }

  private async load(): Promise<SecretsFile> {
    if (this.cache) return this.cache;
    let parsed: SecretsFile = { schemaVersion: 1 };
    try {
      const raw = await this.files.read();
      if (raw !== undefined) {
        const result = SecretsFile.safeParse(JSON.parse(raw));
        if (result.success) parsed = result.data;
        else this.warn("secrets: the secrets file has an unknown shape; ignoring it");
      }
    } catch {
      this.warn("secrets: the secrets file can't be read; ignoring it");
    }
    this.cache = parsed;
    return parsed;
  }

  private async save(file: SecretsFile): Promise<void> {
    await this.files.write(JSON.stringify(file));
    this.cache = file;
  }
}
