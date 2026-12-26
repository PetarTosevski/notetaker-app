import { unit, type BlockVoice, type Clock, type IdGenerator } from "@notetaker/core";
import type { KnownPerson, VoiceBookFile } from "@notetaker/protocol";

export interface VoiceBookDeps {
  file: { load(): Promise<VoiceBookFile | undefined>; save(file: VoiceBookFile): Promise<void> };
  clock: Clock;
  ids: IdGenerator;
}

/** The voices the user asked to remember (voices.json). Nothing gets in by
 *  itself, and forgetting somebody deletes their voice. */
export class VoiceBook {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: VoiceBookDeps) {}

  async people(): Promise<KnownPerson[]> {
    await this.queue;
    return (await this.deps.file.load())?.people ?? [];
  }

  /** Adds a person, or makes the voice of one with that name better. */
  remember(o: { name: string; voice: BlockVoice; analyzer: string; sessionId: string }): Promise<void> {
    return this.change((people) => {
      const known = people.find((p) => p.analyzer === o.analyzer && p.name.toLocaleLowerCase() === o.name.toLocaleLowerCase());
      const updatedAt = this.deps.clock.now();
      if (!known) return [...people, { id: this.deps.ids.next("voice"), name: o.name, embedding: o.voice.embedding, analyzer: o.analyzer, speechMs: o.voice.speechMs, sessionIds: [o.sessionId], updatedAt }];
      // The same session again adds nothing new.
      if (known.sessionIds.includes(o.sessionId)) return people;
      const embedding = unit(known.embedding.map((x, i) => x * known.speechMs + o.voice.embedding[i]! * o.voice.speechMs));
      return people.map((p) => (p === known ? { ...p, embedding, speechMs: p.speechMs + o.voice.speechMs, sessionIds: [...p.sessionIds, o.sessionId], updatedAt } : p));
    });
  }

  forget(personId: string): Promise<void> {
    return this.change((people) => people.filter((p) => p.id !== personId));
  }

  private change(op: (people: KnownPerson[]) => KnownPerson[]): Promise<void> {
    const result = this.queue.then(async () => {
      const before = (await this.deps.file.load())?.people ?? [];
      const after = op(before);
      if (after !== before) await this.deps.file.save({ schemaVersion: 1, people: after });
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
}
