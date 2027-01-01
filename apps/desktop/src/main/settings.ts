import { SettingsCommand, type ApiClientView, type DeliveryView, type MicrophoneChoice, type SessionsFolderView, type SettingsView } from "@notetaker/protocol";
import { errorCode, NotetakerError, type ProfileRegistry } from "@notetaker/core";
import type { SettingsResult } from "../shared/bridge.js";
import type { PushConnections } from "./push-connections.js";
import type { SecretStore } from "./secrets.js";

/** What settings need from the local API (the ApiClientRegistry plus the
 *  port it listens on). */
export interface LocalApiControl {
  port(): number | null;
  /** Why it isn't running, when that is known. */
  problem?(): "API_PORTS_TAKEN" | undefined;
  createPairingCode(): { code: string; expiresAt: number };
  list(): Promise<ApiClientView[]>;
  revoke(clientId: string): Promise<void>;
}

type Theme = SettingsView["theme"];

export interface SettingsOptions {
  /** Asks Soniox about a key before it is saved: rejects with
   *  STT_KEY_INVALID when Soniox doesn't know it. */
  checkSonioxKey?: (key: string) => Promise<void>;
  capture?: { systemAudio: boolean; micProcessing: boolean };
  /** Installed integrations, for the share choice. */
  integrations?: () => { id: string; title: string }[];
  /** Connections of integrations that need a code from the other app. */
  connections?: Pick<PushConnections, "isConnectable" | "target" | "connect" | "disconnect">;
  /** The outbox, as the delivery status list shows it. */
  deliveries?: { list(): Promise<DeliveryView[]>; retry(id: number): Promise<void> };
  /** Remembered voices (VoiceBook). */
  voices?: { people(): Promise<{ id: string; name: string; sessionIds: string[] }[]>; forget(id: string): Promise<void> };
  /** The saved theme; set() also applies it to the window. */
  theme?: { get(): Promise<Theme>; set(theme: Theme): Promise<void> };
  /** Background shortcuts; set() also registers or releases them. */
  backgroundShortcuts?: { get(): Promise<SettingsView["backgroundShortcuts"]>; set(enabled: boolean): Promise<void> };
  /** The microphone recordings use; null = the computer's default. */
  microphone?: { get(): Promise<MicrophoneChoice | null>; set(microphone: MicrophoneChoice | null): Promise<void> };
  /** What the user says Soniox charges per hour of a recording (null =
   *  not said), and the price Soniox listed when somebody last looked. */
  sonioxPrice?: { get(): Promise<number | null>; set(usdPerHour: number | null): Promise<void>; listed: { usdPerHour: number; asOf: string } };
  /** Shows the operating system's sound settings, where it has a page for them. */
  openSoundSettings?: () => Promise<void>;
  /** Markdown copies of finished sessions in a folder. choose() asks the
   *  user for it and turns them on; clear() turns them off. */
  autoExport?: { folder(): string | null; choose(): Promise<void>; clear(): Promise<void> };
  /** Where sessions are kept. choose() asks the user for a folder and
   *  rejects with SESSIONS_FOLDER_UNUSABLE when it can't be written to. */
  sessionsFolder?: { view(): SessionsFolderView; choose(): Promise<void>; reset(): Promise<void>; open(): Promise<void> };
}

/** Handles validated settings requests from the renderer (rule 6). Keys go
 *  in, only "is it set" comes out (rule S1); API tokens never come out at
 *  all, only the one-time pairing code the user reads to the other app. */
