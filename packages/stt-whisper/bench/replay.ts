/**
 * Replays a saved session recording (NOTETAKER_SAVE_AUDIO) through the real
 * Whisper engine with chosen settings, to compare settings on the same
 * audio. Bundle and run (whisper-server must be listening):
 *
 *   pnpm bench:build
 *   node packages/stt-whisper/bench/dist/replay.mjs audio-mic.wav \
 *     --server http://127.0.0.1:8399 --languages en,mk \
 *     --set maxUtteranceMs=28000 --set promptChars=0 --set fullContext=1
 *
 * Settings: any SegmenterConfig field, plus promptChars and fullContext
 * (1 = always encode Whisper's whole 30 s window).
 */
import { readFile } from "node:fs/promises";
import { argv, exit, stdout } from "node:process";
import { parseArgs } from "node:util";
import type { SttResult } from "@notetaker/core";
import { DEFAULT_SEGMENTER, decodeWav, WhisperEngine, WhisperServerClient } from "../src/index.js";

const { values, positionals } = parseArgs({
  args: argv.slice(2),
  allowPositionals: true,
  options: {
    server: { type: "string", default: "http://127.0.0.1:8399" },
    languages: { type: "string", default: "" },
    set: { type: "string", multiple: true, default: [] },
  },
});
const file = positionals[0];
if (!file) {
  stdout.write("usage: replay <file.wav> [--server url] [--languages en,mk] [--set key=value]...\n");
  exit(2);
}

const settings: Record<string, number> = {};
for (const pair of values.set) {
  const [key, value] = pair.split("=");
  if (!key || value === undefined || Number.isNaN(Number(value))) throw new Error(`bad --set ${pair}`);
  settings[key] = Number(value);
}
const { promptChars, fullContext, ...rest } = settings;
for (const key of Object.keys(rest)) {
  if (!(key in DEFAULT_SEGMENTER)) throw new Error(`unknown setting ${key}`);
}

// fullContext: rewrite audio_ctx in each request to the whole window.
const fetchWithContext: typeof fetch = (input, init) => {
  if (fullContext && init?.body instanceof FormData) init.body.set("audio_ctx", "1500");
  return fetch(input, init);
};

const { samples, sampleRate } = decodeWav(new Uint8Array(await readFile(file)));
const engine = new WhisperEngine(new WhisperServerClient({ baseUrl: values.server, timeoutMs: 120_000, fetch: fetchWithContext }), {
  interimMs: 0,
  segmenter: rest,
  ...(promptChars !== undefined && { promptChars }),
});

const finals: SttResult[] = [];
const started = performance.now();
const stream = await engine.open(
  { sampleRate, channels: ["mic"], languages: values.languages ? values.languages.split(",") : [] },
  {
    onResult: (r) => {
      if (r.isFinal) finals.push(r);
    },
    onError: (e, fatal) => stdout.write(`! ${fatal ? "fatal" : "error"}: ${e.message}\n`),
  },
);
const frame = sampleRate / 10;
for (let i = 0; i < samples.length; i += frame) {
  stream.push({ channel: "mic", sampleRate, samples: samples.subarray(i, i + frame) });
}
await stream.flush();
await stream.close();

const mmss = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")}`;
stdout.write(`# ${file}  ${JSON.stringify(settings)}  (${((performance.now() - started) / 1000).toFixed(1)} s)\n`);
for (const r of finals) {
  if (r.text.trim() !== "") stdout.write(`[${mmss(r.startMs)}–${mmss(r.endMs)}] ${r.language ?? "?"}: ${r.text.trim()}\n`);
}
