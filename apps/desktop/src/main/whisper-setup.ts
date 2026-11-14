import { join } from "node:path";
import { WhisperCommand, type PreferencesFile, type WhisperStatus } from "@notetaker/protocol";
import { errorCode, NotetakerError } from "@notetaker/core";
import type { WhisperResult } from "../shared/bridge.js";
import { locateWhisper, MODEL_PREFERENCE, type WhisperInstall } from "./whisper-install.js";
import { provisionWhisper, WHISPER_MODELS, type ProvisionDeps, type Progress, type WhisperModelId } from "./whisper-provision.js";

/**
 * The Whisper set-up behind the UI: reports what is installed, runs one
 * install at a time with progress, can cancel it (the partial download is
 * kept, so the next install resumes), and remembers which installed model
 * sessions use.
 */
export class WhisperSetup {
  private installing: Progress | undefined;
  private abort: AbortController | undefined;
  private lastError: string | undefined;
  private preferred: WhisperModelId | undefined;
  private loaded: Promise<void> | undefined;

  constructor(
    private readonly deps: ProvisionDeps & {
      env: Readonly<Record<string, string | undefined>>;
      /** preferences.json; other code may keep other fields in it. */
      preferences: { load(): Promise<PreferencesFile | undefined>; save(file: PreferencesFile): Promise<void> };
    },
    /** Pushes status changes (progress) to the UI. */
    private readonly publish: (status: WhisperStatus) => void,
  ) {}

  /** whisper-server and the model the next session should use. */
  async locate(): Promise<WhisperInstall> {
    await this.load();
    return locateWhisper({ ...this.deps, preferred: this.preferredFile() });
  }

  async handle(raw: unknown): Promise<WhisperResult> {
    const parsed = WhisperCommand.safeParse(raw);
    if (!parsed.success) return { ok: false, code: "INPUT_INVALID", message: "The request wasn't valid." };
    await this.load();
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
      case "whisper.select": {
        const { model } = parsed.data;
        if (!this.deps.exists(join(this.deps.dir, WHISPER_MODELS[model].file))) return fail(new NotetakerError("WHISPER_MODEL_MISSING"));
        await this.select(model);
        break;
      }
    }
    return { ok: true, status: this.status() };
  }

  status(): WhisperStatus {
    const { dir, platform, exists, env } = this.deps;
    const binary = join(dir, platform === "win32" ? "whisper-server.exe" : "whisper-server");
    const install = locateWhisper({ dir, platform, env, exists, preferred: this.preferredFile() });
    const selectedFile = install.found ? install.model : undefined;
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
        selected: env.NOTETAKER_WHISPER_MODEL === undefined && selectedFile === join(dir, WHISPER_MODELS[id].file),
      })),
      overridden: env.NOTETAKER_WHISPER_MODEL !== undefined,
      ...(this.installing && { installing: this.installing }),
      ...(this.lastError !== undefined && { lastError: this.lastError }),
    };
  }

  private preferredFile(): string | undefined {
    return this.preferred && WHISPER_MODELS[this.preferred].file;
  }

  private load(): Promise<void> {
    this.loaded ??= this.deps.preferences.load().then((file) => {
      this.preferred = file?.whisperModel;
    });
    return this.loaded;
  }

  private async select(model: WhisperModelId): Promise<void> {
    await this.load();
    const file = (await this.deps.preferences.load()) ?? { schemaVersion: 1 };
    await this.deps.preferences.save({ ...file, whisperModel: model });
    this.preferred = model;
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
      // Downloading a model is choosing it.
      await this.select(model);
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
