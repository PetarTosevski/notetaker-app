import { z } from "zod";

/** Messages between the app and the voice worker process (rule D1). */
export const WorkerRequest = z.object({ id: z.number().int(), samples: z.instanceof(Int16Array) });
export type WorkerRequest = z.infer<typeof WorkerRequest>;

export const WorkerReply = z.union([
  z.object({
    id: z.number().int(),
    result: z.object({
      voices: z.array(z.object({ embedding: z.array(z.number()), speechMs: z.number() })),
      turns: z.array(z.object({ startMs: z.number().int(), endMs: z.number().int(), voice: z.number().int() })),
    }),
  }),
  z.object({ id: z.number().int(), error: z.string() }),
]);
export type WorkerReply = z.infer<typeof WorkerReply>;
