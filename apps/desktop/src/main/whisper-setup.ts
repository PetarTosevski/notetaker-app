import { join } from "node:path";
import { WhisperCommand, type WhisperStatus } from "@notetaker/protocol";
import { errorCode, NotetakerError } from "@notetaker/core";
import type { WhisperResult } from "../shared/bridge.js";
import { locateWhisper, MODEL_PREFERENCE } from "./whisper-install.js";
import { provisionWhisper, WHISPER_MODELS, type ProvisionDeps, type Progress, type WhisperModelId } from "./whisper-provision.js";

/**
 * The first-run Whisper set-up behind the UI: reports what is installed,
 * runs one install at a time with progress, and can cancel it (the partial
 * download is kept, so the next install resumes).
 */
export class WhisperSetup {
  private installing: Progress | undefined;
  private abort: AbortController | undefined;
  private lastError: string | undefined;

  constructor(
    private readonly deps: ProvisionDeps & { env: Readonly<Record<string, string | undefined>> },
    /** Pushes status changes (progress) to the UI. */
    private readonly publish: (status: WhisperStatus) => void,
  ) {}

  async handle(raw: unknown): Promise<WhisperResult> {
    const parsed = WhisperCommand.safeParse(raw);
    if (!parsed.success) return { ok: false, code: "INPUT_INVALID", message: "The request wasn't valid." };
    switch (parsed.data.type) {
      case "whisper.status":
        break;
      case "whisper.install":
        if (this.abort) return fail(new NotetakerError("WHISPER_INSTALL_BUSY"));
        void this.install(parsed.data.model);
        break;
      case "whisper.cancel":
        this.abort?.abort();
        break;
    }
    return { ok: true, status: this.status() };
  }

  status(): WhisperStatus {
    const { dir, platform, exists, env } = this.deps;
    const binary = join(dir, platform === "win32" ? "whisper-server.exe" : "whisper-server");
    const install = locateWhisper({ dir, platform, env, exists });
    return {
      ready: install.found,
      models: MODEL_PREFERENCE.filter((m) => exists(join(dir, m))),
      canDownloadServer: platform === "win32",
      serverInstalled: exists(binary) || env.NOTETAKER_WHISPER_BIN !== undefined,
      options: (Object.keys(WHISPER_MODELS) as WhisperModelId[]).map((id) => ({
        id,
        label: WHISPER_MODELS[id].label,
        sizeBytes: WHISPER_MODELS[id].pin.sizeBytes,
        installed: exists(join(dir, WHISPER_MODELS[id].file)),
      })),
      ...(this.installing && { installing: this.installing }),
      ...(this.lastError !== undefined && { lastError: this.lastError }),
    };
  }

  /** Resolves when the install ends, either way (it never rejects). */
  async install(model: WhisperModelId): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    this.lastError = undefined;
    this.installing = { phase: "model", receivedBytes: 0, totalBytes: WHISPER_MODELS[model].pin.sizeBytes };
    this.publish(this.status());
    let lastPublished = 0;
    try {
      await provisionWhisper(
        model,
        { ...this.deps, binary: this.deps.env.NOTETAKER_WHISPER_BIN },
        (p) => {
          this.installing = p;
          // At most ~1% steps, so a 500 MB download doesn't flood IPC.
          if (p.receivedBytes - lastPublished >= p.totalBytes / 100 || p.receivedBytes === p.totalBytes) {
            lastPublished = p.receivedBytes;
            this.publish(this.status());
          }
        },
        abort.signal,
      );
    } catch (e) {
      const code = errorCode(e);
      if (!code) throw e;
      this.lastError = abort.signal.aborted ? undefined : code;
    } finally {
      this.installing = undefined;
      this.abort = undefined;
      this.publish(this.status());
    }
  }
}

function fail(e: NotetakerError): WhisperResult {
  return { ok: false, code: e.code, message: e.message };
}
