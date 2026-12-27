import { useMemo, useState } from "react";
import { NO_STT_ENGINE, speakerNames, speakerOf } from "@notetaker/core";
import type { SettingsView } from "@notetaker/protocol";
import { channelLabel, segmentStarts } from "./live-view.js";
import { Sections } from "./NotesPanel.js";
import { lineAt } from "./playback.js";
import { usePlayer } from "./usePlayer.js";
import { SpeakerNames } from "./SpeakerNames.js";
import { SpeakersPanel } from "./SpeakersPanel.js";
import { Chapters } from "./Chapters.js";
import { SharePanel } from "./SharePanel.js";
import { SummaryPanel } from "./SummaryPanel.js";
import { TranscriptionPanel } from "./TranscriptionPanel.js";
import { errorCopy } from "./errors.js";
import { durationMs, formatDuration, statusLabel } from "./sessions.js";
import { formatOffset, type TranscriptState } from "./transcript-state.js";

interface Props {
  state: TranscriptState;
  settings: SettingsView | undefined;
  canRetry: boolean;
  onRetrySummary: () => void;
  /** The recording was turned into a transcript, or its speakers were found. */
  onTranscribed: () => void;
}

const time = (ms: number | undefined) => (ms === undefined ? "–" : new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));

/** A finished session: summary, notes, transcript, export. */
export function SummaryPage({ state, settings, canRetry, onRetrySummary, onTranscribed }: Props) {
  const { session, summary, notes, segments } = state;
  const starts = useMemo(() => segmentStarts(segments), [segments]);
  const speakers = state.speakers;
  const names = useMemo(() => (speakers ? speakerNames(speakers) : new Map<number, string>()), [speakers]);
  const voices = useMemo(() => segments.map((s) => speakers && speakerOf(s, speakers.turns)), [segments, speakers]);
  const [recordingMessage, setRecordingMessage] = useState<string>();
  const [exportMessage, setExportMessage] = useState<string>();
  const player = usePlayer(session);
  const playing = player.now && lineAt(segments, player.now.channel, player.now.ms);
  if (!session) return null;

  /** A citation: show the line, and play it when there is audio. */
  const showSource = (segmentId: string) => {
    const line = segments.find((l) => l.id === segmentId);
    if (line && player.available) player.playFrom(line.channel, line.startMs);
  };
  const status = statusLabel(session);
  const ms = durationMs(session);
  const story = session.profile === "ttrpg-session";
  const profileTitle = settings?.profiles.find((p) => p.id === session.profile)?.title ?? session.profile;
  const sharedWith = settings?.integrations.filter((a) => session.shareWith?.includes(a.id)).map((a) => a.title) ?? session.shareWith ?? [];

  async function exportAs(format: "markdown" | "json") {
    setExportMessage(undefined);
    const r = await window.notetaker.exportSession({ sessionId: session!.id, format });
    if (!r.ok) setExportMessage(errorCopy(r.code));
    else if (r.saved) setExportMessage(format === "markdown" ? "Markdown file saved." : "JSON file saved.");
  }

  async function showRecording() {
    setRecordingMessage(undefined);
    const r = await window.notetaker.recording({ type: "recording.reveal", sessionId: session!.id });
    if (!r.ok) setRecordingMessage(errorCopy(r.code));
  }

  return (
    <div className={`page ${story ? "story" : ""}`}>
      <div className="page-grid">
        <div className="doc">
          <header className="doc-head">
            <h1 className={story ? "story-title" : undefined}>{session.title || "Untitled session"}</h1>
            <div className="meta">
              <span className={`badge ${status.tone}`}>{status.label}</span>
              <span>{new Date(session.startedAt ?? session.createdAt).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</span>
              {ms !== undefined && <span>{formatDuration(ms)}</span>}
              <span>{profileTitle}</span>
              {session.languages.length > 0 && <span>Language: {session.languages.join(", ")}</span>}
              <span>{session.channels.map((c) => channelLabel(c).label).join(" + ")}</span>
            </div>
          </header>

          <section className="panel" aria-labelledby="summary-h">
            <h2 id="summary-h">Summary</h2>
            {summary && (
              <>
                {summary.keynote !== undefined && <p className="keynote">{summary.keynote}</p>}
                {summary.overview
                  .split(/\n{2,}/)
                  .filter((p) => p.trim() !== "")
                  .map((p, i) => (
                    <p key={i} className="overview">
                      {p}
                    </p>
                  ))}
              </>
            )}
            {canRetry ? (
              <div className="failed">
                <p>The summary couldn't be written. The transcript and notes are safe.</p>
                <button className="primary" onClick={onRetrySummary}>
                  Retry summary
                </button>
              </div>
            ) : state.status === "finalizing" ? (
              <p className="muted">Writing the summary…</p>
            ) : session.sttEngine === NO_STT_ENGINE ? (
              <p className="muted">Recorded only: no transcript or summary yet.</p>
            ) : segments.length > 0 ? (
              <SummaryPanel key={session.id} sessionId={session.id} written={summary} keySet={settings?.claudeKeySet ?? false} onDone={onTranscribed} />
            ) : (
              !summary && <p className="muted">This session has no summary.</p>
            )}
          </section>

          {summary?.chapters && summary.chapters.length > 0 && <Chapters chapters={summary.chapters} starts={starts} onShowSource={showSource} />}

          {summary && summary.sections.some((s) => s.items.length > 0) && (
            <section className="panel" aria-labelledby="lists-h">
              <h2 id="lists-h">Key points</h2>
              <Sections sections={summary.sections} starts={starts} onShowSource={showSource} />
            </section>
          )}

          {!summary && notes && (
            <section className="panel" aria-labelledby="notes-h">
              <h2 id="notes-h">Notes</h2>
              <Sections sections={notes.sections} starts={starts} onShowSource={showSource} />
            </section>
          )}

          <section className="panel" aria-labelledby="transcript-h">
            <div className="panel-head">
              <h2 id="transcript-h">Transcript</h2>
              <span className="muted small">
                {segments.length} {segments.length === 1 ? "line" : "lines"}
              </span>
            </div>
            {segments.length > 0 && player.available && (
              <TranscriptionPanel key={session.id} again sessionId={session.id} startedAt={session.startedAt ?? session.createdAt} onPlay={(at) => player.playFrom("mic", at)} onDone={onTranscribed} />
            )}
            {segments.length === 0 && session.sttEngine === NO_STT_ENGINE ? (
              <TranscriptionPanel key={session.id} sessionId={session.id} startedAt={session.startedAt ?? session.createdAt} onPlay={(at) => player.playFrom("mic", at)} onDone={onTranscribed} />
            ) : segments.length === 0 ? (
              <p className="muted">Nothing was transcribed.</p>
            ) : (
              <div className="transcript-doc">
                {segments.map((s, i) => {
                  const speaker = voices[i];
                  const who = speaker === undefined ? channelLabel(s.channel) : { label: names.get(speaker) ?? `Speaker ${speaker}`, className: `voice-${((speaker - 1) % 6) + 1}` };
                  // The name is shown when the speaker changes.
                  const same = speaker !== undefined && i > 0 && voices[i - 1] === speaker;
                  return (
                    <p key={s.id} id={`line-${s.id}`} className={`line ${playing === s ? "playing" : ""}`}>
                      {player.available ? (
                        <button className="time" aria-label={`Play from ${formatOffset(s.startMs)}`} onClick={() => player.playFrom(s.channel, s.startMs)}>
                          {formatOffset(s.startMs)}
                        </button>
                      ) : (
                        <time>{formatOffset(s.startMs)}</time>
                      )}
                      <span className={`who ${who.className}`}>{same ? "" : who.label}</span>
                      <span className="text">{s.text}</span>
                    </p>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <aside className="side">
          <section className="panel">
            <h2>Recording</h2>
            <div className="buttons">
              {player.available && <button onClick={() => player.playFrom("mic", 0)}>Play from the start</button>}
              <button onClick={() => void showRecording()}>Show audio files</button>
            </div>
            {recordingMessage && (
              <p role="status" className="muted small">
                {recordingMessage}
              </p>
            )}
          </section>
          {segments.length > 0 && (
            <SpeakersPanel key={session.id} sessionId={session.id} speakers={speakers} onDone={onTranscribed}>
              {speakers && (
                <SpeakerNames sessionId={session.id} speakers={speakers} segments={segments} keySet={settings?.claudeKeySet ?? false} onPlay={(s) => player.playFrom(s.channel, s.startMs)} onChanged={onTranscribed} />
              )}
            </SpeakersPanel>
          )}
          <section className="panel">
            <h2>Export</h2>
            <div className="export-actions">
              <button onClick={() => void exportAs("markdown")}>Markdown (.md)</button>
              <button onClick={() => void exportAs("json")}>JSON (.json)</button>
            </div>
            {exportMessage && (
              <p role="status" className="muted small">
                {exportMessage}
              </p>
            )}
          </section>
          <SharePanel
            key={session.id}
            sessionId={session.id}
            // Shared live: the other app already has it.
            sentLive={notes !== undefined ? sharedWith : []}
            targets={settings?.integrations.filter((i) => !i.connectable || i.connectedTo !== null) ?? []}
            hasTranscript={segments.length > 0}
            hasSummary={summary !== undefined}
            unnamed={speakers !== undefined && names.size === 0}
          />
          <section className="panel">
            <h2>Session</h2>
            <dl className="facts-list">
              <dt>Started</dt>
              <dd>{time(session.startedAt)}</dd>
              <dt>Ended</dt>
              <dd>{time(session.endedAt)}</dd>
              <dt>Notes updates</dt>
              <dd>{notes?.version ?? 0}</dd>
              <dt>Speech engine</dt>
              <dd>{session.sttEngine}</dd>
              <dt>Speech model</dt>
              <dd>{session.sttModel ?? "not recorded"}</dd>
              <dt>Audio</dt>
              <dd>{session.channels.map((c) => channelLabel(c).label).join(" + ")}</dd>
            </dl>
          </section>
        </aside>
      </div>
      {player.bar}
    </div>
  );
}
