import type { Heard } from "./protocol.js";

const RATE = 16_000;
/** Whisper itself can't write more than this about one 30 s window. */
const MAX_TOKENS = 440;
/** Speech in a real game took up to about 8 tokens a second. A loop runs on to the limit,
 *  so a limit that fits the clip is what keeps loops from taking minutes. */
const maxTokens = (samples: number) => Math.min(MAX_TOKENS, 60 + Math.ceil((12 * samples) / RATE));
/** Below this, half a clip is too short to be worth hearing again. */
const MIN_SPLIT_SAMPLES = 10 * RATE;

interface Decoded {
  texts: string[];
  words?: { word: string; startTs: number; endTs: number; tokenIds?: ArrayLike<unknown> }[] | undefined;
}

/** What we use of openvino-genai-node. */
export interface OpenVinoGenAi {
  WhisperPipeline(
    model: string,
    device: string,
    properties: Record<string, unknown>,
  ): Promise<{
    generate(samples: Float32Array, options: { generationConfig: Record<string, unknown> }): Promise<Decoded>;
  }>;
}

export interface OpenVinoOptions {
  /** Folder with the converted model. */
  model: string;
  device: string;
  /** Compiled GPU programs are kept here: loading takes 12 s instead of 72 s. */
  cacheDir: string;
}

export type Listen = (samples: Int16Array, language: string, prompt?: string) => Promise<Heard>;

/** Loads the model; runs in the worker process. */
export async function openPipeline(ov: OpenVinoGenAi, o: OpenVinoOptions): Promise<Listen> {
  const pipeline = await ov.WhisperPipeline(o.model, o.device, { CACHE_DIR: o.cacheDir, word_timestamps: true });

  const hear = async (samples: Float32Array, generationConfig: Record<string, unknown>): Promise<Heard> => {
    const limit = maxTokens(samples.length);
    const r = await pipeline.generate(samples, { generationConfig: { ...generationConfig, max_new_tokens: limit } });
    const text = r.texts[0] ?? "";
    const words = (r.words ?? []).map((w) => ({ word: w.word, start: w.startTs, end: w.endTs }));
    const looping = endsInLoop(text);
    // Time marks count towards the limit but belong to no word.
    const cutOff = (r.words ?? []).reduce((n, w) => n + (w.tokenIds?.length ?? 0), 0) >= limit * 0.9;
    if (!looping && !cutOff) return { text, words };
    // Laughter and shouting can lock Whisper into one syllable, and what is
    // said after it is lost; so is the end of a clip that hit the limit. Each
    // half gets a fresh start; the half with the laugh in it keeps only what
    // came before the loop.
    if (samples.length >= MIN_SPLIT_SAMPLES) {
      const half = samples.length >> 1;
      const a = await hear(samples.slice(0, half), generationConfig);
      const b = await hear(samples.slice(half), generationConfig);
      const at = half / RATE;
      return {
        text: `${a.text.trimEnd()} ${b.text.trimStart()}`,
        words: [...a.words, ...b.words.map((w, i) => ({ word: i === 0 ? ` ${w.word.trimStart()}` : w.word, start: w.start + at, end: w.end + at }))],
      };
    }
    return looping ? withoutLoop(words) : { text, words };
  };

  return (samples, language, prompt) =>
    hear(Float32Array.from(samples, (s) => s / 32_768), {
      // Left out, Whisper decides for itself.
      ...(language !== "auto" && { language: `<|${language}|>` }),
      task: "transcribe",
      return_timestamps: true,
      word_timestamps: true,
      ...(prompt !== undefined && prompt !== "" && { initial_prompt: prompt }),
    });
}

/** The same 1 to 30 characters, 8 times in a row or more, up to the end:
 *  the last one can be cut off. */
const LOOP = /(.{1,30}?)\1{7,}.{0,30}$/su;

export function endsInLoop(text: string): boolean {
  return LOOP.test(text.slice(-300));
}

/** Keeps the words before the loop, and the first of the repeated ones. */
function withoutLoop(words: Heard["words"]): Heard {
  const text = words.map((w) => w.word).join("").trimEnd();
  const loop = LOOP.exec(text);
  let kept = words;
  if (loop) {
    const until = loop.index + loop[1]!.length;
    let length = 0;
    kept = words.filter((w) => {
      const starts = length;
      length += w.word.length;
      return starts < until;
    });
    const last = kept.at(-1);
    // "ааааа…" is one endless word.
    if (last) kept = [...kept.slice(0, -1), { ...last, word: last.word.replace(/(.{1,4}?)\1{7,}/gsu, "$1$1$1") }];
  }
  return { text: kept.map((w) => w.word).join(""), words: kept };
}
