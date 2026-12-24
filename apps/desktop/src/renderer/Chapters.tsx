import type { Chapter } from "@notetaker/protocol";
import { Sections } from "./NotesPanel.js";
import { formatOffset } from "./transcript-state.js";

interface Props {
  chapters: readonly Chapter[];
  starts: ReadonlyMap<string, number>;
  onShowSource: (segmentId: string) => void;
}

/** The session chapter by chapter: a line or two each, details on opening. */
export function Chapters({ chapters, starts, onShowSource }: Props) {
  return (
    <section className="panel" aria-labelledby="chapters-h">
      <h2 id="chapters-h">Chapters</h2>
      {chapters.map((c) => (
        <details key={c.firstSeq} className="chapter">
          <summary>
            <time>{formatOffset(c.startMs)}</time>
            <strong>{c.title}</strong>
            <span className="brief">{c.brief}</span>
          </summary>
          <Sections sections={[{ key: "details", title: "What happened", items: c.details }]} starts={starts} onShowSource={onShowSource} />
        </details>
      ))}
    </section>
  );
}
