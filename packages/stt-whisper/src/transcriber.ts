import { z } from "zod";

export interface TranscribeRequest {
  wav: Uint8Array;
  /** Duration of the clip, used to size Whisper's audio context. */
  durationMs: number;
  /** A language code, or "auto". */
  language: string;
  /** Let Whisper hear a whole 30 s window: surer, but slow on short clips. */
  fullWindow?: true;
  /** Recent text from the same speaker/channel, for continuity. */
  prompt?: string;
}

/** One word with its time inside the clip. */
export interface TimedWord {
  text: string;
  startMs: number;
  endMs: number;
}

/** `glued`: written without a space after the piece before it. */
export interface WordPiece extends TimedWord {
  glued?: true;
}

export interface TranscribeResult {
  text: string;
  /** Word timings, when the backend gives them. */
  words?: TimedWord[];
  /** The same words, but cut where Whisper began a new segment without a
   *  space. That is either the middle of a word or a new speaker's first
   *  word; only the audio can tell (see batch.ts). */
  pieces?: WordPiece[];
  /** Detected (auto) or requested language code. */
  language: string | undefined;
  languageProbabilities: Record<string, number> | undefined;
}

/** Port: anything that turns a WAV clip into text (rule A3). */
export interface WhisperTranscriber {
  transcribe(req: TranscribeRequest): Promise<TranscribeResult>;
}

// whisper-server's verbose_json, only the fields we use (validated: rule D1).
const VerboseJson = z.object({
  text: z.string(),
  segments: z
    .array(z.object({ words: z.array(z.object({ word: z.string(), start: z.number(), end: z.number() })).optional() }))
    .optional(),
  language_probabilities: z.record(z.string(), z.number()).optional(),
});

/** Whisper always encodes a 30 s window (1500 frames). Shrinking it to the
 *  clip's length is what makes live use fast on a CPU (measured 4× on a
 *  4 s clip). A margin keeps the last words. */
export function audioContextFor(durationMs: number): number {
  const frames = Math.ceil(((durationMs + 1000) / 30_000) * 1500);
  const rounded = Math.ceil(frames / 64) * 64;
  return Math.min(1500, Math.max(256, rounded));
}

export interface WhisperServerClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Talks to whisper.cpp's `whisper-server` (POST /inference). */
export class WhisperServerClient implements WhisperTranscriber {
  private readonly fetch: typeof fetch;
  constructor(private readonly opts: WhisperServerClientOptions) {
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    const form = new FormData();
    form.append("file", new Blob([req.wav as BlobPart], { type: "audio/wav" }), "clip.wav");
    form.append("response_format", "verbose_json");
    form.append("language", req.language);
    form.append("temperature", "0.0");
    form.append("best_of", "1");
    form.append("audio_ctx", req.fullWindow ? "0" : String(audioContextFor(req.durationMs)));
    if (req.prompt) form.append("prompt", req.prompt);

    const res = await this.fetch(new URL("/inference", this.opts.baseUrl), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
    });
    if (!res.ok) throw new Error(`whisper-server answered ${res.status}`);
    const body = VerboseJson.parse(await res.json());
    const probs = body.language_probabilities;
    const words = body.segments && toWords(body.segments.flatMap((seg) => seg.words ?? []));
    const pieces = body.segments?.flatMap((seg, i): WordPiece[] => {
      const tokens = (seg.words ?? []).filter((t) => !/^\s*\[_/.test(t.word));
      const [first, ...rest] = toWords(tokens);
      if (!first) return [];
      return [i > 0 && !/^\s/.test(tokens[0]!.word) ? { ...first, glued: true } : first, ...rest];
    });
    return {
      text: cleanText(body.text),
      ...(words && { words }),
      ...(pieces && { pieces }),
      language: req.language !== "auto" ? req.language : mostLikely(probs),
      languageProbabilities: probs,
    };
  }
}

function mostLikely(probs: Record<string, number> | undefined): string | undefined {
  let best: string | undefined;
  let bestP = -1;
  for (const [code, p] of Object.entries(probs ?? {})) {
    if (p > bestP) {
      best = code;
      bestP = p;
    }
  }
  return best;
}

/** whisper.cpp's "words" are tokens: " Amer", "icans", ",". A token that
 *  doesn't start with a space continues the word before it. Non-speech
 *  marks and special tokens ("[_BEG_]") are dropped. */
export function toWords(tokens: readonly { word: string; start: number; end: number }[]): TimedWord[] {
  const out: TimedWord[] = [];
  for (const t of tokens) {
    if (/^\s*\[_/.test(t.word)) continue;
    const startMs = Math.round(t.start * 1000);
    const endMs = Math.round(t.end * 1000);
    const last = out.at(-1);
    if (last && !/^\s/.test(t.word)) {
      last.text += t.word;
      last.endMs = Math.max(last.endMs, endMs);
    } else {
      out.push({ text: t.word.trim(), startMs, endMs });
    }
  }
  return out.filter((w) => cleanText(w.text) !== "").map((w) => ({ ...w, text: cleanText(w.text) }));
}

/** Whisper marks non-speech as "[BLANK_AUDIO]", "(music)", "[Music]", "*laughs*". */
const NON_SPEECH = /\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g;

export function cleanText(text: string): string {
  return text.replace(NON_SPEECH, " ").replace(/\s+/g, " ").trim();
}
