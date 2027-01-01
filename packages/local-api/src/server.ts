import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PairRequest, PROTOCOL_VERSION, type HelloResponse, type NotetakerEvent } from "@notetaker/protocol";
import { errorCode, errorMessages, NotetakerError, type NotetakerErrorCode } from "@notetaker/core";
import type { ApiClientRegistry } from "./clients.js";

/** A result from the app: what the desktop controller returns. */
export type HostResult = { ok: true } & Record<string, unknown>;
export type HostFailure = { ok: false; code: NotetakerErrorCode; message: string };

/** What the local API needs from the app (rule A3: a port, not the controller). */
export interface NotetakerHost {
  command(raw: unknown): Promise<HostResult | HostFailure>;
  query(raw: unknown): Promise<HostResult | HostFailure>;
  /** Live events; returns the unsubscribe function. */
  subscribe(listener: (event: NotetakerEvent) => void): () => void;
}

export interface LocalApiOptions {
  host: NotetakerHost;
  clients: ApiClientRegistry;
  /** The port, or the ports to try in order: the first that is free is
   *  used. 0 picks any free port (tests). */
  port: number | readonly number[];
  /** SSE keep-alive comment interval. */
  heartbeatMs?: number;
  log?: (message: string) => void;
}

const MAX_BODY = 64 * 1024;

/** HTTP status per error code; anything not listed is 422. */
const STATUS: Partial<Record<NotetakerErrorCode, number>> = {
  INPUT_INVALID: 400,
  API_UNAUTHORIZED: 401,
  PAIRING_FAILED: 401,
  API_FORBIDDEN_ORIGIN: 403,
  API_NOT_FOUND: 404,
  SESSION_NOT_FOUND: 404,
  SESSION_ALREADY_ACTIVE: 409,
  SESSION_BAD_TRANSITION: 409,
  SESSION_CANT_CONTINUE: 409,
  PAIRING_LOCKED: 429,
};

class HttpError extends Error {
  constructor(readonly code: NotetakerErrorCode) {
    super(errorMessages[code]);
  }
}

/**
 * The local API (rule 10, S3): HTTP on 127.0.0.1 only. Every request must
 * name our own host (blocks DNS rebinding); browser requests must come
 * from an Origin a client paired from; every endpoint but pairing needs a
 * bearer token. Bodies are validated by the host with the protocol schemas.
 *
 *   GET  /v1/hello             -> { app: "notetaker", protocolVersion } (no token)
 *   POST /v1/pair              { code, name } -> { clientId, token }
 *   GET  /v1/status            -> { protocolVersion, clientId }
 *   GET  /v1/sessions?limit=N  -> { sessions }
 *   GET  /v1/sessions/:id      -> { record }
 *   POST /v1/commands          NotetakerCommand -> { session }
 *   GET  /v1/events            text/event-stream of NotetakerEvent
 */
export class LocalApiServer {
  private server: Server | undefined;
  private readonly streams = new Set<ServerResponse>();
  private port = 0;

  constructor(private readonly opts: LocalApiOptions) {}

  /** Listens on the first of its ports that is free. Rejects with
   *  API_PORTS_TAKEN when other programs hold them all. */
  async listen(): Promise<number> {
    const ports = typeof this.opts.port === "number" ? [this.opts.port] : this.opts.port;
    for (const port of ports) {
      try {
        return await this.listenOn(port);
      } catch (e) {
        // Taken, or kept back by the system (Windows answers EACCES for a reserved range).
        const code = e instanceof Error && "code" in e ? e.code : undefined;
        if (code !== "EADDRINUSE" && code !== "EACCES") throw e;
        this.opts.log?.(`local-api: port ${port} is not free`);
      }
    }
    throw new NotetakerError("API_PORTS_TAKEN");
  }

