import { existsSync } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NotetakerError } from "@notetaker/core";
import type { PreferencesFile, SessionsFolderView } from "@notetaker/protocol";

/** Where sessions are on disk: the stores and services ask this for the
 *  folder of a session instead of joining a root themselves. */
interface SessionFolders {
  /** The folder of a session: where it is, or where it will be made. */
  dir(sessionId: string): string;
  /** Every folder that may hold sessions; new sessions go to the first. */
  roots(): readonly string[];
}

/** One folder (tests, simple hosts) or several. */
export type SessionsRoot = string | SessionFolders;

export function sessionDir(root: SessionsRoot, sessionId: string): string {
  return typeof root === "string" ? join(root, sessionId) : root.dir(sessionId);
}

export function sessionRoots(root: SessionsRoot): readonly string[] {
  return typeof root === "string" ? [root] : root.roots();
}

/** The folder's name inside Documents. */
const FOLDER = "Notetaker";

export interface DefaultFolderDeps {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  /** The user's Documents folder, as this system names it. */
  documents: () => string;
  /** /proc/version, where there is one. */
  kernel: () => Promise<string>;
  /** Runs a program and gives what it printed; rejects when it can't run. */
  run: (file: string, args: string[]) => Promise<string>;
}

/**
 * The folder sessions go to unless the user chose one: Documents/Notetaker.
 * Under WSL it is the Windows Documents folder, reached through the mounted
 * drive, so a recording can be opened from Windows; undefined there when
 * Windows can't be asked (the caller keeps the app's own folder).
 */
export async function defaultSessionsFolder(deps: DefaultFolderDeps): Promise<string | undefined> {
  if (deps.platform !== "linux" || !(await isWsl(deps))) return join(deps.documents(), FOLDER);
  const documents = await windowsDocuments(deps.run);
  return documents === undefined ? undefined : `${documents.replace(/\/+$/, "")}/${FOLDER}`;
}

async function isWsl(deps: Pick<DefaultFolderDeps, "env" | "kernel">): Promise<boolean> {
  if (deps.env.WSL_DISTRO_NAME) return true;
  return /microsoft/i.test(await deps.kernel().catch(() => ""));
}

const POWERSHELL = ["powershell.exe", "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"];
const CMD = ["cmd.exe", "/mnt/c/Windows/System32/cmd.exe"];
const DRIVE_PATH = /^([A-Za-z]):\\(.*)$/;

/** The Windows Documents folder as a Linux path. Windows is asked for it
 *  (it may have been moved, for example into OneDrive); if PowerShell can't
 *  run, it is Documents in the profile folder. */
