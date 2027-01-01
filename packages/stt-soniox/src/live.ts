import { NotetakerError, type AudioFrame, type SttCallbacks, type SttEngine, type SttStream, type SttStreamOptions } from "@notetaker/core";
import type { Channel } from "@notetaker/protocol";
import { z } from "zod";
import { SonioxToken } from "./lines.js";

/** The model for audio as it is spoken (docs.soniox.com/stt/models, 2026-12). */
export const SONIOX_LIVE_MODEL = "stt-rt-v6";
export const SONIOX_LIVE_URL = "wss://stt-rt.soniox.com/transcribe-websocket";

/** A WebSocket, as little of it as is used here. Its events are never
 *  called before `connect` has returned. */
export interface LiveSocket {
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
}
export interface LiveSocketEvents {
  open(): void;
  /** A text message. */
  message(text: string): void;
  /** Closed, by either side or by a failure. Called once. */
  close(): void;
}
export type LiveConnect = (url: string, protocols: string[], events: LiveSocketEvents, headers?: Record<string, string>) => LiveSocket;

export interface SonioxLiveOptions {
  apiKey: string;
  model?: string;
  url?: string;
  connect?: LiveConnect;
  /** Runs `fn` every `ms` until the returned function is called. */
  every?: (ms: number, fn: () => void) => () => void;
  /** Runs `fn` once after `ms` unless the returned function is called first. */
  after?: (ms: number, fn: () => void) => () => void;
  /** Names and words that may be said. */
  glossary?: readonly string[];
}

// What comes back over the network is checked before it is used (rule 6).
const LiveToken = SonioxToken.extend({ is_final: z.boolean().optional() });
const LiveMessage = z.object({
  tokens: z.array(LiveToken).default([]),
  finished: z.boolean().optional(),
  error_code: z.number().optional(),
  error_type: z.string().optional(),
});

/** A connection that got no audio for two of these in a row is ended: the
 *  service closes an idle one after 20 s, and bills an open one. */
