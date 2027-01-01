import { appendFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionDir, sessionRoots, type SessionsRoot } from "./sessions-folder.js";
import { z } from "zod";
import { NotesUpdate, Session, SessionSpeakers, Summary, TranscriptGap, TranscriptRepair, TranscriptSegment, type SessionRecord } from "@notetaker/protocol";
import { sessionProgress, type SessionOverview, type SessionStore } from "@notetaker/core";

/** session.json (rule D2: schemaVersion, readers dispatch on it). */
const SessionFileV1 = z.object({
  schemaVersion: z.literal(1),
  session: Session,
  notes: NotesUpdate.optional(),
  summary: Summary.optional(),
  speakers: SessionSpeakers.optional(),
  repair: TranscriptRepair.optional(),
  /** Stretches the live transcript missed (2027-01-01). They go with the
   *  transcript: a new one starts without any. */
  gaps: z.array(TranscriptGap).optional(),
  /** Which transcript is the current one; without it, the first. */
  revision: z.number().int().min(2).optional(),
});
const SessionFile = z.discriminatedUnion("schemaVersion", [SessionFileV1]);
type SessionFile = z.infer<typeof SessionFile>;

/** Ids become directory names, so only plain ids are accepted (an id from
 *  the local API must not walk out of the sessions folder). */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Sessions on disk, one folder each:
 *   <root>/<sessionId>/session.json    snapshot, notes, summary (replaced atomically)
 *   <root>/<sessionId>/segments.jsonl  final segments, one per line (append-only, rule 8)
 * A recording that was transcribed again has segments-<n>.jsonl for its nth
 * transcript; session.json names the current one, and session-<n>.json keeps
 * the snapshot, notes and summary that belong to an earlier one.
 * Everything read back is validated with the protocol schemas (rule 6). A
 * torn last line (crash mid-write) or a corrupt file is skipped with a
 * warning instead of failing the whole list.
 */
