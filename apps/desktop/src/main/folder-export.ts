import { join } from "node:path";
import { exportFileName, NotetakerError, type Integration } from "@notetaker/core";
import type { Delivery, FolderExportFile, SessionRecord } from "@notetaker/protocol";

export const FOLDER_EXPORT_ID = "markdown-folder";

export interface FolderExportDeps {
  /** The folder chosen in Settings; undefined = off. Synchronous because `accepts` is. */
  folder(): string | undefined;
  /** The session as it is stored now. */
  read(sessionId: string): Promise<SessionRecord | undefined>;
  /** The session's Markdown, as "Save .md" writes it. */
  render(record: SessionRecord): string;
  /** Which file each session was written to, kept across restarts. */
  written: { load(): Promise<FolderExportFile | undefined>; save(file: FolderExportFile): Promise<void> };
  files: {
    exists(path: string): Promise<boolean>;
    /** Replaces the file in one step. */
    write(path: string, contents: string): Promise<void>;
    /** No error when it is already gone. */
    remove(path: string): Promise<void>;
  };
}

/**
 * Writes a finished session's Markdown into a folder the user chose, with
 * no click (mnt-u2c.15). A delivery only says which session: the file is
 * written from the stored session as it is at that moment, so a repeated
 * or late delivery writes the same thing again (rule 11). A session has
 * one file: when its name would change (another title), the new file
 * replaces the old one. A failed write is an ordinary error, so the outbox
 * tries again later.
 */
export class FolderExportIntegration implements Integration {
  readonly id = FOLDER_EXPORT_ID;
  readonly title = "Markdown folder";
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: FolderExportDeps) {}

  /** Only while a folder is chosen. */
  accepts(): boolean {
    return this.deps.folder() !== undefined;
  }

  /** The one hook: a sending ends with it, whatever else the session has,
   *  so one sending is one write. */
  onSessionEnd = (d: Delivery) => this.export(d.session.id);

  /** Whether this session has a file from here. */
  async has(sessionId: string): Promise<boolean> {
    return (await this.deps.written.load())?.files[sessionId] !== undefined;
  }

  /** One at a time: two sessions must not pick the same name. */
  private export(sessionId: string): Promise<void> {
    const next = this.queue.then(
      () => this.write(sessionId),
      () => this.write(sessionId),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async write(sessionId: string): Promise<void> {
    const folder = this.deps.folder();
    // Turned off since it was queued: trying again can't help.
    if (folder === undefined) throw new NotetakerError("INTEGRATION_REJECTED", "no export folder is chosen");
    const record = await this.deps.read(sessionId);
    // Deleted since: nothing to write, and nothing to try again.
    if (!record) return;
    const files = (await this.deps.written.load())?.files ?? {};
    const before = files[sessionId];
    const name = await this.nameFor(sessionId, folder, exportFileName(record, "markdown"), files);
    await this.deps.files.write(join(folder, name), this.deps.render(record));
    if (before && (before.folder !== folder || before.name !== name)) {
      // Only in the folder still in use: a file in an earlier folder is the user's now.
      if (before.folder === folder) await this.deps.files.remove(join(folder, before.name));
    }
    await this.deps.written.save({ schemaVersion: 1, files: { ...files, [sessionId]: { folder, name } } });
  }

  /** The session's own name when it has one that still fits; else the
   *  first of name.md, name-2.md, ... that no other session and no other
   *  file has. */
  private async nameFor(sessionId: string, folder: string, wanted: string, files: FolderExportFile["files"]): Promise<string> {
    const stem = wanted.replace(/\.md$/, "");
    const mine = files[sessionId];
    const own = (name: string) => mine?.folder === folder && mine.name === name;
    const taken = new Set(Object.entries(files).flatMap(([id, f]) => (id !== sessionId && f.folder === folder ? [f.name] : [])));
    for (let n = 1; ; n++) {
      const name = n === 1 ? `${stem}.md` : `${stem}-${n}.md`;
      if (taken.has(name)) continue;
      if (own(name) || !(await this.deps.files.exists(join(folder, name)))) return name;
    }
  }
}
