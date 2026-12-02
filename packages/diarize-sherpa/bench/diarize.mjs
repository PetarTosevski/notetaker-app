/**
 * Speaker diarization bench: runs sherpa-onnx (pyannote segmentation +
 * a speaker-embedding model + clustering) over a 16 kHz mono WAV and prints
 * speaker turns, the time taken and, given a reference RTTM, the
 * diarization error rate (DER, no forgiveness collar, overlap scored).
 *
 *   node packages/diarize-sherpa/bench/diarize.mjs <file.wav>
 *     --segmentation <model.onnx> --embedding <model.onnx>
 *     [--speakers N | --threshold 0.5] [--rttm ref.rttm] [--threads 8]
 *
 * Models: https://github.com/k2-fsa/sherpa-onnx/releases
 * (speaker-segmentation-models, speaker-recongition-models).
 */
import { readFileSync } from "node:fs";
import { argv, exit, stdout } from "node:process";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import sherpa from "sherpa-onnx-node";

const { values, positionals } = parseArgs({
  args: argv.slice(2),
  allowPositionals: true,
  options: {
    segmentation: { type: "string" },
    embedding: { type: "string" },
    speakers: { type: "string" },
    threshold: { type: "string", default: "0.5" },
    rttm: { type: "string" },
    threads: { type: "string", default: "8" },
  },
});
const file = positionals[0];
if (!file || !values.segmentation || !values.embedding) {
  stdout.write("usage: diarize <file.wav> --segmentation m.onnx --embedding m.onnx [--speakers N] [--rttm ref]\n");
  exit(2);
}

const threads = Number(values.threads);
const sd = new sherpa.OfflineSpeakerDiarization({
  segmentation: { pyannote: { model: values.segmentation }, numThreads: threads },
  embedding: { model: values.embedding, numThreads: threads },
  clustering: values.speakers
    ? { numClusters: Number(values.speakers) }
    : { numClusters: -1, threshold: Number(values.threshold) },
  minDurationOn: 0.3,
  minDurationOff: 0.5,
});

const wave = sherpa.readWave(file);
if (wave.sampleRate !== sd.sampleRate) throw new Error(`need ${sd.sampleRate} Hz, got ${wave.sampleRate}`);
const audioS = wave.samples.length / wave.sampleRate;
const started = performance.now();
const segments = sd.process(wave.samples);
const tookS = (performance.now() - started) / 1000;

const mmss = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
for (const s of segments) stdout.write(`${mmss(s.start)}–${mmss(s.end)}  speaker ${s.speaker}\n`);
const found = new Set(segments.map((s) => s.speaker)).size;
stdout.write(`# ${file}: ${audioS.toFixed(0)} s audio, ${found} speakers, ${tookS.toFixed(1)} s (${(tookS / audioS).toFixed(3)}x real time)\n`);

if (values.rttm) {
  const ref = readFileSync(values.rttm, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("SPEAKER"))
    .map((l) => {
      const f = l.trim().split(/\s+/);
      return { start: Number(f[3]), end: Number(f[3]) + Number(f[4]), speaker: f[7] };
    });
  stdout.write(`DER ${(der(ref, segments, audioS) * 100).toFixed(1)}%\n`);
}

/** Frame-level DER (10 ms frames) with the best one-to-one speaker mapping. */
function der(ref, hyp, durationS) {
  const frames = Math.ceil(durationS * 100);
  const toFrames = (segs) => {
    const ids = [...new Set(segs.map((s) => s.speaker))];
    const grid = ids.map(() => new Uint8Array(frames));
    for (const s of segs) {
      const row = grid[ids.indexOf(s.speaker)];
      for (let f = Math.floor(s.start * 100); f < Math.min(frames, Math.ceil(s.end * 100)); f++) row[f] = 1;
    }
    return grid;
  };
  const R = toFrames(ref);
  const H = toFrames(hyp);
  // overlap[i][j]: frames where ref speaker i and hyp speaker j both speak
  const overlap = R.map((r) => H.map((h) => r.reduce((n, v, f) => n + (v & h[f]), 0)));
  const best = bestMapping(overlap);
  let refSpeech = 0;
  let errors = 0;
  for (let f = 0; f < frames; f++) {
    const nRef = R.reduce((n, r) => n + r[f], 0);
    const nHyp = H.reduce((n, h) => n + h[f], 0);
    let correct = 0;
    for (const [i, j] of best) if (R[i][f] && H[j][f]) correct++;
    refSpeech += nRef;
    errors += Math.max(nRef, nHyp) - correct;
  }
  return errors / refSpeech;
}

/** Greedy-then-exhaustive assignment; exhaustive for up to 8 speakers. */
function bestMapping(overlap) {
  const nR = overlap.length;
  const nH = overlap[0]?.length ?? 0;
  let best = { score: -1, pairs: [] };
  const used = new Array(nH).fill(false);
  const walk = (i, score, pairs) => {
    if (i === nR) {
      if (score > best.score) best = { score, pairs: [...pairs] };
      return;
    }
    walk(i + 1, score, pairs);
    for (let j = 0; j < nH; j++) {
      if (used[j]) continue;
      used[j] = true;
      pairs.push([i, j]);
      walk(i + 1, score + overlap[i][j], pairs);
      pairs.pop();
      used[j] = false;
    }
  };
  if (nR <= 8 && nH <= 8) walk(0, 0, []);
  return best.pairs;
}
