/**
 * Client for the notetaker's local API (ARCHITECTURE.md: integration model,
 * control/read). Runs in browsers and Node: it only needs `fetch`. Every
 * response is validated with the protocol schemas (rule 6), so a wrapper
 * can trust what it gets.
 *
 * ```ts
 * const baseUrl = await NotetakerClient.discover();
 * const { token } = await NotetakerClient.pair({ code: "123456", name: "dualityheart", baseUrl });
 * const client = new NotetakerClient({ token, baseUrl });
 * const session = await client.start({ title: "Session 12", profile: "ttrpg-session" });
 * const stop = client.subscribe((event) => render(event));
 * ```
 */
import { z } from "zod";
import {
  ApiError,
  HelloResponse,
  LOCAL_API_PORT,
  LOCAL_API_PORTS,
  NotetakerEvent,
  PairResponse,
  PROTOCOL_VERSION,
  Session,
  SessionRecord,
  type NotetakerCommand,
} from "@notetaker/protocol";

/** A command as sent: fields with defaults may be left out. */
export type CommandInput = z.input<typeof NotetakerCommand>;
export type StartInput = Omit<Extract<CommandInput, { type: "session.start" }>, "type">;

export interface ClientOptions {
  token: string;
  /** Default http://127.0.0.1:47913 */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** A failed call. `code` is the notetaker's error code (e.g. SESSION_NOT_FOUND,
 *  API_UNAUTHORIZED), or NOT_RUNNING when the app can't be reached. */
export class NotetakerApiError extends Error {
  override readonly name = "NotetakerApiError";
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export const DEFAULT_BASE_URL = `http://127.0.0.1:${LOCAL_API_PORT}`;
/** How long a port gets to answer before it counts as not the notetaker. */
const HELLO_TIMEOUT_MS = 1_500;


export class NotetakerClient {
  private readonly baseUrl: string;
  private readonly fetch: typeof fetch;

  constructor(private readonly opts: ClientOptions) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Finds the notetaker: it listens on the first free port of a fixed list
   * (`LOCAL_API_PORTS`), so another program may hold the usual one. Every
   * port is asked who is there, and only an answer that says "notetaker"
   * counts: an open port of another program does not. Resolves to the base
   * URL of the first such port in the list's order; rejects with
   * NOT_RUNNING when none answers. Ask again after NOT_RUNNING on a call:
   * the app may have come back on another port. A token is good on any of
   * them.
   */
  static async discover(input: { fetch?: typeof fetch; ports?: readonly number[]; timeoutMs?: number } = {}): Promise<string> {
    const f = input.fetch ?? globalThis.fetch.bind(globalThis);
    const urls = (input.ports ?? LOCAL_API_PORTS).map((port) => `http://127.0.0.1:${port}`);
    // Asked together, so a silent port costs one wait, not one each.
    const found = await Promise.all(urls.map((url) => isNotetaker(f, url, input.timeoutMs ?? HELLO_TIMEOUT_MS)));
    const baseUrl = urls[found.indexOf(true)];
    if (baseUrl === undefined) throw new NotetakerApiError("NOT_RUNNING", "The notetaker app isn't running (or isn't reachable on this computer).");
    return baseUrl;
  }

