import { NotetakerError } from "@notetaker/core";
import { PUSH_PATHS, PushAck, PushConnectionInfo, type Delivery, type PushConnection, type PushRequest } from "@notetaker/protocol";

/** The subset of `fetch` we use; fakeable in tests. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export const DEFAULT_TIMEOUT_MS = 20_000;

/** 4xx statuses that may succeed if tried again later. */
const RETRYABLE_4XX = new Set([408, 425, 429]);

/**
 * Client for the HTTP push wire format (protocol, "HTTP push v1"). Expected
 * failures become `INTEGRATION_FAILED` (the outbox retries) or
 * `INTEGRATION_REJECTED` (it gives up); responses are parsed with the
 * protocol schemas before use (rule 6).
 */
export class HttpPushClient {
  constructor(
    private readonly fetch: Fetch,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  /** Checks the token and says what it is connected to. */
  async connectionInfo(conn: PushConnection): Promise<PushConnectionInfo> {
    const res = await this.request(conn, PUSH_PATHS.connection, { method: "GET", headers: {} });
    return parseBody(PushConnectionInfo, await readJson(res));
  }

  /** Resolves once the receiver has the delivery (or already had it). */
  async push(conn: PushConnection, delivery: Delivery): Promise<PushAck> {
    const body: PushRequest = { schemaVersion: 1, delivery };
    const res = await this.request(conn, PUSH_PATHS.deliveries, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": delivery.idempotencyKey },
      body: JSON.stringify(body),
    });
    return parseBody(PushAck, await readJson(res));
  }

  private async request(
    conn: PushConnection,
    path: string,
    init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  ): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetch(conn.url + path, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${conn.token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
    } catch (cause) {
      // Offline, DNS, TLS, timeout: all worth retrying.
      throw new NotetakerError("INTEGRATION_FAILED", undefined, { cause });
    }
    if (res.ok) return res;
    // Don't hold the connection open for a body we won't read.
    await res.body?.cancel().catch(() => undefined);
    const retryable = res.status >= 500 || RETRYABLE_4XX.has(res.status);
    throw new NotetakerError(retryable ? "INTEGRATION_FAILED" : "INTEGRATION_REJECTED", `HTTP ${res.status}`);
  }
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch (cause) {
    throw new NotetakerError("INTEGRATION_FAILED", "response is not JSON", { cause });
  }
}

/** A malformed answer from the other side may be a deploy in progress: retry. */
function parseBody<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new NotetakerError("INTEGRATION_FAILED", "unexpected response");
  return parsed.data;
}
