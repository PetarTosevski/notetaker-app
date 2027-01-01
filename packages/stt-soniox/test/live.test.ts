import { describe, expect, it } from "vitest";
import { errorCode, type AudioFrame, type SttGap, type SttResult } from "@notetaker/core";
import { describeSttEngineContract } from "@notetaker/core/testing";
import { SonioxLiveEngine, type LiveSocketEvents } from "../src/index.js";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const frame = (ms: number, channel: "mic" | "system" = "mic"): AudioFrame => ({ channel, sampleRate: 16_000, samples: new Int16Array(16 * ms).fill(1_000) });
const tok = (text: string, start_ms: number, end_ms: number, is_final = true, language = "mk") => ({ text, start_ms, end_ms, is_final, language, confidence: 0.9 });

interface Fake {
  url: string;
  protocols: string[];
  headers: Record<string, string> | undefined;
  events: LiveSocketEvents;
  /** Text messages it got, parsed; "" is the end of the stream. */
  texts: unknown[];
  audioBytes: number;
  closed: boolean;
  say(message: object): void;
  drop(): void;
}

/** A stand-in for Soniox's live service. `answer` is called for every text
 *  message a connection gets. */
function service(o: { answer?: (c: Fake, message: unknown) => void; refuse?: number; neverOpens?: boolean; apiKey?: string } = {}) {
  const connections: Fake[] = [];
  const idle: (() => void)[] = [];
  const timers: (() => void)[] = [];
  const answer =
    o.answer ??
    ((c, message) => {
      // The usual service: words on finalize, the rest at the end.
      if (message === "") c.say({ tokens: [tok(" край", 3_000, 3_400), tok(".", 3_400, 3_410)], finished: true });
      else if ((message as { type?: string }).type === "finalize") c.say({ tokens: [tok("Добар", 200, 500), tok(" ден", 500, 900), tok(".", 900, 910), tok("<fin>", 0, 0)] });
    });
  const engine = new SonioxLiveEngine({
    apiKey: o.apiKey ?? "key-1",
    glossary: ["Никта"],
    connect: (url, protocols, events, headers) => {
      const c: Fake = {
        url,
        protocols,
        headers,
        events,
        texts: [],
        audioBytes: 0,
        closed: false,
        say: (message) => void (c.closed || events.message(JSON.stringify(message))),
        drop: () => {
          if (c.closed) return;
          c.closed = true;
          events.close();
        },
      };
      connections.push(c);
      void tick().then(() => {
        if (o.neverOpens) return;
        events.open();
        if (o.refuse !== undefined) {
          c.say({ tokens: [], error_code: o.refuse, error_type: o.refuse === 402 ? "organization_balance_exhausted" : "unauthenticated", error_message: "secret words" });
          c.drop();
        }
      });
      return {
        send: (data) => {
          if (c.closed) return;
          if (typeof data !== "string") return void (c.audioBytes += data.byteLength);
          const message: unknown = data === "" ? "" : JSON.parse(data);
          c.texts.push(message);
          if (c.texts.length > 1) answer(c, message);
        },
        close: () => c.drop(),
      };
    },
    every: (_ms, fn) => (idle.push(fn), () => undefined),
    after: (_ms, fn) => (timers.push(fn), () => void timers.splice(timers.indexOf(fn), 1)),
  });
  const results: SttResult[] = [];
  const errors: { error: Error; fatal: boolean }[] = [];
  const gaps: SttGap[] = [];
  const open = (channels: ("mic" | "system")[] = ["mic"], languages = ["mk", "en"]) =>
    engine.open({ sampleRate: 16_000, channels, languages }, { onResult: (r) => results.push(r), onError: (error, fatal) => errors.push({ error, fatal }), onGap: (g) => gaps.push(g) });
  return { engine, connections, results, errors, gaps, open, idleCheck: () => idle.forEach((f) => f()), runTimers: () => timers.splice(0).forEach((f) => f()), finals: () => results.filter((r) => r.isFinal).map((r) => [r.text, r.startMs, r.endMs]) };
}

describeSttEngineContract("soniox-live", {
  makeEngine: () => service().engine,
  speech: [frame(500), frame(500)],
});

