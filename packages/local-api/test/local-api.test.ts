import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotetakerCommand, NotetakerQuery, type NotetakerEvent, type Session } from "@notetaker/protocol";
import { ManualClock, NotetakerError, SequentialIds } from "@notetaker/core";
import { contractSession } from "@notetaker/core/testing";
import { NotetakerApiError, NotetakerClient } from "@notetaker/sdk";
import { ApiClientRegistry, hashToken, LocalApiServer, PAIRING_CODE_TTL_MS, type ApiClientsFile, type NotetakerHost } from "../src/index.js";

/** A stand-in for the desktop controller. */
function fakeHost() {
  const listeners = new Set<(e: NotetakerEvent) => void>();
  const sessions: Session[] = [contractSession("ses_1", 10, { status: "done" })];
  const commands: NotetakerCommand[] = [];
  const host: NotetakerHost = {
    async command(raw) {
      const parsed = NotetakerCommand.safeParse(raw);
      if (!parsed.success) return { ok: false, code: "INPUT_INVALID", message: "bad" };
      commands.push(parsed.data);
      if (parsed.data.type !== "session.start") return { ok: false, code: "SESSION_NOT_FOUND", message: "no" };
      return { ok: true, session: contractSession("ses_2", 20, { title: parsed.data.title }) };
    },
    async query(raw) {
      const q = NotetakerQuery.parse(raw);
      if (q.type === "sessions.list") return { ok: true, sessions: sessions.slice(0, q.limit) };
      const session = sessions.find((s) => s.id === q.sessionId);
      return session ? { ok: true, record: { session, segments: [] } } : { ok: false, code: "SESSION_NOT_FOUND", message: "no" };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (e: NotetakerEvent) => listeners.forEach((l) => l(e));
  return { host, commands, emit, listeners };
}

let servers: LocalApiServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

async function setup() {
  const clock = new ManualClock(1_000);
  let saved: ApiClientsFile | undefined;
  const clients = new ApiClientRegistry({ load: async () => saved, save: async (f) => void (saved = f) }, clock, new SequentialIds());
  const { host, commands, emit, listeners } = fakeHost();
  const server = new LocalApiServer({ host, clients, port: 0, heartbeatMs: 20 });
  servers.push(server);
  const port = await server.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  /** Pairs as a non-browser client. */
  const paired = async () => {
    const { code } = clients.createPairingCode();
    const { token } = await NotetakerClient.pair({ code, name: "test", baseUrl });
    return new NotetakerClient({ token, baseUrl });
  };
  return { clock, clients, commands, emit, listeners, baseUrl, port, paired, saved: () => saved };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e instanceof NotetakerApiError ? e.code : String(e)));

describe("local API with the sdk", () => {
  it("pairs once per code, then lists, reads and controls sessions", async () => {
    const { paired, commands, saved, clients, baseUrl } = await setup();
    const client = await paired();
    expect((await client.status()).compatible).toBe(true);
    expect((await client.listSessions()).map((s) => s.id)).toEqual(["ses_1"]);
    expect((await client.getSession("ses_1")).session.status).toBe("done");
    expect((await client.start({ title: "From the web" })).title).toBe("From the web");
    expect(commands[0]).toMatchObject({ type: "session.start", title: "From the web", profile: "meeting" });

    // Stored: a hash, never the token.
    const file = saved();
    expect(file?.clients).toHaveLength(1);
    expect(JSON.stringify(file)).not.toMatch(/"token"/);
    // The code was used up.
    expect(await codeOf(NotetakerClient.pair({ code: "000000", name: "x", baseUrl }))).toBe("PAIRING_FAILED");
    expect((await clients.list())[0]).toMatchObject({ name: "test", origin: null, lastUsedAt: 1_000 });
  });

  it("maps failures to codes and statuses", async () => {
    const { paired, baseUrl } = await setup();
    const client = await paired();
    expect(await codeOf(client.getSession("ses_x"))).toBe("SESSION_NOT_FOUND");
    expect(await codeOf(client.stop("ses_x"))).toBe("SESSION_NOT_FOUND");
    expect(await codeOf(client.command({ type: "session.explode" } as never))).toBe("INPUT_INVALID");
    expect(await codeOf(new NotetakerClient({ token: "nope-nope-nope-nope-nope", baseUrl }).listSessions())).toBe("API_UNAUTHORIZED");
    const res = await fetch(`${baseUrl}/v1/nothing`, { headers: { authorization: "Bearer x" } });
    expect(res.status).toBe(401); // auth comes before routing
    expect(await codeOf(new NotetakerClient({ token: "x", baseUrl: "http://127.0.0.1:1" }).listSessions())).toBe("NOT_RUNNING");
  });

  it("revoked clients lose access", async () => {
    const { paired, clients } = await setup();
    const client = await paired();
    const [view] = await clients.list();
    await clients.revoke(view!.id);
    expect(await codeOf(client.listSessions())).toBe("API_UNAUTHORIZED");
  });

  it("streams live events until unsubscribed", async () => {
    const { paired, emit, listeners } = await setup();
    const client = await paired();
    const got: NotetakerEvent[] = [];
    const stop = client.subscribe((e) => got.push(e));
    await until(() => listeners.size === 1);
    emit({ type: "session.paused", sessionId: "ses_1", at: 5 });
    emit({ type: "session.resumed", sessionId: "ses_1", at: 6 });
    await until(() => got.length === 2);
    expect(got.map((e) => e.type)).toEqual(["session.paused", "session.resumed"]);
    stop();
    await until(() => listeners.size === 0);
  });

  it("reports a rejected token on the stream and stops retrying", async () => {
    const { baseUrl } = await setup();
    const errors: string[] = [];
    new NotetakerClient({ token: "x".repeat(30), baseUrl }).subscribe(() => undefined, (e) => errors.push(e.code));
    await until(() => errors.length > 0);
    expect(errors).toEqual(["API_UNAUTHORIZED"]);
  });
});

describe("local API security", () => {
  it("rejects requests that don't name our host (DNS rebinding)", async () => {
    const { port } = await setup();
    const res = await rawRequest(port, "GET", "/v1/status", { host: "evil.example" });
    expect(res.status).toBe(421);
  });

  it("binds a token to the Origin it paired from; CORS only for paired origins", async () => {
    const { clients, baseUrl } = await setup();
    const { code } = clients.createPairingCode();
    // Pairing is open to any origin (it needs the code from the desktop app).
    const preflight = await fetch(`${baseUrl}/v1/pair`, {
      method: "OPTIONS",
      headers: { origin: "https://dualityheart.com", "access-control-request-private-network": "true" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-private-network")).toBe("true");
    const pairRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { origin: "https://dualityheart.com", "content-type": "application/json" },
      body: JSON.stringify({ code, name: "dualityheart" }),
    });
    expect(pairRes.headers.get("access-control-allow-origin")).toBe("https://dualityheart.com");
    const { token } = (await pairRes.json()) as { token: string };
    const auth = { authorization: `Bearer ${token}` };

    const ok = await fetch(`${baseUrl}/v1/sessions`, { headers: { ...auth, origin: "https://dualityheart.com" } });
    expect(ok.status).toBe(200);
    const elsewhere = await fetch(`${baseUrl}/v1/sessions`, { headers: { ...auth, origin: "https://evil.example" } });
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.headers.get("access-control-allow-origin")).toBeNull();
    const noOrigin = await fetch(`${baseUrl}/v1/sessions`, { headers: auth });
    expect(noOrigin.status).toBe(403); // a browser token can't be used outside the browser origin
    const badPreflight = await fetch(`${baseUrl}/v1/sessions`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    expect(badPreflight.status).toBe(403);
  });

  it("rejects bad bodies and oversized requests", async () => {
    const { paired, baseUrl } = await setup();
    await paired();
    const notJson = await fetch(`${baseUrl}/v1/pair`, { method: "POST", body: "{nope" });
    expect(notJson.status).toBe(400);
    const badShape = await fetch(`${baseUrl}/v1/pair`, { method: "POST", body: JSON.stringify({ code: "12", name: "" }) });
    expect(badShape.status).toBe(400);
    const huge = await fetch(`${baseUrl}/v1/pair`, { method: "POST", body: "x".repeat(70_000) });
    expect(huge.status).toBe(400);
  });
});

describe("ApiClientRegistry", () => {
  function registry() {
    const clock = new ManualClock(0);
    let saved: ApiClientsFile | undefined;
    const clients = new ApiClientRegistry({ load: async () => saved, save: async (f) => void (saved = f) }, clock, new SequentialIds());
    return { clock, clients, saved: () => saved };
  }
  const code = (e: unknown) => (e instanceof NotetakerError ? e.code : String(e));

  it("expires codes", async () => {
    const { clock, clients } = registry();
    const { code: c } = clients.createPairingCode();
    clock.advance(PAIRING_CODE_TTL_MS + 1);
    expect(await clients.pair(c, "x", null).catch(code)).toBe("PAIRING_FAILED");
  });

  it("locks pairing for a minute after five wrong codes, and burns the code", async () => {
    const { clock, clients } = registry();
    const { code: c } = clients.createPairingCode();
    const wrong = c === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) expect(await clients.pair(wrong, "x", null).catch(code)).toBe("PAIRING_FAILED");
    expect(await clients.pair(c, "x", null).catch(code)).toBe("PAIRING_LOCKED");
    clock.advance(60_000);
    expect(await clients.pair(c, "x", null).catch(code)).toBe("PAIRING_FAILED"); // the code was burned
    const fresh = clients.createPairingCode();
    expect(await clients.pair(fresh.code, "x", null)).toMatchObject({ clientId: "cli_1" });
  });

  it("stores only a SHA-256 of the token, and reloads clients from the store", async () => {
    const { clients, saved, clock } = registry();
    const { token } = await clients.pair(clients.createPairingCode().code, "script", null);
    expect(saved()?.clients[0]?.tokenHash).toBe(hashToken(token));
    const reloaded = new ApiClientRegistry({ load: async () => saved(), save: async () => undefined }, clock, new SequentialIds());
    expect(await reloaded.authenticate(token, null)).toMatchObject({ ok: true, client: { name: "script" } });
    expect(await reloaded.authenticate(token, "https://x.example")).toEqual({ ok: false, code: "API_FORBIDDEN_ORIGIN" });
    expect(await reloaded.allowedOrigins()).toEqual(new Set());
  });
});

/** Waits for something the server does over a real loopback socket. */
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 2_000, interval: 5 });