async function windowsDocuments(run: DefaultFolderDeps["run"]): Promise<string | undefined> {
  const asked =
    (await firstAnswer(run, POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('MyDocuments')"])) ??
    (await firstAnswer(run, CMD, ["/d", "/c", "echo %USERPROFILE%"]).then((profile) => profile && `${profile}\\Documents`));
  if (asked === undefined) return undefined;
  const converted = await run("wslpath", ["-u", asked]).then(
    (out) => out.trim(),
    () => "",
  );
  if (converted.startsWith("/")) return converted;
  const parts = DRIVE_PATH.exec(asked);
  return parts ? `/mnt/${parts[1]!.toLowerCase()}/${parts[2]!.replaceAll("\\", "/")}` : undefined;
}

/** What the first of these programs that runs printed, if it is a path on a drive. */
async function firstAnswer(run: DefaultFolderDeps["run"], programs: readonly string[], args: string[]): Promise<string | undefined> {
  for (const program of programs) {
    try {
      const line = (await run(program, args)).trim().split(/\r?\n/).at(-1)?.trim() ?? "";
      if (DRIVE_PATH.test(line)) return line;
    } catch {
      // not there, or not allowed to run: the next one
    }
  }
  return undefined;
}

/** True when the folder is there (or could be made) and a file can be written in it. */
export async function folderUsable(path: string, create: boolean): Promise<boolean> {
  const probe = join(path, `.notetaker-${process.pid}.tmp`);
  try {
    if (create) await mkdir(path, { recursive: true });
    if (!(await stat(path)).isDirectory()) return false;
    await writeFile(probe, "");
    await rm(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

type FolderPreferences = Pick<Extract<PreferencesFile, { schemaVersion: 1 }>, "sessionsFolder" | "sessionsFoldersUsed">;

export interface SessionsFolderDeps {
  /** The app's own folder for sessions: where they were kept before there
   *  was a choice, and where they go when no other folder can be used. */
  fallback: string;
  /** The folder to use unless the user chose one; undefined = none found. */
  defaultFolder: () => Promise<string | undefined>;
  preferences: { load: () => Promise<PreferencesFile | undefined>; update: (patch: FolderPreferences) => Promise<unknown> };
  warn: (message: string) => void;
  usable?: (path: string, create: boolean) => Promise<boolean>;
  exists?: (path: string) => boolean;
}

/**
 * The sessions folder: one place that says where sessions are kept.
 *
 * New sessions go to the folder the user chose in Settings, else to the
 * default (Documents/Notetaker), else to the app's own folder. Sessions are
 * never moved: every folder that was ever used is remembered and read, so a
 * session stays where it was made and still shows in History.
 */
export class SessionsFolder implements SessionFolders {
  private current: string | undefined;
  private chosen = false;
  private problem: SessionsFolderView["problem"];
  private others: string[] = [];
  /** Where each session was found or placed, so it stays there. */
  private readonly placed = new Map<string, string>();
  private readonly usable: (path: string, create: boolean) => Promise<boolean>;
  private readonly exists: (path: string) => boolean;

  constructor(private readonly deps: SessionsFolderDeps) {
    this.usable = deps.usable ?? folderUsable;
    this.exists = deps.exists ?? existsSync;
  }

  /** Decides the folder. Called once, before anything reads a session. */
  async start(): Promise<void> {
    const prefs = await this.deps.preferences.load().catch(() => undefined);
    const chosen = prefs?.sessionsFolder;
    this.others = prefs?.sessionsFoldersUsed ?? [];
    if (chosen !== undefined) {
      // A chosen folder is not made again: if it is gone, so may be its drive.
      if (await this.usable(chosen, false)) return this.use(chosen, true);
      this.deps.warn(`sessions folder ${chosen} can't be used; keeping new sessions in ${this.deps.fallback}`);
      this.problem = { code: "SESSIONS_FOLDER_UNUSABLE", folder: chosen };
      this.chosen = true;
      this.current = this.deps.fallback;
      return;
    }
    await this.useDefault();
  }

  /** Keeps new sessions in this folder from now on. */
  async choose(path: string): Promise<void> {
    const folder = resolve(path);
    if (!(await this.usable(folder, false))) throw new NotetakerError("SESSIONS_FOLDER_UNUSABLE");
    await this.use(folder, true);
  }

  /** Back to the default folder. */
  async reset(): Promise<void> {
    await this.useDefault();
  }

  view(): SessionsFolderView {
    return { path: this.folder(), chosen: this.chosen, ...(this.problem && { problem: this.problem }) };
  }

  roots(): readonly string[] {
    return [...new Set([this.folder(), ...this.others, this.deps.fallback])];
  }

  dir(sessionId: string): string {
    const known = this.placed.get(sessionId);
    if (known !== undefined) return known;
    const roots = this.roots();
    const dir = roots.map((root) => join(root, sessionId)).find((d) => this.exists(d)) ?? join(roots[0]!, sessionId);
    this.placed.set(sessionId, dir);
    return dir;
  }

  private folder(): string {
    if (this.current === undefined) throw new Error("SessionsFolder.start() has not run");
    return this.current;
  }

  private async useDefault(): Promise<void> {
    const found = await this.deps.defaultFolder().catch(() => undefined);
    if (found !== undefined && (await this.usable(found, true))) return this.use(found, false);
    if (found !== undefined) this.deps.warn(`the default sessions folder ${found} can't be used; keeping sessions in ${this.deps.fallback}`);
    await this.use(this.deps.fallback, false);
  }

  private async use(folder: string, chosen: boolean): Promise<void> {
    // The folder that was in use stays one to read from.
    const used = [...new Set([...this.others, ...(this.current === undefined ? [] : [this.current]), folder])].filter((f) => f !== this.deps.fallback);
    this.current = folder;
    this.chosen = chosen;
    this.problem = undefined;
    this.others = used;
    try {
      await this.deps.preferences.update({ sessionsFolder: chosen ? folder : undefined, sessionsFoldersUsed: used });
    } catch {
      this.deps.warn("the sessions folder couldn't be saved to preferences.json");
    }
  }
}