  /** Exchanges the 6-digit code shown in the notetaker for a token. Keep the
   *  token secret; it controls the microphone. */
  static async pair(input: { code: string; name: string; baseUrl?: string; fetch?: typeof fetch }): Promise<PairResponse> {
    const f = input.fetch ?? globalThis.fetch.bind(globalThis);
    const res = await call(f, `${input.baseUrl ?? DEFAULT_BASE_URL}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: input.code, name: input.name }),
    });
    return parse(PairResponse, await res.json());
  }

  async status(): Promise<{ protocolVersion: number; clientId: string; compatible: boolean }> {
    const body = parse(z.object({ protocolVersion: z.number(), clientId: z.string() }), await this.get("/v1/status"));
    return { ...body, compatible: body.protocolVersion === PROTOCOL_VERSION };
  }

  async listSessions(limit?: number): Promise<Session[]> {
    const query = limit === undefined ? "" : `?limit=${limit}`;
    return parse(z.object({ sessions: z.array(Session) }), await this.get(`/v1/sessions${query}`)).sessions;
  }

  async getSession(sessionId: string): Promise<SessionRecord> {
    return parse(z.object({ record: SessionRecord }), await this.get(`/v1/sessions/${encodeURIComponent(sessionId)}`)).record;
  }

  start(input: StartInput = {}): Promise<Session> {
    return this.command({ type: "session.start", ...input });
  }
  pause(sessionId: string): Promise<Session> {
    return this.command({ type: "session.pause", sessionId });
  }
  resume(sessionId: string): Promise<Session> {
    return this.command({ type: "session.resume", sessionId });
  }
  /** Goes on recording a session that was interrupted. */
  continue(sessionId: string): Promise<Session> {
    return this.command({ type: "session.continue", sessionId });
  }
  stop(sessionId: string): Promise<Session> {
    return this.command({ type: "session.stop", sessionId });
  }

  async command(command: CommandInput): Promise<Session> {
    const res = await call(this.fetch, `${this.baseUrl}/v1/commands`, {
      method: "POST",
      headers: { ...this.auth(), "content-type": "application/json" },
      body: JSON.stringify(command),
    });
    return parse(z.object({ session: Session }), await res.json()).session;
  }

  /**
   * Live events until the returned function is called. Reconnects after a
   * drop (the app restarting) with a growing delay; `onError` hears about
   * drops and invalid events but the stream keeps going.
   */
  subscribe(onEvent: (event: NotetakerEvent) => void, onError?: (error: NotetakerApiError) => void): () => void {
    const controller = new AbortController();
    void this.stream(onEvent, onError, controller.signal);
    return () => controller.abort();
  }

  // ------------------------------------------------------------- internals

  private auth(): Record<string, string> {
    return { authorization: `Bearer ${this.opts.token}` };
  }

  private async get(path: string): Promise<unknown> {
    const res = await call(this.fetch, `${this.baseUrl}${path}`, { headers: this.auth() });
    return res.json();
  }

  private async stream(onEvent: (e: NotetakerEvent) => void, onError: ((e: NotetakerApiError) => void) | undefined, signal: AbortSignal): Promise<void> {
    let delay = 500;
    while (!signal.aborted) {
      try {
        const res = await call(this.fetch, `${this.baseUrl}/v1/events`, { headers: this.auth(), signal });
        delay = 500;
        await readSse(res, signal, (data) => {
          const parsed = NotetakerEvent.safeParse(safeJson(data));
          if (parsed.success) onEvent(parsed.data);
          else onError?.(new NotetakerApiError("INVALID_RESPONSE", "The notetaker sent an event this client doesn't understand."));
        });
      } catch (e) {
        if (signal.aborted) return;
        const err = e instanceof NotetakerApiError ? e : new NotetakerApiError("NOT_RUNNING", "Lost the connection to the notetaker.");
        onError?.(err);
        // A rejected token won't start working by retrying.
        if (err.code === "API_UNAUTHORIZED" || err.code === "API_FORBIDDEN_ORIGIN") return;
      }
      if (signal.aborted) return;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15_000);
    }
  }
}

/** Whether the program at this address says it is the notetaker. */
async function isNotetaker(f: typeof fetch, baseUrl: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await f(`${baseUrl}/v1/hello`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok && HelloResponse.safeParse(safeJson(await res.text())).success;
  } catch {
    return false;
  }
}

async function call(f: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await f(url, init);
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new NotetakerApiError("NOT_RUNNING", "The notetaker app isn't running (or isn't reachable on this computer).");
  }
  if (res.ok) return res;
  const body = ApiError.safeParse(safeJson(await res.text()));
  if (body.success) throw new NotetakerApiError(body.data.error.code, body.data.error.message, res.status);
  throw new NotetakerApiError("HTTP_ERROR", `The notetaker answered ${res.status}.`, res.status);
}

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new NotetakerApiError("INVALID_RESPONSE", "The notetaker sent a response this client doesn't understand.");
  return parsed.data;
}

function safeJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Minimal text/event-stream reader: calls `onData` per event's data. */
async function readSse(res: Response, signal: AbortSignal, onData: (data: string) => void): Promise<void> {
  if (!res.body) return;
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data !== "") onData(data);
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!signal.aborted) throw new NotetakerApiError("NOT_RUNNING", "The notetaker closed the event stream.");
}