/** fetch can't set Host; plain http can. */
async function rawRequest(port: number, method: string, path: string, headers: Record<string, string>): Promise<{ status: number }> {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("local API on fallback ports", () => {
  let others: Server[] = [];
  afterEach(async () => {
    await Promise.all(others.map((s) => new Promise((r) => s.close(r))));
    others = [];
  });
  /** Another program on 127.0.0.1, answering every request the same way. */
  async function foreign(status: number, body: string): Promise<number> {
    const server = createServer((_, res) => res.writeHead(status, { "content-type": "application/json" }).end(body));
    others.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return (server.address() as AddressInfo).port;
  }
  /** A port nothing listens on: taken for a moment, then let go. */
  async function free(): Promise<number> {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    await new Promise((r) => server.close(r));
    return port;
  }
  function api(port: number | readonly number[], log: string[] = []) {
    const clients = new ApiClientRegistry({ load: async () => undefined, save: async () => undefined }, new ManualClock(1_000), new SequentialIds());
    const server = new LocalApiServer({ host: fakeHost().host, clients, port, log: (m) => log.push(m) });
    servers.push(server);
    return { server, clients };
  }

  it("says who it is without a token, also to a website that has not paired", async () => {
    const { baseUrl } = await setup();
    const res = await fetch(`${baseUrl}/v1/hello`, { headers: { origin: "https://dualityheart.com" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://dualityheart.com");
    expect(await res.json()).toEqual({ app: "notetaker", protocolVersion: 1 });
    // Only asking: nothing else opens up, and no pairing attempt is used.
    expect((await fetch(`${baseUrl}/v1/hello`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${baseUrl}/v1/sessions`, { headers: { origin: "https://dualityheart.com" } })).status).toBe(403);
  });

  it("starts on the next port when another program holds the first, and a paired client finds it", async () => {
    const taken = await foreign(200, JSON.stringify({ hello: "I am something else" }));
    const next = await free();
    const log: string[] = [];
    const { server, clients } = api([taken, next], log);
    expect(await server.listen()).toBe(next);
    expect(log).toEqual([`local-api: port ${taken} is not free`]);

    // The client goes by the same list: the foreign program's open port is not taken for the notetaker.
    const baseUrl = await NotetakerClient.discover({ ports: [taken, next] });
    expect(baseUrl).toBe(`http://127.0.0.1:${next}`);
    const { token } = await NotetakerClient.pair({ code: clients.createPairingCode().code, name: "test", baseUrl });
    expect((await new NotetakerClient({ token, baseUrl }).status()).compatible).toBe(true);

    // The app comes back on another port: the same token works where it is found again.
    await server.close();
    const moved = await free();
    const again = new LocalApiServer({ host: fakeHost().host, clients, port: [taken, moved] });
    servers.push(again);
    expect(await again.listen()).toBe(moved);
    expect(await codeOf(new NotetakerClient({ token, baseUrl }).status())).toBe("NOT_RUNNING");
    const found = await NotetakerClient.discover({ ports: [taken, next, moved] });
    expect(found).toBe(`http://127.0.0.1:${moved}`);
    expect((await new NotetakerClient({ token, baseUrl: found }).status()).clientId).toBeTruthy();
  });

  it("says by code that every port is taken", async () => {
    const a = await foreign(200, "{}");
    const b = await foreign(200, "{}");
    await expect(api([a, b]).server.listen()).rejects.toMatchObject({ code: "API_PORTS_TAKEN" });
    await expect(api([]).server.listen()).rejects.toMatchObject({ code: "API_PORTS_TAKEN" });
  });

  it("does not take a foreign program for the notetaker, whatever it answers", async () => {
    const ports = [
      await foreign(200, JSON.stringify({ app: "something-else", protocolVersion: 1 })),
      await foreign(200, "<html>hello</html>"),
      await foreign(404, JSON.stringify({ app: "notetaker", protocolVersion: 1 })),
      await foreign(200, JSON.stringify({ app: "notetaker" })),
      await free(),
    ];
    expect(await codeOf(NotetakerClient.discover({ ports }))).toBe("NOT_RUNNING");
    expect(await codeOf(NotetakerClient.discover({ ports: [] }))).toBe("NOT_RUNNING");
  });

  it("prefers the earlier port when two answer, and gives up on one that never answers", async () => {
    const first = api(0);
    const second = api(0);
    const one = await first.server.listen();
    const two = await second.server.listen();
    expect(await NotetakerClient.discover({ ports: [two, one] })).toBe(`http://127.0.0.1:${two}`);
    // A program that accepts the connection and says nothing.
    const silent = createServer(() => undefined);
    others.push(silent);
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    const started = Date.now();
    expect(await NotetakerClient.discover({ ports: [(silent.address() as AddressInfo).port, one], timeoutMs: 200 })).toBe(`http://127.0.0.1:${one}`);
    expect(Date.now() - started).toBeLessThan(1_500);
    silent.closeAllConnections();
  });

  it("goes by one shared list, the usual port first", async () => {
    const { LOCAL_API_PORT, LOCAL_API_PORTS } = await import("@notetaker/protocol");
    expect(LOCAL_API_PORTS[0]).toBe(LOCAL_API_PORT);
    expect(LOCAL_API_PORT).toBe(47913);
    expect(new Set(LOCAL_API_PORTS).size).toBe(LOCAL_API_PORTS.length);
    expect(LOCAL_API_PORTS.every((p) => Number.isInteger(p) && p > 1024 && p < 65536)).toBe(true);
  });
});
