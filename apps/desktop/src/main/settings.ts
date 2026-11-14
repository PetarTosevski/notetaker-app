import { SettingsCommand, type ApiClientView, type SettingsView } from "@notetaker/protocol";
import { NotetakerError, type ProfileRegistry } from "@notetaker/core";
import type { SettingsResult } from "../shared/bridge.js";
import type { SecretStore } from "./secrets.js";

/** What settings need from the local API (the ApiClientRegistry plus the
 *  port it listens on). */
export interface LocalApiControl {
  port(): number | null;
  createPairingCode(): { code: string; expiresAt: number };
  list(): Promise<ApiClientView[]>;
  revoke(clientId: string): Promise<void>;
}

/** Handles validated settings requests from the renderer (rule 6). Keys go
 *  in, only "is it set" comes out (rule S1); API tokens never come out at
 *  all, only the one-time pairing code the user reads to the other app. */
export class SettingsService {
  constructor(
    private readonly secrets: SecretStore,
    private readonly profiles: ProfileRegistry,
    private readonly api: LocalApiControl,
    private readonly capture: { systemAudio: boolean; micProcessing: boolean } = { systemAudio: false, micProcessing: true },
    private readonly integrations: () => { id: string; title: string }[] = () => [],
  ) {}

  async handle(raw: unknown): Promise<SettingsResult> {
    const parsed = SettingsCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const cmd = parsed.data;
    let pairing: { code: string; expiresAt: number } | undefined;
    switch (cmd.type) {
      case "settings.get":
        break;
      case "settings.setClaudeKey":
        if (!(await this.secrets.setClaudeKey(cmd.key))) return failure(new NotetakerError("SECRETS_UNAVAILABLE"));
        break;
      case "settings.clearClaudeKey":
        await this.secrets.clearClaudeKey();
        break;
      case "settings.createPairingCode":
        if (this.api.port() === null) return failure(new NotetakerError("API_NOT_FOUND"));
        pairing = this.api.createPairingCode();
        break;
      case "settings.revokeApiClient":
        await this.api.revoke(cmd.clientId);
        break;
    }
    return { ok: true, settings: await this.view(pairing) };
  }

  private async view(pairing?: { code: string; expiresAt: number }): Promise<SettingsView> {
    return {
      claudeKeySet: await this.secrets.hasClaudeKey(),
      secretsAvailable: await this.secrets.available(),
      systemAudio: this.capture.systemAudio,
      micProcessing: this.capture.micProcessing,
      profiles: this.profiles.ids().map((id) => ({ id, title: this.profiles.get(id).title })),
      integrations: this.integrations(),
      localApi: { port: this.api.port(), clients: await this.api.list(), ...(pairing && { pairing }) },
    };
  }
}

function failure(e: NotetakerError): SettingsResult {
  return { ok: false, code: e.code, message: e.message };
}
