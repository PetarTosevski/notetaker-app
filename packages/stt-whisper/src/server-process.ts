import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { constants, setPriority } from "node:os";
import { dirname } from "node:path";

export interface WhisperServerProcessOptions {
  /** Path to whisper-server (whisper-server.exe on Windows). */
  binary: string;
  /** Path to a ggml model file. */
  model: string;
  threads?: number;
  /** Let other programs go first (long background jobs). */
  lowPriority?: boolean;
  /** How long model loading may take. */
  startupTimeoutMs?: number;
  /** Server log lines. Off by default: the server echoes transcripts (rule S5). */
  onLog?: (line: string) => void;
}

/**
 * Runs whisper.cpp's server as a child process on a free localhost port.
 * Node-only; the desktop main process owns it.
 */
export class WhisperServerProcess {
  private child: ChildProcess | undefined;
  private url: string | undefined;

  constructor(private readonly opts: WhisperServerProcessOptions) {}

  get baseUrl(): string {
    if (!this.url) throw new Error("whisper-server is not running");
    return this.url;
  }

  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null;
  }

  /** The model file this server loads. */
  get model(): string {
    return this.opts.model;
  }

  async start(): Promise<string> {
    if (this.running) return this.baseUrl;
    const port = await freePort();
    const binDir = dirname(this.opts.binary);
    const args = [
      "-m", this.opts.model,
      "--host", "127.0.0.1",
      "--port", String(port),
      "-t", String(this.opts.threads ?? defaultThreads()),
    ];
    const child = spawn(this.opts.binary, args, {
      cwd: binDir,
      // The Linux build ships its shared libraries next to the binary.
      env: { ...process.env, LD_LIBRARY_PATH: [binDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    if (this.opts.lowPriority && child.pid !== undefined) {
      try {
        setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // it only runs at normal priority then
      }
    }
    const log = this.opts.onLog;
    for (const s of [child.stdout, child.stderr]) {
      s?.setEncoding("utf8");
      s?.on("data", (chunk: string) => log && chunk.split(/\r?\n/).filter(Boolean).forEach(log));
    }

    const url = `http://127.0.0.1:${port}`;
    const exited = new Promise<never>((_, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`whisper-server exited with code ${code}`)));
    });
    exited.catch(() => undefined); // handled through the race below
    await Promise.race([waitUntilUp(url, this.opts.startupTimeoutMs ?? 120_000), exited]);
    this.url = url;
    return url;
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.url = undefined;
    if (!child || child.exitCode !== null) return;
    const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill();
    await done;
  }
}

/** Leaves cores for the UI and audio capture. */
export function defaultThreads(cores = navigatorCores()): number {
  return Math.max(2, Math.min(8, cores - 2));
}

function navigatorCores(): number {
  return globalThis.navigator?.hardwareConcurrency ?? 4;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitUntilUp(url: string, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`whisper-server did not start within ${timeoutMs} ms`);
}
