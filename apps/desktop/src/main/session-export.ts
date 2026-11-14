import { ExportRequest } from "@notetaker/protocol";
import { exportFileName, NotetakerError, toExportFile, toMarkdown, type Clock, type ProfileRegistry, type SessionStore } from "@notetaker/core";
import type { ExportResult } from "../shared/bridge.js";

export interface SessionExporterDeps {
  store: Pick<SessionStore, "get">;
  profiles: ProfileRegistry;
  clock: Clock;
  /** Asks where to save; undefined when the user cancels. */
  chooseFile(defaultName: string, format: ExportRequest["format"]): Promise<string | undefined>;
  writeFile(path: string, contents: string): Promise<void>;
}

/** Saves a stored session as Markdown or JSON. The renderer only names the
 *  session and format; the contents are built here from the store. */
export class SessionExporter {
  constructor(private readonly deps: SessionExporterDeps) {}

  async handle(raw: unknown): Promise<ExportResult> {
    const parsed = ExportRequest.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const { sessionId, format } = parsed.data;
    const record = await this.deps.store.get(sessionId);
    if (!record) return failure(new NotetakerError("SESSION_NOT_FOUND"));

    const path = await this.deps.chooseFile(exportFileName(record, format), format);
    if (path === undefined) return { ok: true, saved: false };
    const profileTitle = this.deps.profiles.has(record.session.profile) ? this.deps.profiles.get(record.session.profile).title : undefined;
    const contents =
      format === "markdown"
        ? toMarkdown(record, profileTitle === undefined ? {} : { profileTitle })
        : `${JSON.stringify(toExportFile(record, this.deps.clock.now()), null, 2)}\n`;
    try {
      await this.deps.writeFile(path, contents);
    } catch (cause) {
      return failure(new NotetakerError("EXPORT_FAILED", undefined, { cause }));
    }
    return { ok: true, saved: true };
  }
}

function failure(e: NotetakerError): ExportResult {
  return { ok: false, code: e.code, message: e.message };
}
