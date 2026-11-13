import { SettingsCommand, type SettingsView } from "@notetaker/protocol";
import { NotetakerError, type ProfileRegistry } from "@notetaker/core";
import type { SettingsResult } from "../shared/bridge.js";
import type { SecretStore } from "./secrets.js";

/** Handles validated settings requests from the renderer (rule 6). Keys go
 *  in, only "is it set" comes out (rule S1). */
export class SettingsService {
  constructor(
    private readonly secrets: SecretStore,
    private readonly profiles: ProfileRegistry,
  ) {}

  async handle(raw: unknown): Promise<SettingsResult> {
    const parsed = SettingsCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const cmd = parsed.data;
    switch (cmd.type) {
      case "settings.get":
        break;
      case "settings.setClaudeKey":
        if (!(await this.secrets.setClaudeKey(cmd.key))) return failure(new NotetakerError("SECRETS_UNAVAILABLE"));
        break;
      case "settings.clearClaudeKey":
        await this.secrets.clearClaudeKey();
        break;
    }
    return { ok: true, settings: await this.view() };
  }

  private async view(): Promise<SettingsView> {
    return {
      claudeKeySet: await this.secrets.hasClaudeKey(),
      secretsAvailable: await this.secrets.available(),
      profiles: this.profiles.ids().map((id) => ({ id, title: this.profiles.get(id).title })),
    };
  }
}

function failure(e: NotetakerError): SettingsResult {
  return { ok: false, code: e.code, message: e.message };
}
