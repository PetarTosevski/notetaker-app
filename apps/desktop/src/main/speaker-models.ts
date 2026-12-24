import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { downloadVerified, type PinnedFile } from "./whisper-provision.js";

/** Voice models, pinned by SHA-256 like the Whisper ones. */
export const SPEAKER_MODELS: Record<"segmentation" | "embedding", { file: string; pin: PinnedFile }> = {
  /** pyannote segmentation-3.0 (MIT), converted by the sherpa-onnx project. */
  segmentation: {
    file: "pyannote-segmentation-3.0.onnx",
    pin: {
      url: "https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/9403a6902bb58e3d5ae8c7e77c3422de279db2e0/model.onnx",
      sizeBytes: 5_992_913,
      sha256: "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
    },
  },
  /** NVIDIA NeMo TitaNet-small. */
  embedding: {
    file: "titanet-small.onnx",
    pin: {
      url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx",
      sizeBytes: 40_257_283,
      sha256: "ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e",
    },
  },
};

export interface SpeakerModelDeps {
  dir: string;
  exists: (path: string) => boolean;
  fetch?: typeof fetch;
  /** Override the pinned files (tests). */
  models?: typeof SPEAKER_MODELS;
}

/** Downloads the models that are missing; resumable and verified. */
export async function provisionSpeakerModels(deps: SpeakerModelDeps, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<void> {
  const missing = Object.values(deps.models ?? SPEAKER_MODELS).filter((m) => !deps.exists(join(deps.dir, m.file)));
  if (missing.length === 0) return;
  await mkdir(deps.dir, { recursive: true });
  const total = missing.reduce((n, m) => n + m.pin.sizeBytes, 0);
  let before = 0;
  for (const { file, pin } of missing) {
    await downloadVerified({
      pin,
      dest: join(deps.dir, file),
      ...(deps.fetch && { fetch: deps.fetch }),
      ...(signal && { signal }),
      onProgress: (n) => onProgress((before + n) / total),
    });
    before += pin.sizeBytes;
  }
}
