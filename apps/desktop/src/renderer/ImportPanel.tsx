import { useRef, useState } from "react";
import { importFile } from "./audio/import-file.js";
import { errorCopy } from "./errors.js";
import { parseLanguages } from "./transcript-state.js";

interface Props {
  /** From the start form: the import uses its title, profile and language. */
  title: string;
  profile: string;
  languages: string;
  onImported: (sessionId: string) => void;
}

/** Makes a session of an existing recording, for example from a phone. */
export function ImportPanel({ title, profile, languages, onImported }: Props) {
  const file = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number>();
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const abort = useRef<AbortController>(undefined);

  async function run(chosen: File) {
    setError(undefined);
    setProgress(0);
    setName(chosen.name);
    abort.current = new AbortController();
    const name = chosen.name.replace(/\.[^.]+$/, "");
    const r = await importFile(chosen, { title: (title.trim() || name).slice(0, 200), profile, languages: parseLanguages(languages) }, setProgress, abort.current.signal);
    setProgress(undefined);
    if ("sessionId" in r) onImported(r.sessionId);
    else if ("code" in r) setError(errorCopy(r.code));
  }

  return (
    <section className="panel">
      <h2>Already have a recording?</h2>
      {progress === undefined ? (
        <>
          <p className="muted small">Use an audio or video file, for example from a phone, with the profile and language chosen here. The file itself isn't changed.</p>
          <button type="button" onClick={() => file.current?.click()}>
            Choose a file
          </button>
        </>
      ) : (
        <div className="stack working">
          <strong>{name}</strong>
          <div className="progress-row">
            <progress max={1} value={progress} aria-label="Import progress" />
            <span className="percent">{Math.floor(progress * 100)}%</span>
          </div>
          <p className="muted small">Copying the sound into Notetaker. The file itself is not changed.</p>
          <button type="button" onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        </div>
      )}
      <input
        ref={file}
        type="file"
        hidden
        aria-label="Recording to import"
        accept="audio/*,video/*,.m4a,.mp3,.wav,.ogg,.opus,.flac,.aac,.webm,.mp4,.mov,.mkv"
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          e.target.value = "";
          if (chosen) void run(chosen);
        }}
      />
      {error && <p role="alert" className="notice err">{error}</p>}
    </section>
  );
}
