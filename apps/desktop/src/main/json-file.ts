import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";

/**
 * A small JSON document on disk, validated on read (rule 6) and replaced
 * atomically on write. A missing file reads as undefined; an invalid one
 * also reads as undefined, with a warning, so the app still starts.
 */
export function jsonFile<T extends z.ZodType>(path: string, schema: T, warn: (m: string) => void, mode = 0o600) {
  return {
    async load(): Promise<z.infer<T> | undefined> {
      let raw: string;
      try {
        raw = await readFile(path, "utf8");
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined;
        throw e;
      }
      try {
        const parsed = schema.safeParse(JSON.parse(raw));
        if (parsed.success) return parsed.data;
      } catch {
        // not JSON
      }
      warn(`${path} is unreadable or has an unknown schemaVersion; ignoring it`);
      return undefined;
    },
    async save(value: z.infer<T>): Promise<void> {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, JSON.stringify(value), { encoding: "utf8", mode, flush: true });
      await rename(`${path}.tmp`, path);
    },
  };
}
