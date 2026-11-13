/** Float samples (-1..1) to 16-bit PCM, clamped. */
export function floatToInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

/**
 * Collects the audio worklet's small blocks (128 samples) into frames of a
 * fixed size, so IPC carries ~10 messages a second instead of ~125.
 */
export class PcmFramer {
  private buf: Int16Array<ArrayBuffer>;
  private fill = 0;

  constructor(
    private readonly frameSamples: number,
    private readonly onFrame: (samples: Int16Array<ArrayBuffer>) => void,
  ) {
    this.buf = new Int16Array(frameSamples);
  }

  push(block: Float32Array): void {
    const pcm = floatToInt16(block);
    let i = 0;
    while (i < pcm.length) {
      const n = Math.min(pcm.length - i, this.frameSamples - this.fill);
      this.buf.set(pcm.subarray(i, i + n), this.fill);
      this.fill += n;
      i += n;
      if (this.fill === this.frameSamples) this.emit();
    }
  }

  /** Emits what is buffered (a short last frame). */
  flush(): void {
    if (this.fill > 0) this.emit();
  }

  private emit(): void {
    const frame = this.buf.slice(0, this.fill);
    this.buf = new Int16Array(this.frameSamples);
    this.fill = 0;
    this.onFrame(frame);
  }
}
