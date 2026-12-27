import { z } from "zod";

/** Messages between the app and the OpenVINO worker process (rule D1). */
export const OpenVinoRequest = z.object({
  id: z.number().int(),
  /** 16 kHz mono. */
  samples: z.instanceof(Int16Array),
  language: z.string(),
  prompt: z.string().optional(),
});
export type OpenVinoRequest = z.infer<typeof OpenVinoRequest>;

export const Heard = z.object({
  text: z.string(),
  /** Like whisper.cpp's: a new word starts with a space. In seconds. */
  words: z.array(z.object({ word: z.string(), start: z.number(), end: z.number() })),
});
export type Heard = z.infer<typeof Heard>;

export const OpenVinoReply = z.union([
  z.object({ id: z.number().int(), result: Heard }),
  z.object({ id: z.number().int(), error: z.string() }),
]);
export type OpenVinoReply = z.infer<typeof OpenVinoReply>;