  private async listenOn(port: number): Promise<number> {
    const server = createServer((req, res) => {
      void this.route(req, res).catch((e: unknown) => {
        this.opts.log?.(`local-api: ${e instanceof Error ? e.message : String(e)}`);
        if (res.headersSent) res.end();
        else if (e instanceof HttpError) this.fail(res, e.code);
        else this.json(res, 500, { error: { code: "INTERNAL", message: "The notetaker hit an unexpected error." } });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  async close(): Promise<void> {
    for (const res of this.streams) res.end();
    this.streams.clear();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // ------------------------------------------------------------- internals

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS rebinding: a page on evil.example resolving to 127.0.0.1 sends Host: evil.example.
    const hostHeader = req.headers.host ?? "";
    if (hostHeader !== `127.0.0.1:${this.port}` && hostHeader !== `localhost:${this.port}`) {
      return this.fail(res, "API_FORBIDDEN_ORIGIN", 421);
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    const origin = req.headers.origin ?? null;
    const isPair = url.pathname === "/v1/pair";
    const isHello = url.pathname === "/v1/hello";

    // CORS: pairing is open to any web origin (it needs the code from the
    // desktop app), and so is asking who is there, which says no more than
    // an answer to a wrong pairing code does and costs no attempt;
    // everything else only to origins a client paired from.
    const corsOk = origin === null || isPair || isHello || (await this.opts.clients.allowedOrigins()).has(origin);
    if (origin && corsOk) this.cors(req, res, origin);
    if (req.method === "OPTIONS") {
      res.writeHead(corsOk ? 204 : 403).end();
      return;
    }
    if (!corsOk) return this.fail(res, "API_FORBIDDEN_ORIGIN");

    if (isPair && req.method === "POST") return this.pair(req, res, origin);
    if (isHello && req.method === "GET") return this.json(res, 200, { app: "notetaker", protocolVersion: PROTOCOL_VERSION } satisfies HelloResponse);

    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return this.fail(res, "API_UNAUTHORIZED");
    const auth = await this.opts.clients.authenticate(token, origin);
    if (!auth.ok) return this.fail(res, auth.code);

    const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && url.pathname === "/v1/status") {
      return this.json(res, 200, { protocolVersion: PROTOCOL_VERSION, clientId: auth.client.id });
    }
    if (req.method === "GET" && url.pathname === "/v1/sessions") {
      const limit = url.searchParams.get("limit");
      return this.reply(res, await this.opts.host.query({ type: "sessions.list", ...(limit !== null && { limit: Number(limit) }) }));
    }
    if (req.method === "GET" && sessionMatch) {
      return this.reply(res, await this.opts.host.query({ type: "sessions.get", sessionId: decodeURIComponent(sessionMatch[1] ?? "") }));
    }
    if (req.method === "POST" && url.pathname === "/v1/commands") {
      return this.reply(res, await this.opts.host.command(await readJson(req)));
    }
    if (req.method === "GET" && url.pathname === "/v1/events") return this.events(req, res);
    return this.fail(res, "API_NOT_FOUND");
  }

  private async pair(req: IncomingMessage, res: ServerResponse, origin: string | null): Promise<void> {
    const parsed = PairRequest.safeParse(await readJson(req));
    if (!parsed.success) return this.fail(res, "INPUT_INVALID");
    try {
      const { clientId, token } = await this.opts.clients.pair(parsed.data.code, parsed.data.name, origin);
      this.opts.log?.(`local-api: paired "${parsed.data.name}" from ${origin ?? "a non-browser client"}`);
      return this.json(res, 200, { clientId, token });
    } catch (e) {
      const code = errorCode(e);
      if (code === "PAIRING_FAILED" || code === "PAIRING_LOCKED") return this.fail(res, code);
      throw e;
    }
  }

  private events(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": connected\n\n");
    this.streams.add(res);
    const unsubscribe = this.opts.host.subscribe((event) => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(": ping\n\n"), this.opts.heartbeatMs ?? 15_000);
    heartbeat.unref();
    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      this.streams.delete(res);
    });
  }

  private reply(res: ServerResponse, result: HostResult | HostFailure): void {
    if (!result.ok) return this.fail(res, result.code);
    const body: Record<string, unknown> = { ...result };
    delete body.ok;
    this.json(res, 200, body);
  }

  private cors(req: IncomingMessage, res: ServerResponse, origin: string): void {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
    res.setHeader("access-control-allow-methods", "GET, POST");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-max-age", "600");
    // Chrome's Private Network Access: a public site calling 127.0.0.1.
    if (req.headers["access-control-request-private-network"] === "true") {
      res.setHeader("access-control-allow-private-network", "true");
    }
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }

  private fail(res: ServerResponse, code: NotetakerErrorCode, status = STATUS[code] ?? 422): void {
    this.json(res, status, { error: { code, message: errorMessages[code] } });
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY) throw new HttpError("INPUT_INVALID");
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError("INPUT_INVALID");
  }
}
