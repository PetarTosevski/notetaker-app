import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorCode } from "@notetaker/core";
import type { PreferencesFile } from "@notetaker/protocol";
import { defaultSessionsFolder, folderUsable, sessionDir, sessionRoots, SessionsFolder, type DefaultFolderDeps } from "../src/main/sessions-folder.js";

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "nt-folder-"));
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

describe("the default sessions folder", () => {
  const deps = (over: Partial<DefaultFolderDeps>): DefaultFolderDeps => ({
    platform: "win32",
    env: {},
    documents: () => join("C:", "Users", "Ana", "Documents"),
    kernel: async () => "Linux version 6.1 (gcc)",
    run: async () => Promise.reject(new Error("no such program")),
    ...over,
  });
  /** Windows programs as WSL runs them. */
  const windows = (answers: Record<string, string | undefined>) => {
    const ran: string[] = [];
    const run: DefaultFolderDeps["run"] = async (file) => {
      ran.push(file);
      const answer = answers[file];
      if (answer === undefined) throw new Error(`${file}: not found`);
      return answer;
    };
    return { ran, run };
  };

  it("is Notetaker in Documents on Windows, macOS and plain Linux", async () => {
    expect(await defaultSessionsFolder(deps({}))).toBe(join("C:", "Users", "Ana", "Documents", "Notetaker"));
    expect(await defaultSessionsFolder(deps({ platform: "darwin", documents: () => "/Users/ana/Documents" }))).toBe(join("/Users/ana/Documents", "Notetaker"));
    expect(await defaultSessionsFolder(deps({ platform: "linux", documents: () => "/home/ana/Documents" }))).toBe(join("/home/ana/Documents", "Notetaker"));
  });

  it("under WSL is the Windows Documents folder, as Windows names it, through the mounted drive", async () => {
    // Documents moved into OneDrive: only Windows knows.
    const { run, ran } = windows({ "powershell.exe": "C:\\Users\\Ana\\OneDrive\\Documents\r\n", wslpath: "/mnt/c/Users/Ana/OneDrive/Documents\n" });
    expect(await defaultSessionsFolder(deps({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, run }))).toBe("/mnt/c/Users/Ana/OneDrive/Documents/Notetaker");
    expect(ran).toEqual(["powershell.exe", "wslpath"]);
    // No WSL_DISTRO_NAME (started from a service): the kernel says it.
    expect(await defaultSessionsFolder(deps({ platform: "linux", kernel: async () => "Linux version 6.18-microsoft-standard-WSL2", run }))).toBe("/mnt/c/Users/Ana/OneDrive/Documents/Notetaker");
  });

  it("falls back from PowerShell to the profile folder, and from wslpath to /mnt/<drive>", async () => {
    const { run, ran } = windows({ "/mnt/c/Windows/System32/cmd.exe": "D:\\People\\Ana\r\n" });
    expect(await defaultSessionsFolder(deps({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, run }))).toBe("/mnt/d/People/Ana/Documents/Notetaker");
    expect(ran).toEqual(["powershell.exe", "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", "cmd.exe", "/mnt/c/Windows/System32/cmd.exe", "wslpath"]);
  });

  it("has none under WSL when Windows can't be asked or answers with no drive path", async () => {
    expect(await defaultSessionsFolder(deps({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } }))).toBeUndefined();
    const { run } = windows({ "powershell.exe": "\\\\server\\home\\Documents\r\n", "cmd.exe": "%USERPROFILE%\r\n" });
    expect(await defaultSessionsFolder(deps({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, run }))).toBeUndefined();
  });
});