export class FileSessionStore implements SessionStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly root: SessionsRoot,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  async putSession(session: Session): Promise<void> {
    await this.serial(async () => {
      const current = await this.readSessionFile(session.id);
      await mkdir(this.dir(session.id), { recursive: true });
      await this.writeSessionFile({ ...(current ?? { schemaVersion: 1 }), schemaVersion: 1, session });
    });
  }

  async appendSegment(segment: TranscriptSegment): Promise<void> {
    const { revision } = await this.requireSessionFile(segment.sessionId);
    await appendFile(join(this.dir(segment.sessionId), segmentsFile(revision)), `${JSON.stringify(segment)}\n`, "utf8");
  }

  async appendGap(sessionId: string, gap: TranscriptGap): Promise<void> {
    await this.serial(async () => {
      const file = await this.requireSessionFile(sessionId);
      await this.writeSessionFile({ ...file, gaps: [...(file.gaps ?? []), gap] });
    });
  }

  async replaceTranscript(session: Session, segments: readonly TranscriptSegment[]): Promise<void> {
    await this.serial(async () => {
      const old = await this.requireSessionFile(session.id);
      const dir = this.dir(session.id);
      const revision = (old.revision ?? 1) + 1;
      // Written over when a crash left one behind: nothing points to it yet.
      const file = await open(join(dir, segmentsFile(revision)), "w");
      try {
        await file.writeFile(segments.map((s) => `${JSON.stringify(s)}\n`).join(""), "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await writeFile(join(dir, `session-${revision - 1}.json`), JSON.stringify(old), "utf8");
      // The switch: one rename, so a crash leaves either transcript whole.
      await this.writeSessionFile({ schemaVersion: 1, session, revision, ...(old.speakers && { speakers: old.speakers }) });
    });
  }

  async putNotes(notes: NotesUpdate): Promise<void> {
    await this.change(notes.sessionId, { notes });
  }

  async putSummary(summary: Summary): Promise<void> {
    await this.change(summary.sessionId, { summary });
  }

  async putSpeakers(speakers: SessionSpeakers): Promise<void> {
    await this.change(speakers.sessionId, { speakers });
  }

  async putRepair(repair: TranscriptRepair): Promise<void> {
    await this.change(repair.sessionId, { repair });
  }

  async list(limit: number): Promise<Session[]> {
    return (await this.newest(limit)).map((f) => f.session);
  }

  async overview(limit: number): Promise<SessionOverview[]> {
    return Promise.all(
      (await this.newest(limit)).map(async (f) => ({
        session: f.session,
        // The transcript's size says whether there is one, without reading it.
        progress: sessionProgress(f.session.id, { transcribed: await this.hasSegments(f.session.id, f.revision), speakers: f.speakers, summary: f.summary }),
      })),
    );
  }

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    const file = await this.readSessionFile(sessionId);
    if (!file) return undefined;
    return {
      session: file.session,
      segments: await this.readSegments(sessionId, file.revision),
      ...(file.revision !== undefined && { revision: file.revision }),
      ...(file.notes && { notes: file.notes }),
      ...(file.summary && { summary: file.summary }),
      ...(file.speakers && { speakers: file.speakers }),
      ...(file.repair && { repair: file.repair }),
      ...(file.gaps && file.gaps.length > 0 && { gaps: file.gaps }),
    };
  }

  // ------------------------------------------------------------- internals

  /** The newest session files, newest first. */
  private async newest(limit: number): Promise<SessionFile[]> {
    // A session is in one folder; if an id is in two, the first folder's counts.
    const ids = new Set<string>();
    for (const root of sessionRoots(this.root)) {
      try {
        for (const d of await readdir(root, { withFileTypes: true })) if (d.isDirectory()) ids.add(d.name);
      } catch (e) {
        // A folder that is gone (an unplugged drive) has no sessions to show.
        if (!isNotFound(e)) this.warn(`sessions folder ${root} can't be read`);
      }
    }
    const files = await Promise.all([...ids].map((id) => this.readSessionFile(id)));
    return files
      .flatMap((f) => (f ? [f] : []))
      .sort((a, b) => b.session.createdAt - a.session.createdAt)
      .slice(0, limit);
  }

  private async hasSegments(sessionId: string, revision: number | undefined): Promise<boolean> {
    try {
      return (await stat(join(this.dir(sessionId), segmentsFile(revision)))).size > 0;
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
  }

  private change(sessionId: string, patch: Partial<Pick<SessionFile, "notes" | "summary" | "speakers" | "repair">>): Promise<void> {
    return this.serial(async () => this.writeSessionFile({ ...(await this.requireSessionFile(sessionId)), ...patch }));
  }

  /** One change of session.json at a time: each reads it, then writes it. */
  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private dir(sessionId: string): string {
    if (!SAFE_ID.test(sessionId)) throw new Error(`unsafe session id: ${JSON.stringify(sessionId)}`);
    return sessionDir(this.root, sessionId);
  }

  private async requireSessionFile(sessionId: string): Promise<SessionFile> {
    const file = await this.readSessionFile(sessionId);
    if (!file) throw new Error(`session ${sessionId} was never stored`);
    return file;
  }

  private async readSessionFile(sessionId: string): Promise<SessionFile | undefined> {
    if (!SAFE_ID.test(sessionId)) return undefined;
    let raw: string;
    try {
      raw = await readFile(join(this.dir(sessionId), "session.json"), "utf8");
    } catch (e) {
      if (isNotFound(e)) return undefined;
      throw e;
    }
    try {
      const parsed = SessionFile.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // not JSON: reported below
    }
    this.warn(`sessions: ${sessionId}/session.json is unreadable or has an unknown schemaVersion; skipping it`);
    return undefined;
  }

  private async writeSessionFile(file: SessionFile): Promise<void> {
    const path = join(this.dir(file.session.id), "session.json");
    await writeFile(`${path}.tmp`, JSON.stringify(file), "utf8");
    await rename(`${path}.tmp`, path);
  }

  private async readSegments(sessionId: string, revision: number | undefined): Promise<TranscriptSegment[]> {
    let raw: string;
    try {
      raw = await readFile(join(this.dir(sessionId), segmentsFile(revision)), "utf8");
    } catch (e) {
      if (isNotFound(e)) return [];
      throw e;
    }
    const segments: TranscriptSegment[] = [];
    let skipped = 0;
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = TranscriptSegment.safeParse(JSON.parse(line));
        if (parsed.success) {
          segments.push(parsed.data);
          continue;
        }
      } catch {
        // torn or corrupt line
      }
      skipped += 1;
    }
    if (skipped > 0) this.warn(`sessions: skipped ${skipped} unreadable transcript line(s) in ${sessionId}`);
    return segments.sort((a, b) => a.seq - b.seq);
  }
}

function segmentsFile(revision = 1): string {
  return revision === 1 ? "segments.jsonl" : `segments-${revision}.jsonl`;
}

function isNotFound(e: unknown): boolean {
  return e instanceof Error && "code" in e && e.code === "ENOENT";
}
