import { BrowserWindow } from "electron";

/**
 * Decodes Opus/WebM to 16 kHz mono PCM with Chromium's own decoder, in a
 * hidden, sandboxed window that loads nothing and has no access to the app.
 * The window exists only while it is needed.
 */
export class AudioDecoderWindow {
  private window: BrowserWindow | undefined;
  private idle: NodeJS.Timeout | undefined;

  async decode(webm: Buffer): Promise<Int16Array> {
    clearTimeout(this.idle);
    if (!this.window || this.window.isDestroyed()) {
      this.window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
      await this.window.loadURL("about:blank");
    }
    const pcm = (await this.window.webContents.executeJavaScript(`(${decodeInPage.toString()})(${JSON.stringify(webm.toString("base64"))})`)) as unknown;
    this.idle = setTimeout(() => this.close(), 30_000);
    if (typeof pcm !== "string") throw new Error("the audio decoder returned nothing");
    const bytes = Buffer.from(pcm, "base64");
    return new Int16Array(new Uint8Array(bytes).buffer);
  }

  close(): void {
    clearTimeout(this.idle);
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = undefined;
  }
}

/** Runs in the hidden window: base64 WebM in, base64 16-bit PCM out. */
async function decodeInPage(base64: string): Promise<string> {
  const input = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const audio = await new OfflineAudioContext(1, 1, 16_000).decodeAudioData(input.buffer);
  const samples = audio.getChannelData(0);
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) pcm[i] = Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767);
  const bytes = new Uint8Array(pcm.buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i += 32_768) out += String.fromCharCode(...bytes.subarray(i, i + 32_768));
  return btoa(out);
}
