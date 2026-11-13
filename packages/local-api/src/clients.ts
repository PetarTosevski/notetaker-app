import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { ApiClientView } from "@notetaker/protocol";
import { NotetakerError, type Clock, type IdGenerator } from "@notetaker/core";

const ClientV1 = z.object({
  id: z.string().min(1),
  name: z.string(),
  origin: z.string().nullable(),
  /** SHA-256 of the token, hex (rule S2: only a hash of a token we hand out). */
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.number(),
  lastUsedAt: z.number().optional(),
});
type Client = z.infer<typeof ClientV1>;

/** api-clients.json (rule D2). */
export const ApiClientsFile = z.discriminatedUnion("schemaVersion", [
  z.object({ schemaVersion: z.literal(1), clients: z.array(ClientV1) }),
]);
export type ApiClientsFile = z.infer<typeof ApiClientsFile>;

/** Where paired clients are kept (a file in the desktop app). */
export interface ApiClientsStore {
  load(): Promise<ApiClientsFile | undefined>;
  save(file: ApiClientsFile): Promise<void>;
}

export const PAIRING_CODE_TTL_MS = 2 * 60_000;
const MAX_FAILURES = 5;
const LOCK_MS = 60_000;

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Paired local-API clients (rule S2/S3). The desktop user creates a
 * one-time 6-digit code; a client exchanges it for a token, which is bound
 * to the Origin it paired from and stored only as a hash. Five wrong codes
 * lock pairing for a minute and burn the current code. Clients can be
 * revoked at any time.
 */
export class ApiClientRegistry {
  private clients: Client[] | undefined;
  private code: { value: string; expiresAt: number } | undefined;
  private failures = 0;
  private lockedUntil = 0;

  constructor(
    private readonly store: ApiClientsStore,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  /** A new code replaces any previous one. */
  createPairingCode(): { code: string; expiresAt: number } {
    const value = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.code = { value, expiresAt: this.clock.now() + PAIRING_CODE_TTL_MS };
    this.failures = 0;
    return { code: value, expiresAt: this.code.expiresAt };
  }

  /** Exchanges a pairing code for a token. Throws PAIRING_LOCKED or PAIRING_FAILED. */
  async pair(code: string, name: string, origin: string | null): Promise<{ clientId: string; token: string }> {
    const now = this.clock.now();
    if (now < this.lockedUntil) throw new NotetakerError("PAIRING_LOCKED");
    const current = this.code;
    if (!current || now > current.expiresAt || !sameString(code, current.value)) {
      this.failures += 1;
      if (this.failures >= MAX_FAILURES) {
        this.lockedUntil = now + LOCK_MS;
        this.code = undefined;
        this.failures = 0;
      }
      throw new NotetakerError("PAIRING_FAILED");
    }
    this.code = undefined; // one use
    this.failures = 0;
    const token = randomBytes(32).toString("base64url");
    const client: Client = { id: this.ids.next("cli"), name, origin, tokenHash: hashToken(token), createdAt: now };
    const clients = [...(await this.load()), client];
    await this.persist(clients);
    return { clientId: client.id, token };
  }

  /** The client for a token, if it exists and may be used from this Origin. */
  async authenticate(token: string, origin: string | null): Promise<{ ok: true; client: ApiClientView } | { ok: false; code: "API_UNAUTHORIZED" | "API_FORBIDDEN_ORIGIN" }> {
    const hash = hashToken(token);
    const client = (await this.load()).find((c) => sameString(c.tokenHash, hash));
    if (!client) return { ok: false, code: "API_UNAUTHORIZED" };
    if (client.origin !== origin) return { ok: false, code: "API_FORBIDDEN_ORIGIN" };
    client.lastUsedAt = this.clock.now(); // in memory; persisted with the next change
    return { ok: true, client: view(client) };
  }

  /** Origins that may make browser requests (the CORS allowlist). */
  async allowedOrigins(): Promise<Set<string>> {
    return new Set((await this.load()).flatMap((c) => (c.origin ? [c.origin] : [])));
  }

  async list(): Promise<ApiClientView[]> {
    return (await this.load()).map(view);
  }

  async revoke(clientId: string): Promise<void> {
    const clients = await this.load();
    await this.persist(clients.filter((c) => c.id !== clientId));
  }

  private async load(): Promise<Client[]> {
    this.clients ??= (await this.store.load())?.clients ?? [];
    return this.clients;
  }

  private async persist(clients: Client[]): Promise<void> {
    await this.store.save({ schemaVersion: 1, clients });
    this.clients = clients;
  }
}

function view(c: Client): ApiClientView {
  return { id: c.id, name: c.name, origin: c.origin, createdAt: c.createdAt, ...(c.lastUsedAt !== undefined && { lastUsedAt: c.lastUsedAt }) };
}

/** Constant-time comparison for codes and hashes. */
function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
