import { readFileSync } from "node:fs";
import type { Channel } from "@notetaker/protocol";
import type { AudioFrame } from "@notetaker/core";
import { decodeWav, type TranscribeRequest, type TranscribeResult, type WhisperTranscriber } from "../src/index.js";

export const RATE = 16_000;

/** A 440 Hz tone at `amplitude` (0..1), loud enough to count as speech. */
export function tone(ms: number, amplitude = 0.3, rate = RATE): Int16Array {
  const n = Math.round((rate * ms) / 1000);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * amplitude * 32767);
  return out;
}

export function quiet(ms: number, rate = RATE): Int16Array {
  return new Int16Array(Math.round((rate * ms) / 1000));
}

export function join(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Cuts samples into frames of `frameMs`, like a capture worklet would. */
export function frames(samples: Int16Array, channel: Channel = "mic", frameMs = 100, rate = RATE): AudioFrame[] {
  const step = Math.round((rate * frameMs) / 1000);
  const out: AudioFrame[] = [];
  for (let i = 0; i < samples.length; i += step) {
    out.push({ channel, sampleRate: rate, samples: samples.slice(i, i + step) });
  }
  return out;
}

/** "And so my fellow Americans..." (11 s, 16 kHz mono), from whisper.cpp's samples. */
export function jfk(): Int16Array {
  const { samples, sampleRate } = decodeWav(readFileSync(new URL("./fixtures/jfk.wav", import.meta.url)));
  if (sampleRate !== RATE) throw new Error(`fixture is ${sampleRate} Hz`);
  return samples;
}

type Reply = Partial<TranscribeResult> | Error | ((req: TranscribeRequest) => Partial<TranscribeResult> | Error);

/** Scripted transcriber: replies in order, then repeats the last reply. */
export class FakeTranscriber implements WhisperTranscriber {
  readonly requests: TranscribeRequest[] = [];
  /** When set, transcribe() waits for this before answering. */
  gate: Promise<void> | undefined;

  constructor(private readonly replies: Reply[] = [{ text: "hello" }]) {}

  async transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    this.requests.push(req);
    if (this.gate) await this.gate;
    const r = this.replies[Math.min(this.requests.length - 1, this.replies.length - 1)]!;
    const reply = typeof r === "function" ? r(req) : r;
    if (reply instanceof Error) throw reply;
    return {
      text: reply.text ?? "hello",
      ...(reply.words && { words: reply.words }),
      language: reply.language ?? (req.language === "auto" ? undefined : req.language),
      languageProbabilities: reply.languageProbabilities,
    };
  }
}
