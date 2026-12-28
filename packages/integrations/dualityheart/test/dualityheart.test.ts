import { describe, expect, it } from "vitest";
import { errorCode } from "@notetaker/core";
import { contractSession, describeIntegrationContract } from "@notetaker/core/testing";
import { PUSH_PATHS, PushConnection, PushRequest, type Delivery } from "@notetaker/protocol";
import { DualityheartIntegration, formatConnectionCode, HttpPushClient, parseConnectionCode, type Fetch, overseerSummary } from "../src/index.js";

const conn: PushConnection = { url: "https://happy-otter-123.convex.site", token: "dhn_0123456789abcdef0123" };

/** A receiver that follows HTTP push v1 the way the Convex side must. */
class StubReceiver {
  readonly applied = new Map<string, PushRequest>();
  readonly requests: { url: string; init: RequestInit }[] = [];
  /** The session's lines by seq, and the transcript version they belong to. */
  readonly lines = new Map<number, string>();
  private version = 0;
  /** Replace to simulate a broken server. */
  respond: ((url: string, init: RequestInit) => Response | Promise<Response>) | undefined;

  fetch: Fetch = async (url, init) => {
    this.requests.push({ url, init });
    if (this.respond) return this.respond(url, init);
    const headers = new Headers(init.headers);
    if (headers.get("Authorization") !== `Bearer ${conn.token}`) return new Response("", { status: 401 });
    if (url === conn.url + PUSH_PATHS.connection && init.method === "GET") {
      return Response.json({ schemaVersion: 1, target: { kind: "campaign", name: "Ashfall" } });
    }
    if (url === conn.url + PUSH_PATHS.deliveries && init.method === "POST") {
      const body = PushRequest.safeParse(typeof init.body === "string" ? JSON.parse(init.body) : undefined);
      const key = headers.get("Idempotency-Key");
      if (!body.success || key !== body.data.delivery.idempotencyKey) return new Response("", { status: 400 });
      const duplicate = this.applied.has(key);
      if (!duplicate) this.applied.set(key, body.data);
      if (!duplicate && body.data.delivery.kind === "segments") this.keepLines(body.data.delivery);
      return Response.json({ ok: true, duplicate });
    }
    return new Response("", { status: 404 });
  };

  /** A higher version replaces every line; a lower one is dropped; a known seq is never overwritten. */
  private keepLines(d: Extract<Delivery, { kind: "segments" }>): void {
    const version = d.transcriptVersion ?? 0;
    if (version < this.version) return;
    if (version > this.version) this.lines.clear();
    this.version = version;
    for (const s of d.segments) if (!this.lines.has(s.seq)) this.lines.set(s.seq, `${s.speaker ?? ""}: ${s.text}`);
  }
}

/** `null`: not connected. */
function setup(connected: PushConnection | null = conn) {
  const receiver = new StubReceiver();
  const client = new HttpPushClient(receiver.fetch, 1_000);
  const integration = new DualityheartIntegration({
    client,
    connection: () => Promise.resolve(connected ?? undefined),
    isConnected: () => connected !== null,
  });
  return { receiver, client, integration };
}

const session = contractSession("ses_dh", 1, { profile: "ttrpg-session", shareWith: ["dualityheart"] });
const start: Delivery = { kind: "session.start", idempotencyKey: "ses_dh:start", session };

describeIntegrationContract("dualityheart (stub receiver)", {
  session,
  makeIntegration: () => {
    const { integration, receiver } = setup();
    return Promise.resolve({ integration, effects: () => Promise.resolve(receiver.applied.size) });
  },
});

describe("DualityheartIntegration", () => {
  it("replaces the lines of a session that is sent again", async () => {
    const { integration, receiver } = setup();
    const line = (seq: number, text: string, speaker: string) => ({ id: `seg_${seq}_${text}`, sessionId: session.id, seq, channel: "mic" as const, speaker, text, startMs: seq * 1_000, endMs: seq * 1_000 + 500 });
    const batch = (key: string, transcriptVersion: number | undefined, segments: ReturnType<typeof line>[]): Delivery => ({ kind: "segments", idempotencyKey: key, session, segments, ...(transcriptVersion !== undefined && { transcriptVersion }) });
    // Shared live, then sent whole with names, then transcribed again (shorter) and sent once more.
    await integration.onSegments(batch("live", undefined, [line(0, "old a", "Speaker 1"), line(1, "old b", "Speaker 2"), line(2, "old c", "Speaker 1")]));
    await integration.onSegments(batch("v100", 100, [line(0, "old a", "Ана"), line(1, "old b", "Бојан"), line(2, "old c", "Ана")]));
    expect([...receiver.lines.values()]).toEqual(["Ана: old a", "Бојан: old b", "Ана: old c"]);
    await integration.onSegments(batch("v200-a", 200, [line(0, "new a", "Ана")]));
    await integration.onSegments(batch("v200-b", 200, [line(1, "new b", "Бојан")]));
    expect([...receiver.lines.values()]).toEqual(["Ана: new a", "Бојан: new b"]);
    // A batch of the earlier sending that arrives late changes nothing.
    await integration.onSegments(batch("v100-late", 100, [line(2, "old c", "Ана")]));
    expect(receiver.lines.size).toBe(2);
  });

  it("posts the delivery with its idempotency key and the bearer token", async () => {
    const { integration, receiver } = setup();
    await integration.onSessionStart(start);
    const [req] = receiver.requests;
    expect(req?.url).toBe("https://happy-otter-123.convex.site/notetaker/v1/deliveries");
    const headers = new Headers(req?.init.headers);
    expect(headers.get("Idempotency-Key")).toBe("ses_dh:start");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(receiver.applied.get("ses_dh:start")?.delivery).toEqual(start);
  });

  it("accepts sessions only while connected", () => {
    expect(setup().integration.accepts()).toBe(true);
    expect(setup(null).integration.accepts()).toBe(false);
  });

  it("rejects a delivery when the connection was removed mid-session", async () => {
    const { integration, receiver } = setup(null);
    await expect(integration.onSessionStart(start)).rejects.toSatisfy((e) => errorCode(e) === "INTEGRATION_REJECTED");
    expect(receiver.requests).toHaveLength(0);
  });
});