const IDLE_CHECK_MS = 5_000;
/** How long the last words are waited for when flushing or closing. */
const LAST_WORDS_MS = 5_000;
/** Audio kept while a connection is being made. */
const WAITING_MS = 30_000;
/** After this many connections in a row that brought nothing, it gives up. */
const GIVE_UP_AFTER = 6;
const RETRY_AUDIO_MS = 3_000;
const LONG_CHARS = 240;
const SENTENCE_END = /[.!?…]["»”)]?$/;

/**
 * Live speech-to-text with Soniox: the audio is sent to Soniox as it is
 * recorded, one connection per channel.
 *
 * A session's recording must outlive its live text, so nothing here is ever
 * reported as fatal: when the network, the key or the account fails, the
 * text stops (and comes back if it can) while the recording goes on.
 */
export class SonioxLiveEngine implements SttEngine {
  readonly id = "soniox-live";
  readonly model: string;

  constructor(private readonly o: SonioxLiveOptions) {
    this.model = o.model ?? SONIOX_LIVE_MODEL;
  }

  open(options: SttStreamOptions, callbacks: SttCallbacks): Promise<SttStream> {
    return Promise.resolve(new LiveStream({ ...this.o, model: this.model }, options, callbacks));
  }
}

interface OpenLine {
  text: string;
  startMs: number;
  endMs: number;
  languages: Map<string, number>;
}

/** One connection: the audio of one channel from `offsetMs` on. */
interface Connection {
  socket: LiveSocket;
  channel: Channel;
  offsetMs: number;
  state: "connecting" | "open" | "ending" | "closed";
  /** Audio, then requests, that arrived before it was open. */
  waiting: (Uint8Array<ArrayBuffer> | string)[];
  waitingMs: number;
  line: OpenLine | undefined;
  /** Idle checks since the last audio. */
  quiet: number;
  /** It brought text or at least an answer. */
  answered: boolean;
  /** Called when the finalize or the end was answered, or it closed. */
  settled: (() => void)[];
}

interface ChannelState {
  connection: Connection | undefined;
  /** All audio pushed so far. */
  pushedMs: number;
  /** No new connection before this much audio was pushed. */
  retryAtMs: number;
  failures: number;
  lastFinalStartMs: number;
  /** Audio from here on got no text: the connection was lost. Undefined
   *  while text is coming. */
  lostAtMs: number | undefined;
}

class LiveStream implements SttStream {
  private readonly channels = new Map<Channel, ChannelState>();
  private readonly connections = new Set<Connection>();
  private readonly stopIdleCheck: () => void;
  private readonly after: (ms: number, fn: () => void) => () => void;
  private closed = false;
  /** The key or the account was refused: no point in asking again. */
  private refused = false;

  constructor(
    private readonly o: SonioxLiveOptions & { model: string },
    private readonly stream: SttStreamOptions,
    private readonly cb: SttCallbacks,
  ) {
    for (const channel of stream.channels) this.channels.set(channel, { connection: undefined, pushedMs: 0, retryAtMs: 0, failures: 0, lastFinalStartMs: 0, lostAtMs: undefined });
    const every =
      o.every ??
      ((ms, fn) => {
        const timer = setInterval(fn, ms);
        return () => clearInterval(timer);
      });
    this.after =
      o.after ??
      ((ms, fn) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      });
    this.stopIdleCheck = every(IDLE_CHECK_MS, () => this.endIdle());
  }

  push(frame: AudioFrame): void {
    if (this.closed) throw new Error("stream closed");
    const state = this.channels.get(frame.channel);
    if (!state) throw new NotetakerError("STT_BAD_CHANNEL");
    const ms = (frame.samples.length / frame.sampleRate) * 1000;
    const at = state.pushedMs;
    state.pushedMs += ms;
    if (this.refused || at < state.retryAtMs) return;
    let c = state.connection;
    if (!c || c.state === "ending" || c.state === "closed") c = state.connection = this.connect(frame.channel, at);
    c.quiet = 0;
    const bytes = new Uint8Array(frame.samples.buffer.slice(frame.samples.byteOffset, frame.samples.byteOffset + frame.samples.byteLength) as ArrayBuffer);
    if (c.state === "open") return c.socket.send(bytes);
    c.waiting.push(bytes);
    c.waitingMs += ms;
    // Too slow to connect: the oldest audio is left to the recording.
    while (c.waitingMs > WAITING_MS && typeof c.waiting[0] !== "string" && c.waiting.length > 1) {
      const dropped = ((c.waiting.shift() as Uint8Array).byteLength / 2 / this.stream.sampleRate) * 1000;
      c.waitingMs -= dropped;
      c.offsetMs += dropped;
    }
  }

  /** Has what was said so far settled, and emits it. */
  async flush(): Promise<void> {
    await Promise.all(
      [...this.connections].map((c) => {
        if (c.state === "ending" || c.state === "closed") return this.settled(c);
        const done = this.settled(c);
        // Sent once it is open, after the audio that is waiting.
        this.say(c, JSON.stringify({ type: "finalize" }));
        return done;
      }),
    );
  }

  /** Asks Soniox again after it was given up on or refused (the account
   *  got credit, the network is back): the next audio connects. */
  retry(): void {
    if (this.closed) return;
    this.refused = false;
    for (const state of this.channels.values()) {
      state.failures = 0;
      state.retryAtMs = 0;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.stopIdleCheck();
    await Promise.all([...this.connections].map((c) => this.end(c)));
    // Text that never came back is missing up to the end.
    for (const [channel, state] of this.channels) this.reportGap(channel, state, state.pushedMs);
    this.closed = true;
    for (const c of this.connections) c.socket.close();
    this.connections.clear();
  }

  // ------------------------------------------------------------- internals

  private connect(channel: Channel, offsetMs: number): Connection {
    const c: Connection = { socket: undefined as unknown as LiveSocket, channel, offsetMs, state: "connecting", waiting: [], waitingMs: 0, line: undefined, quiet: 0, answered: false, settled: [] };
    this.connections.add(c);
    const connect = this.o.connect ?? webSocket;
    // The key goes with the connection, not in a message (required from 2027-01-15).
    // A subprotocol can't carry every character; such a key goes in a header.
    const plain = /^[A-Za-z0-9_-]+$/.test(this.o.apiKey);
    c.socket = connect(this.o.url ?? SONIOX_LIVE_URL, plain ? ["soniox-api-key", this.o.apiKey] : [], {
      open: () => {
        if (c.state !== "connecting") return;
        c.state = "open";
        c.socket.send(
          JSON.stringify({
            model: this.o.model,
            audio_format: "pcm_s16le",
            sample_rate: this.stream.sampleRate,
            num_channels: 1,
            ...(this.stream.languages.length > 0 && { language_hints: this.stream.languages }),
            enable_language_identification: true,
            enable_endpoint_detection: true,
            ...(this.o.glossary?.length && { context: { terms: this.o.glossary } }),
          }),
        );
        for (const data of c.waiting.splice(0)) c.socket.send(data);
        c.waitingMs = 0;
      },
      message: (text) => this.heard(c, text),
      close: () => this.gone(c),
    }, plain ? undefined : { Authorization: `Bearer ${this.o.apiKey}` });
    return c;
  }

  /** Sends a text message now, or as the first thing once it is open. */
  private say(c: Connection, text: string): void {
    if (c.state === "open") c.socket.send(text);
    else if (c.state === "connecting") c.waiting.push(text);
  }

  /** Resolves when its last words are in, or after a while. */
  private settled(c: Connection): Promise<void> {
    if (c.state === "closed") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        cancel();
        resolve();
      };
      const cancel = this.after(LAST_WORDS_MS, () => {
        c.settled = c.settled.filter((f) => f !== done);
        this.emitLine(c);
        resolve();
      });
      c.settled.push(done);
    });
  }

  /** Asks for the end of the stream and waits for its last words. */
  private end(c: Connection): Promise<void> {
    if (c.state === "closed") return Promise.resolve();
    const done = this.settled(c);
    if (c.state === "connecting") {
      // Nothing was sent yet: there is nothing to wait for.
      c.state = "closed";
      c.socket.close();
      this.gone(c);
    } else if (c.state === "open") {
      c.state = "ending";
      // An empty text message ends the stream; the service answers "finished".
      c.socket.send("");
    }
    return done;
  }

  private endIdle(): void {
    for (const c of this.connections) {
      if (c.state === "open" && ++c.quiet >= 2) void this.end(c);
    }
  }

  private heard(c: Connection, text: string): void {
    if (this.closed || c.state === "closed") return;
    let message: z.infer<typeof LiveMessage>;
    try {
      message = LiveMessage.parse(JSON.parse(text));
    } catch {
      return;
    }
    if (message.error_code !== undefined) return this.failed(c, message.error_code, message.error_type);
    const state = this.channels.get(c.channel)!;
    // Text is coming again: say what was missed before this connection.
    if (!c.answered) this.reportGap(c.channel, state, c.offsetMs);
    c.answered = true;
    state.failures = 0;
    const pending: z.infer<typeof LiveToken>[] = [];
    let settled = false;
    for (const token of message.tokens) {
      if (token.text === "<end>" || token.text === "<fin>") {
        // The end of what someone said, or the answer to finalize.
        this.emitLine(c);
        settled ||= token.text === "<fin>";
        continue;
      }
      if (token.is_final === false) pending.push(token);
      else this.add(c, token);
    }
    if (pending.length > 0) {
      const first = pending[0]!;
      const startMs = c.line?.startMs ?? this.time(c, first.start_ms ?? 0);
      const partial = ((c.line?.text ?? "") + pending.map((t) => t.text).join("")).trim();
      if (partial !== "") this.cb.onResult({ channel: c.channel, text: partial, startMs, endMs: Math.max(startMs, this.time(c, pending.at(-1)!.end_ms ?? 0)), isFinal: false });
    }
    if (message.finished) {
      this.emitLine(c);
      c.state = "closed";
      c.socket.close();
      this.connections.delete(c);
      settled = true;
    }
    if (settled) for (const done of c.settled.splice(0)) done();
  }

  private add(c: Connection, token: z.infer<typeof LiveToken>): void {
    if (token.text === "") return;
    const startsWord = /^\s/.test(token.text);
    // A new line after a sentence, and when one gets long.
    if (c.line && startsWord && (SENTENCE_END.test(c.line.text) || c.line.text.length >= LONG_CHARS)) this.emitLine(c);
    const startMs = this.time(c, token.start_ms ?? 0);
    const endMs = Math.max(startMs, this.time(c, token.end_ms ?? token.start_ms ?? 0));
    c.line ??= { text: "", startMs, endMs, languages: new Map() };
    c.line.text += token.text;
    c.line.endMs = Math.max(c.line.endMs, endMs);
    if (token.language) c.line.languages.set(token.language, (c.line.languages.get(token.language) ?? 0) + token.text.length);
  }

  private emitLine(c: Connection): void {
    const line = c.line;
    c.line = undefined;
    const text = line?.text.trim() ?? "";
    if (!line || text === "" || this.closed) return;
    const state = this.channels.get(c.channel)!;
    const startMs = Math.max(state.lastFinalStartMs, line.startMs);
    state.lastFinalStartMs = startMs;
    const language = [...line.languages].sort((a, b) => b[1] - a[1])[0]?.[0];
    this.cb.onResult({ channel: c.channel, text, startMs, endMs: Math.max(startMs, line.endMs), isFinal: true, ...(language !== undefined && { language }) });
  }

  /** Says which stretch got no text, once it is known where it ends. */
  private reportGap(channel: Channel, state: ChannelState, endMs: number): void {
    const startMs = state.lostAtMs;
    state.lostAtMs = undefined;
    if (startMs !== undefined && endMs > startMs) this.cb.onGap?.({ channel, startMs: Math.round(startMs), endMs: Math.round(endMs) });
  }

  /** On the channel's timeline, in whole ms. */
  private time(c: Connection, ms: number): number {
    return Math.round(Math.max(0, c.offsetMs + ms));
  }

  /** The service refused or dropped the connection with a reason. */
  private failed(c: Connection, status: number, type: string | undefined): void {
    if (status === 401 || status === 403) this.refuse("STT_KEY_INVALID");
    else if (status === 402) this.refuse("STT_NO_CREDIT");
    // 413: the longest a connection may last; the next audio opens another.
    else if (status !== 413 && status !== 408) this.cb.onError(new Error(`soniox: the live connection was closed (${status}${type !== undefined && /^[a-z_]{1,60}$/.test(type) ? ` ${type}` : ""})`), false);
    this.gone(c, status === 413 || status === 408);
    c.socket.close();
  }

  private refuse(code: "STT_KEY_INVALID" | "STT_NO_CREDIT"): void {
    if (this.refused) return;
    this.refused = true;
    this.cb.onError(new NotetakerError(code), false);
  }

  /** The connection is over, asked for or not. */
  private gone(c: Connection, expected = false): void {
    if (c.state === "closed" && !this.connections.has(c)) return;
    const asked = c.state === "ending" || c.state === "closed" || expected;
    c.state = "closed";
    this.connections.delete(c);
    this.emitLine(c);
    for (const done of c.settled.splice(0)) done();
    if (this.closed || asked) return;
    // Dropped: wait a little audio before the next one, longer each time.
    const state = this.channels.get(c.channel)!;
    // One that never answered lost all its audio; the other, what comes now.
    state.lostAtMs ??= c.answered ? state.pushedMs : c.offsetMs;
    if (!c.answered) state.failures++;
    state.retryAtMs = state.pushedMs + RETRY_AUDIO_MS * Math.max(1, state.failures);
    if (state.failures >= GIVE_UP_AFTER && !this.refused) {
      this.refused = true;
      this.cb.onError(new NotetakerError("STT_STREAM_FAILED"), false);
    }
  }
}

/** The platform's WebSocket (Node 22+, Electron's main process). */
const webSocket: LiveConnect = (url, protocols, events, headers) => {
  // Node's WebSocket takes headers in an options object; the type doesn't say so.
  const socket = headers ? new WebSocket(url, { headers } as unknown as string[]) : new WebSocket(url, protocols);
  socket.binaryType = "arraybuffer";
  let over = false;
  const close = () => {
    if (over) return;
    over = true;
    events.close();
  };
  socket.addEventListener("open", () => events.open());
  socket.addEventListener("message", (e) => {
    if (typeof e.data === "string") events.message(e.data);
  });
  socket.addEventListener("close", close);
  socket.addEventListener("error", close);
  return {
    send: (data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
    },
    close: () => {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
    },
  };
};