export class SettingsService {
  constructor(
    private readonly secrets: SecretStore,
    private readonly profiles: ProfileRegistry,
    private readonly api: LocalApiControl,
    private readonly options: SettingsOptions = {},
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
      case "settings.setSonioxKey":
        // A badly copied key is caught here, not in the middle of a recording.
        // When Soniox can't be asked (offline), the key is saved unchecked.
        try {
          await this.options.checkSonioxKey?.(cmd.key);
        } catch (e) {
          if (errorCode(e) === "STT_KEY_INVALID") return failure(new NotetakerError("STT_KEY_INVALID"));
        }
        if (!(await this.secrets.setSonioxKey(cmd.key))) return failure(new NotetakerError("SECRETS_UNAVAILABLE"));
        break;
      case "settings.clearSonioxKey":
        await this.secrets.clearSonioxKey();
        break;
      case "settings.createPairingCode":
        if (this.api.port() === null) return failure(new NotetakerError("API_NOT_FOUND"));
        pairing = this.api.createPairingCode();
        break;
      case "settings.revokeApiClient":
        await this.api.revoke(cmd.clientId);
        break;
      case "settings.retryDelivery":
        try {
          await this.options.deliveries?.retry(cmd.deliveryId);
        } catch (e) {
          if (e instanceof NotetakerError) return failure(e);
          throw e;
        }
        break;
      case "settings.forgetVoice":
        await this.options.voices?.forget(cmd.personId);
        break;
      case "settings.setTheme":
        await this.options.theme?.set(cmd.theme);
        break;
      case "settings.setBackgroundShortcuts":
        await this.options.backgroundShortcuts?.set(cmd.enabled);
        break;
      case "settings.setMicrophone":
        await this.options.microphone?.set(cmd.microphone);
        break;
      case "settings.setSonioxPrice":
        await this.options.sonioxPrice?.set(cmd.usdPerHour);
        break;
      case "settings.openSoundSettings":
        await this.options.openSoundSettings?.();
        break;
      case "settings.chooseSessionsFolder":
        try {
          await this.options.sessionsFolder?.choose();
        } catch (e) {
          if (e instanceof NotetakerError) return failure(e);
          throw e;
        }
        break;
      case "settings.resetSessionsFolder":
        await this.options.sessionsFolder?.reset();
        break;
      case "settings.openSessionsFolder":
        await this.options.sessionsFolder?.open();
        break;
      case "settings.chooseExportFolder":
        await this.options.autoExport?.choose();
        break;
      case "settings.clearExportFolder":
        await this.options.autoExport?.clear();
        break;
      case "settings.connectIntegration":
      case "settings.disconnectIntegration": {
        const connections = this.options.connections;
        if (!connections?.isConnectable(cmd.integrationId)) return failure(new NotetakerError("INTEGRATION_UNKNOWN"));
        try {
          if (cmd.type === "settings.connectIntegration") await connections.connect(cmd.integrationId, cmd.code);
          else await connections.disconnect(cmd.integrationId);
        } catch (e) {
          if (e instanceof NotetakerError) return failure(e);
          throw e;
        }
        break;
      }
    }
    return { ok: true, settings: await this.view(pairing) };
  }

  private async view(pairing?: { code: string; expiresAt: number }): Promise<SettingsView> {
    return {
      claudeKeySet: await this.secrets.hasClaudeKey(),
      sonioxKeySet: await this.secrets.hasSonioxKey(),
      secretsAvailable: await this.secrets.available(),
      systemAudio: this.options.capture?.systemAudio ?? false,
      micProcessing: this.options.capture?.micProcessing ?? true,
      microphone: (await this.options.microphone?.get()) ?? null,
      ...(this.options.sonioxPrice && { sonioxPrice: { usdPerHour: await this.options.sonioxPrice.get(), listed: this.options.sonioxPrice.listed } }),
      ...(this.options.autoExport && { autoExport: { folder: this.options.autoExport.folder() } }),
      soundSettings: this.options.openSoundSettings !== undefined,
      ...(this.options.sessionsFolder && { sessionsFolder: this.options.sessionsFolder.view() }),
      profiles: this.profiles.ids().map((id) => ({ id, title: this.profiles.get(id).title })),
      integrations: (this.options.integrations?.() ?? []).map((i) => ({
        ...i,
        connectable: this.options.connections?.isConnectable(i.id) ?? false,
        connectedTo: this.options.connections?.target(i.id) ?? null,
      })),
      deliveries: (await this.options.deliveries?.list()) ?? [],
      voices: ((await this.options.voices?.people()) ?? []).map((p) => ({ id: p.id, name: p.name, sessions: p.sessionIds.length })),
      theme: (await this.options.theme?.get()) ?? "system",
      backgroundShortcuts: (await this.options.backgroundShortcuts?.get()) ?? { enabled: false, unavailable: [] },
      localApi: { port: this.api.port(), ...(this.api.problem?.() && { problem: this.api.problem() }), clients: await this.api.list(), ...(pairing && { pairing }) },
    };
  }
}

function failure(e: NotetakerError): SettingsResult {
  return { ok: false, code: e.code, message: e.message };
}
