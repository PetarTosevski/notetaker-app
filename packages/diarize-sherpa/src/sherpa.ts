import type { BlockVoices } from "@notetaker/core";

/** The parts of sherpa-onnx-node we use. */
export interface Sherpa {
  OfflineSpeakerDiarization: new (config: object) => { process(samples: Float32Array): { start: number; end: number; speaker: number }[] };
  SpeakerEmbeddingExtractor: new (config: object) => {
    createStream(): { acceptWaveform(audio: { sampleRate: number; samples: Float32Array }): void; inputFinished(): void };
    compute(stream: unknown, enableExternalBuffer: boolean): Float32Array;
  };
}

export interface SherpaModels {
  /** pyannote segmentation-3.0, as ONNX. */
  segmentation: string;
  /** A speaker-embedding model, as ONNX. */
  embedding: string;
}

const RATE = 16_000;
/** Splitting a person in two is repaired by linkVoices; mixing two is not.
 *  0.7 was the best of 0.3/0.5/0.7 on the four-speaker sample. */
const THRESHOLD = 0.7;
/** Enough speech to know a voice by; more only takes longer. */
const EMBED_SECONDS = 60;

/** Finds the voices in a block. Blocks its thread for minutes: run it in a
 *  process of its own (worker.ts). */
export function makeSherpaAnalyzer(sherpa: Sherpa, models: SherpaModels, numThreads: number): (samples: Int16Array) => BlockVoices {
  const embedding = { model: models.embedding, numThreads };
  const diarization = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: models.segmentation }, numThreads },
    embedding,
    clustering: { numClusters: -1, threshold: THRESHOLD },
    minDurationOn: 0.3,
    minDurationOff: 0.5,
  });
  const extractor = new sherpa.SpeakerEmbeddingExtractor(embedding);

  return (pcm) => {
    const samples = Float32Array.from(pcm, (s) => s / 32768);
    const lengthMs = Math.floor((samples.length / RATE) * 1000);
    const found = diarization.process(samples);
    const out: BlockVoices = { voices: [], turns: [] };
    for (const id of new Set(found.map((t) => t.speaker))) {
      const own = found.filter((t) => t.speaker === id);
      const vector = embed(own);
      if (!vector) continue;
      const voice = out.voices.length;
      const turns = own.map((t) => ({ startMs: Math.max(0, Math.round(t.start * 1000)), endMs: Math.min(lengthMs, Math.round(t.end * 1000)), voice }));
      out.voices.push({ embedding: vector, speechMs: Math.max(1, turns.reduce((n, t) => n + t.endMs - t.startMs, 0)) });
      out.turns.push(...turns);
    }
    out.turns.sort((a, b) => a.startMs - b.startMs);
    return out;

    function embed(turns: { start: number; end: number }[]): number[] | undefined {
      // Longest turns first: short ones are the likeliest to overlap others.
      const pieces: Float32Array[] = [];
      let left = EMBED_SECONDS * RATE;
      for (const t of [...turns].sort((a, b) => b.end - b.start - (a.end - a.start))) {
        if (left <= 0) break;
        const from = Math.max(0, Math.floor(t.start * RATE));
        const piece = samples.subarray(from, Math.min(from + left, Math.ceil(t.end * RATE)));
        pieces.push(piece);
        left -= piece.length;
      }
      const speech = new Float32Array(pieces.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of pieces) {
        speech.set(p, at);
        at += p.length;
      }
      const stream = extractor.createStream();
      stream.acceptWaveform({ sampleRate: RATE, samples: speech });
      stream.inputFinished();
      // false: Electron doesn't allow memory owned by native code.
      const v = Array.from(extractor.compute(stream, false));
      const length = Math.hypot(...v);
      return length > 0 && Number.isFinite(length) ? v.map((x) => x / length) : undefined;
    }
  };
}
