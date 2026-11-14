import type { PreferencesFile } from "@notetaker/protocol";

type Fields = Omit<Extract<PreferencesFile, { schemaVersion: 1 }>, "schemaVersion">;

/**
 * preferences.json: small choices made in Settings (Whisper model, theme).
 * Several parts of the app change it, so reads and updates run one at a
 * time and an update only replaces the fields it names.
 */
export class Preferences {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: { load(): Promise<PreferencesFile | undefined>; save(file: PreferencesFile): Promise<void> }) {}

  load(): Promise<PreferencesFile | undefined> {
    return this.serial(() => this.file.load());
  }

  update(patch: Partial<Fields>): Promise<PreferencesFile> {
    return this.serial(async () => {
      const next: PreferencesFile = { ...((await this.file.load()) ?? { schemaVersion: 1 }), ...patch };
      await this.file.save(next);
      return next;
    });
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
