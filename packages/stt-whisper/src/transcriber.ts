import { z } from "zod";

export interface TranscribeRequest {
  wav: Uint8Array;
  /** Duration of the clip, used to size Whisper's audio context. */
  durationMs: number;
  /** A language code, or "auto". */
  language: string;
  /** Recent text from the same speaker/channel, for continuity. */
  prompt?: string;
}

export interface TranscribeResult {
  text: string;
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
    form.append("audio_ctx", String(audioContextFor(req.durationMs)));
    if (req.prompt) form.append("prompt", req.prompt);

    const res = await this.fetch(new URL("/inference", this.opts.baseUrl), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
    });
    if (!res.ok) throw new Error(`whisper-server answered ${res.status}`);
    const body = VerboseJson.parse(await res.json());
    const probs = body.language_probabilities;
    return {
      text: cleanText(body.text),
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

/** Whisper marks non-speech as "[BLANK_AUDIO]", "(music)", "[Music]", "*laughs*". */
const NON_SPEECH = /\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g;

export function cleanText(text: string): string {
  return text.replace(NON_SPEECH, " ").replace(/\s+/g, " ").trim();
}
