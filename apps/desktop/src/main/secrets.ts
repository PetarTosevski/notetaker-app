import { z } from "zod";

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
    /** Development only: a key from the environment, used when none is
     *  stored (WSL and CI have no OS keychain). Never set in packaged builds. */
    private readonly devClaudeKey?: string,
  ) {}

  available(): Promise<boolean> {
    return this.encryptor.isAsyncEncryptionAvailable();
  }

  async hasClaudeKey(): Promise<boolean> {
    return (await this.load()).claudeApiKey !== undefined || this.devClaudeKey !== undefined;
  }

  async claudeKey(): Promise<string | undefined> {
    const stored = (await this.load()).claudeApiKey;
    if (stored === undefined || !(await this.available())) return this.devClaudeKey;
    let decrypted;
    try {
      decrypted = await this.encryptor.decryptStringAsync(Buffer.from(stored, "base64"));
    } catch {
      this.warn("secrets: the stored Claude key can't be decrypted (keychain changed?)");
      return undefined;
    }
    // The OS rotated its key: store the secret again under the new one.
    if (decrypted.shouldReEncrypt) await this.setClaudeKey(decrypted.result);
    return decrypted.result;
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