describe("SonioxLiveEngine", () => {
  it("connects with the key on the connection, describes the audio, and sends it as it comes", async () => {
    const s = service();
    const stream = await s.open();
    expect(s.connections).toHaveLength(0);
    stream.push(frame(100));
    stream.push(frame(100));
    await tick();
    stream.push(frame(100));
    const [c] = s.connections;
    expect(c!.url).toBe("wss://stt-rt.soniox.com/transcribe-websocket");
    expect(c!.protocols).toEqual(["soniox-api-key", "key-1"]);
    expect(c!.texts[0]).toEqual({ model: "stt-rt-v6", audio_format: "pcm_s16le", sample_rate: 16_000, num_channels: 1, language_hints: ["mk", "en"], enable_language_identification: true, enable_endpoint_detection: true, context: { terms: ["Никта"] } });
    expect(JSON.stringify(c!.texts)).not.toContain("key-1");
    expect(c!.audioBytes).toBe(3 * 1_600 * 2);
    await stream.close();
  });

  it("sends a key that a subprotocol can't carry in a header instead", async () => {
    const s = service({ apiKey: "key/with+odd=chars" });
    const stream = await s.open();
    stream.push(frame(100));
    await tick();
    expect(s.connections[0]).toMatchObject({ protocols: [], headers: { Authorization: "Bearer key/with+odd=chars" } });
    expect(JSON.stringify(s.connections[0]!.texts)).not.toContain("odd");
    await stream.close();
  });

  it("shows words that may still change, and a line once it is settled", async () => {
    const s = service({ answer: () => undefined });
    const stream = await s.open();
    stream.push(frame(100));
    await tick();
    const [c] = s.connections;
    c!.say({ tokens: [tok("Доб", 200, 400, false)] });
    c!.say({ tokens: [tok("Добар", 200, 500), tok(" де", 500, 800, false)] });
    c!.say({ tokens: [tok(" ден", 500, 900), tok(".", 900, 910), tok(" Let's", 1_000, 1_300, true, "en"), tok(" go", 1_300, 1_500, false, "en")] });
    c!.say({ tokens: [tok(" go", 1_300, 1_500, true, "en"), tok("<end>", 0, 0)] });
    expect(s.results).toEqual([
      { channel: "mic", text: "Доб", startMs: 200, endMs: 400, isFinal: false },
      { channel: "mic", text: "Добар де", startMs: 200, endMs: 800, isFinal: false },
      { channel: "mic", text: "Добар ден.", startMs: 200, endMs: 910, isFinal: true, language: "mk" },
      { channel: "mic", text: "Let's go", startMs: 1_000, endMs: 1_500, isFinal: false },
      { channel: "mic", text: "Let's go", startMs: 1_000, endMs: 1_500, isFinal: true, language: "en" },
    ]);
    expect(s.errors).toEqual([]);
  });

  it("ends a connection that gets no audio, and puts a later one at the right time", async () => {
    const s = service();
    const stream = await s.open();
    stream.push(frame(4_000));
    await tick();
    s.idleCheck();
    expect(s.connections[0]!.texts.at(-1)).not.toBe("");
    s.idleCheck();
    // Two checks without audio: the stream is ended, and its last words kept.
    expect(s.connections[0]!.texts.at(-1)).toBe("");
    expect(s.finals()).toEqual([["край.", 3_000, 3_410]]);

    stream.push(frame(1_000));
    await tick();
    expect(s.connections).toHaveLength(2);
    s.connections[1]!.say({ tokens: [tok("Пак", 100, 300), tok("<end>", 0, 0)] });
    expect(s.finals().at(-1)).toEqual(["Пак", 4_100, 4_300]);
    await stream.close();
  });

  it("keeps the recording going when the key is refused: one error by code, never fatal, no more tries", async () => {
    for (const [status, code] of [[401, "STT_KEY_INVALID"], [402, "STT_NO_CREDIT"]] as const) {
      const s = service({ refuse: status });
      const stream = await s.open();
      stream.push(frame(100));
      await tick();
      for (let i = 0; i < 100; i++) stream.push(frame(1_000));
      await tick();
      expect(s.connections).toHaveLength(1);
      expect(s.errors.map((e) => [errorCode(e.error), e.fatal])).toEqual([[code, false]]);
      expect(s.errors[0]!.error.message).not.toContain("secret");
      await stream.flush();
      await stream.close();
    }
  });

  it("connects again after a drop, a little later each time, and gives up quietly after many", async () => {
    const s = service({ answer: () => undefined });
    const stream = await s.open();
    stream.push(frame(1_000));
    await tick();
    s.connections[0]!.say({ tokens: [tok("Прв", 100, 300)] });
    s.connections[0]!.drop();
    // What was heard is not lost with the connection.
    expect(s.finals()).toEqual([["Прв", 100, 300]]);
    stream.push(frame(2_000));
    expect(s.connections).toHaveLength(1);
    stream.push(frame(2_000));
    stream.push(frame(1_000));
    await tick();
    expect(s.connections).toHaveLength(2);
    s.connections[1]!.say({ tokens: [tok("Втор", 50, 200), tok("<end>", 0, 0)] });
    // 1 s + 2 s + 2 s were pushed before the second connection's first audio.
    expect(s.finals().at(-1)).toEqual(["Втор", 5_050, 5_200]);
    // What came in between got no text, and that is said once it is back.
    expect(s.gaps).toEqual([{ channel: "mic", startMs: 1_000, endMs: 5_000 }]);

    const dead = service({ neverOpens: true });
    const d = await dead.open();
    for (let i = 0; i < 400; i++) {
      d.push(frame(1_000));
      dead.connections.at(-1)!.drop();
    }
    expect(dead.connections).toHaveLength(6);
    expect(dead.errors.map((e) => [errorCode(e.error), e.fatal])).toEqual([["STT_STREAM_FAILED", false]]);
    await d.close();
  });

  it("tries again when asked after giving up, and says which stretch got no text", async () => {
    let up = false;
    const connections: { open(): void; say(m: object): void; drop(): void }[] = [];
    const gaps: SttGap[] = [];
    const errors: (string | undefined)[] = [];
    const finals: [string, number][] = [];
    const engine = new SonioxLiveEngine({
      apiKey: "key-1",
      connect: (_url, _protocols, events) => {
        let closed = false;
        const c = { open: () => events.open(), say: (m: object) => void (closed || events.message(JSON.stringify(m))), drop: () => void (closed || ((closed = true), events.close())) };
        connections.push(c);
        return { send: () => undefined, close: () => c.drop() };
      },
      every: () => () => undefined,
      after: (_ms, fn) => (fn(), () => undefined),
    });
    const stream = await engine.open({ sampleRate: 16_000, channels: ["mic"], languages: [] }, { onResult: (r) => r.isFinal && finals.push([r.text, r.startMs]), onError: (e) => errors.push(errorCode(e)), onGap: (g) => gaps.push(g) });
    // No network: every connection closes before it opens, until it gives up.
    for (let i = 0; i < 200; i++) {
      stream.push(frame(1_000));
      if (!up) connections.at(-1)!.drop();
    }
    expect(connections).toHaveLength(6);
    expect(errors).toEqual(["STT_STREAM_FAILED"]);
    expect(gaps).toEqual([]);

    // Asked again while the network is still away: it tries, and gives up once more.
    stream.retry!();
    for (let i = 0; i < 200; i++) {
      stream.push(frame(1_000));
      connections.at(-1)!.drop();
    }
    expect(connections).toHaveLength(12);
    expect(errors).toEqual(["STT_STREAM_FAILED", "STT_STREAM_FAILED"]);

    // The network is back: the next audio connects, and the text goes on from there.
    up = true;
    stream.retry!();
    stream.push(frame(1_000));
    expect(connections).toHaveLength(13);
    connections[12]!.open();
    connections[12]!.say({ tokens: [tok("Пак", 100, 300), tok("<end>", 0, 0)] });
    expect(finals).toEqual([["Пак", 400_100]]);
    // Nothing of the first 400 s became text; the recording has it.
    expect(gaps).toEqual([{ channel: "mic", startMs: 0, endMs: 400_000 }]);

    // Lost again and never back: the gap runs to the end of the audio.
    connections[12]!.drop();
    stream.push(frame(2_000));
    await stream.close();
    expect(gaps.at(-1)).toEqual({ channel: "mic", startMs: 401_000, endMs: 403_000 });
    stream.retry!();
    expect(connections).toHaveLength(13);
  });

  it("opens a new connection when the service's longest one is over, without an error", async () => {
    const s = service({ answer: () => undefined });
    const stream = await s.open();
    stream.push(frame(1_000));
    await tick();
    s.connections[0]!.say({ tokens: [], error_code: 413, error_type: "max_duration_reached" });
    stream.push(frame(1_000));
    await tick();
    expect(s.connections).toHaveLength(2);
    expect(s.errors).toEqual([]);
  });

  it("keeps two channels apart", async () => {
    const s = service({ answer: () => undefined });
    const stream = await s.open(["mic", "system"]);
    stream.push(frame(100, "mic"));
    stream.push(frame(100, "system"));
    await tick();
    expect(s.connections).toHaveLength(2);
    s.connections[1]!.say({ tokens: [tok("Call", 10, 90, true, "en"), tok("<end>", 0, 0)] });
    expect(s.results).toEqual([{ channel: "system", text: "Call", startMs: 10, endMs: 90, isFinal: true, language: "en" }]);
    expect(() => stream.push({ ...frame(10), channel: "nope" as "mic" })).toThrow();
  });

  it("doesn't wait forever for last words that never come", async () => {
    const s = service({ answer: () => undefined });
    const stream = await s.open();
    stream.push(frame(100));
    await tick();
    s.connections[0]!.say({ tokens: [tok("Недовршено", 0, 90)] });
    const flushed = stream.flush();
    s.runTimers();
    await flushed;
    expect(s.finals()).toEqual([["Недовршено", 0, 90]]);
    const closing = stream.close();
    s.runTimers();
    await closing;
    expect(s.connections[0]!.closed).toBe(true);
  });
});