describe("the sessions folder", () => {
  function setup(stored: PreferencesFile | undefined, over: { defaultFolder?: () => Promise<string | undefined> } = {}) {
    let file = stored;
    const warnings: string[] = [];
    const folder = new SessionsFolder({
      fallback: join(tmp, "app", "sessions"),
      defaultFolder: over.defaultFolder ?? (async () => join(tmp, "Documents", "Notetaker")),
      preferences: {
        load: async () => file,
        update: async (patch) => {
          file = JSON.parse(JSON.stringify({ ...(file ?? { schemaVersion: 1 }), ...patch })) as PreferencesFile;
        },
      },
      warn: (m) => warnings.push(m),
    });
    return { folder, warnings, prefs: () => file };
  }
  const old = () => join(tmp, "app", "sessions");
  const docs = () => join(tmp, "Documents", "Notetaker");

  it("uses Documents/Notetaker by default, makes it, and still reads the app's own folder", async () => {
    const { folder, prefs } = setup(undefined);
    await folder.start();
    expect(folder.view()).toEqual({ path: docs(), chosen: false });
    expect(folder.roots()).toEqual([docs(), old()]);
    expect(await readdir(docs())).toEqual([]);
    // Remembered as a folder that may hold sessions; not as a choice.
    expect(prefs()).toEqual({ schemaVersion: 1, sessionsFoldersUsed: [docs()] });
  });

  it("keeps a session where it is, and puts a new one in the current folder", async () => {
    await mkdir(join(old(), "ses_old"), { recursive: true });
    const { folder } = setup(undefined);
    await folder.start();
    expect(folder.dir("ses_old")).toBe(join(old(), "ses_old"));
    expect(folder.dir("ses_new")).toBe(join(docs(), "ses_new"));
    expect(sessionDir(folder, "ses_new")).toBe(join(docs(), "ses_new"));
    expect(sessionRoots(folder)).toEqual([docs(), old()]);
    expect(sessionDir("/one", "ses_1")).toBe(join("/one", "ses_1"));
    expect(sessionRoots("/one")).toEqual(["/one"]);
  });

  it("changes to a chosen folder: new sessions go there, earlier ones stay readable, and a session being made stays put", async () => {
    const { folder, prefs } = setup(undefined);
    await folder.start();
    const live = folder.dir("ses_live"); // asked for before its folder is on disk
    const chosen = join(tmp, "elsewhere");
    await mkdir(chosen);
    await folder.choose(chosen);
    expect(folder.view()).toEqual({ path: chosen, chosen: true });
    expect(folder.roots()).toEqual([chosen, docs(), old()]);
    expect(folder.dir("ses_live")).toBe(live);
    expect(folder.dir("ses_next")).toBe(join(chosen, "ses_next"));
    expect(prefs()).toEqual({ schemaVersion: 1, sessionsFolder: chosen, sessionsFoldersUsed: [docs(), chosen] });

    // The next start reads the choice.
    const again = setup(prefs());
    await again.folder.start();
    expect(again.folder.view()).toEqual({ path: chosen, chosen: true });
    expect(again.folder.roots()).toEqual([chosen, docs(), old()]);

    // Back to the default: the chosen folder is still read.
    await again.folder.reset();
    expect(again.folder.view()).toEqual({ path: docs(), chosen: false });
    expect(again.folder.roots()).toEqual([docs(), chosen, old()]);
    expect(again.prefs()).toEqual({ schemaVersion: 1, sessionsFoldersUsed: [docs(), chosen] });
  });

  it("refuses a folder it can't write to, by code, and changes nothing", async () => {
    const { folder, prefs } = setup(undefined);
    await folder.start();
    const before = prefs();
    await writeFile(join(tmp, "a-file"), "");
    for (const bad of [join(tmp, "missing"), join(tmp, "a-file")]) {
      expect(errorCode(await folder.choose(bad).catch((e: unknown) => e))).toBe("SESSIONS_FOLDER_UNUSABLE");
    }
    expect(folder.view()).toEqual({ path: docs(), chosen: false });
    expect(prefs()).toEqual(before);
  });

  it("when the chosen folder is gone at start, keeps new sessions in the app's own folder and says which folder failed", async () => {
    const gone = join(tmp, "unplugged");
    const { folder, warnings, prefs } = setup({ schemaVersion: 1, sessionsFolder: gone, sessionsFoldersUsed: [gone] });
    await folder.start();
    expect(folder.view()).toEqual({ path: old(), chosen: true, problem: { code: "SESSIONS_FOLDER_UNUSABLE", folder: gone } });
    expect(folder.roots()).toEqual([old(), gone]);
    expect(folder.dir("ses_1")).toBe(join(old(), "ses_1"));
    expect(warnings).toHaveLength(1);
    // The choice is kept: the drive may be back next time.
    expect(prefs()).toMatchObject({ sessionsFolder: gone });

    // Choosing a good folder ends the problem.
    await mkdir(join(tmp, "good"));
    await folder.choose(join(tmp, "good"));
    expect(folder.view()).toEqual({ path: join(tmp, "good"), chosen: true });
  });

  it("uses the app's own folder when there is no default, or the default can't be made", async () => {
    const none = setup(undefined, { defaultFolder: async () => undefined });
    await none.folder.start();
    expect(none.folder.view()).toEqual({ path: old(), chosen: false });
    expect(none.folder.roots()).toEqual([old()]);
    expect(none.warnings).toEqual([]);

    await writeFile(join(tmp, "blocked"), "");
    const blocked = setup(undefined, { defaultFolder: async () => join(tmp, "blocked", "Notetaker") });
    await blocked.folder.start();
    expect(blocked.folder.view()).toEqual({ path: old(), chosen: false });
    expect(blocked.warnings).toHaveLength(1);

    const failing = setup(undefined, { defaultFolder: async () => Promise.reject(new Error("no Windows")) });
    await failing.folder.start();
    expect(failing.folder.view().path).toBe(old());
  });

  it("is asked for nothing before it has started", () => {
    expect(() => setup(undefined).folder.roots()).toThrow();
  });

  it("tells a writable folder from a missing one", async () => {
    expect(await folderUsable(tmp, false)).toBe(true);
    expect(await readdir(tmp)).toEqual([]);
    expect(await folderUsable(join(tmp, "new", "deep"), false)).toBe(false);
    expect(await folderUsable(join(tmp, "new", "deep"), true)).toBe(true);
  });
});