describe("HttpPushClient", () => {
  const codeOf = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => errorCode(e));

  it("reads what the token is connected to", async () => {
    const { client } = setup();
    expect(await client.connectionInfo(conn)).toEqual({ schemaVersion: 1, target: { kind: "campaign", name: "Ashfall" } });
  });

  it("treats a revoked token as rejected (no retry)", async () => {
    const { client } = setup();
    expect(await codeOf(client.connectionInfo({ ...conn, token: "dhn_revoked_000000000000" }))).toBe("INTEGRATION_REJECTED");
  });

  it.each([
    [500, "INTEGRATION_FAILED"],
    [503, "INTEGRATION_FAILED"],
    [429, "INTEGRATION_FAILED"],
    [408, "INTEGRATION_FAILED"],
    [400, "INTEGRATION_REJECTED"],
    [403, "INTEGRATION_REJECTED"],
    [404, "INTEGRATION_REJECTED"],
    [410, "INTEGRATION_REJECTED"],
  ])("maps HTTP %i to %s", async (status, code) => {
    const { client, receiver } = setup();
    receiver.respond = () => new Response("nope", { status });
    expect(await codeOf(client.push(conn, start))).toBe(code);
  });

  it("retries network errors and timeouts", async () => {
    const { client, receiver } = setup();
    receiver.respond = () => Promise.reject(new TypeError("fetch failed"));
    expect(await codeOf(client.push(conn, start))).toBe("INTEGRATION_FAILED");
  });

  it("retries a 2xx answer that isn't the expected shape", async () => {
    const { client, receiver } = setup();
    receiver.respond = () => new Response("<html>deploying</html>", { status: 200 });
    expect(await codeOf(client.push(conn, start))).toBe("INTEGRATION_FAILED");
    receiver.respond = () => Response.json({ ok: "yes" });
    expect(await codeOf(client.push(conn, start))).toBe("INTEGRATION_FAILED");
  });

  it("never follows redirects (the token must not travel elsewhere)", async () => {
    const { client, receiver } = setup();
    await client.push(conn, start);
    expect(receiver.requests[0]?.init.redirect).toBe("error");
  });
});

describe("connection code", () => {
  it("round-trips a connection", () => {
    expect(parseConnectionCode(`  ${formatConnectionCode(conn)}\n`)).toEqual(conn);
  });

  it("drops a trailing slash from the url", () => {
    expect(parseConnectionCode(formatConnectionCode({ ...conn, url: `${conn.url}/` })).url).toBe(conn.url);
  });

  it.each([
    ["no prefix", "abc"],
    ["not base64url", "dh1.$$$"],
    ["not JSON", `dh1.${btoa("hello").replace(/=+$/, "")}`],
    ["plain http to a remote host", formatConnectionCode({ url: "http://evil.example", token: conn.token })],
    ["short token", formatConnectionCode({ url: conn.url, token: "short" })],
  ])("refuses %s", (_label, code) => {
    let caught: unknown;
    try {
      parseConnectionCode(code);
    } catch (e) {
      caught = e;
    }
    expect(errorCode(caught)).toBe("INTEGRATION_CODE_INVALID");
  });

  it("allows plain http on loopback for a local Convex backend", () => {
    expect(PushConnection.safeParse({ url: "http://127.0.0.1:3211", token: conn.token }).success).toBe(true);
  });
});

describe("overseerSummary", () => {
  const summary = { sessionId: "s", keynote: "Key.", overview: "Story.", sections: [{ key: "loot", title: "Loot", items: [] }, { key: "npcs", title: "NPCs", items: [{ text: "Goran", sourceSegmentIds: [] }] }], createdAt: 1 };
  const chapter = { title: "The mill", firstSeq: 0, lastSeq: 1, startMs: 65_000, endMs: 70_000, brief: "They arrive.", details: [] };
  it("puts the keynote and the chapters where the Overseer shows them", () => {
    const s = overseerSummary({ ...summary, chapters: [chapter] });
    expect(s.overview).toBe("Key.\n\nStory.");
    expect(s.sections.map((x) => [x.key, x.items[0]?.text])).toEqual([["chapters", "01:05 The mill: They arrive."], ["npcs", "Goran"]]);
  });
  it("ends a long overview at a sentence", () => {
    const { overview } = overseerSummary({ ...summary, overview: "One sentence here. ".repeat(400) });
    expect(overview.length).toBeLessThanOrEqual(4_000);
    expect(overview.endsWith("here.…")).toBe(true);
  });
});
