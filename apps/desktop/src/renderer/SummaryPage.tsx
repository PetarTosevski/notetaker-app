import { useEffect, useMemo, useState } from "react";
import { NO_STT_ENGINE, speakerNames, speakerOf } from "@notetaker/core";
import type { SettingsView, SpeakersStatus, SummaryStatus, TranscriptionStatus } from "@notetaker/protocol";
import { channelLabel, segmentStarts } from "./live-view.js";
import { Sections } from "./NotesPanel.js";
import { lineAt } from "./playback.js";
import { usePlayer } from "./usePlayer.js";
import { SpeakerNames } from "./SpeakerNames.js";
import { SpeakersPanel } from "./SpeakersPanel.js";
import { Chapters } from "./Chapters.js";
import { SharePanel } from "./SharePanel.js";
import { SummaryPanel } from "./SummaryPanel.js";
import { RepairPanel } from "./RepairPanel.js";
import { chaptersOf, chapterTalkers, sessionSteps, speakerLabel, talkers, voiceClass, wordsChanged, type StepKey } from "./session-view.js";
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

type Tab = "summary" | "points" | "transcript";

/** What the session's steps are doing now, for the Steps panel. The panels
 *  that start them keep their own copy. */
function useStepStatuses(sessionId: string | undefined) {
  const [transcription, setTranscription] = useState<TranscriptionStatus>();
  const [speakers, setSpeakers] = useState<SpeakersStatus>();
  const [summary, setSummary] = useState<SummaryStatus>();
  useEffect(() => {
    setTranscription(undefined);
    setSpeakers(undefined);
    setSummary(undefined);
    if (sessionId === undefined) return;
    const offs = [
      window.notetaker.onTranscription((s) => s.sessionId === sessionId && setTranscription(s)),
      window.notetaker.onSpeakers((s) => s.sessionId === sessionId && setSpeakers(s)),
      window.notetaker.onSummary((s) => s.sessionId === sessionId && setSummary(s)),
    ];
    let current = true;
    void window.notetaker.transcription({ type: "transcription.status", sessionId }).then((r) => current && r.ok && setTranscription(r.status));
    void window.notetaker.speakers({ type: "speakers.status", sessionId }).then((r) => current && r.ok && setSpeakers(r.status));
    void window.notetaker.summary({ type: "summary.status", sessionId }).then((r) => current && r.ok && setSummary(r.status));
    return () => {
      current = false;
      for (const off of offs) off();
    };
  }, [sessionId]);
  return { transcription, speakers, summary };
}

const STEP_MARK = { done: "✓", running: "…", todo: "○", waiting: "·" } as const;
const STEP_LABEL = { done: "done", running: "running", todo: "not done yet", waiting: "waiting" } as const;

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
  const statuses = useStepStatuses(session?.id);
  const people = useMemo(() => talkers(segments, voices, names), [segments, voices, names]);
  const [chosenTab, setTab] = useState<Tab>();
  /** The speaker whose lines are shown alone. */
  const [only, setOnly] = useState<number>();
  /** Show the lines as they were heard, not as they were corrected. */
  const [asHeard, setAsHeard] = useState(false);
  const corrected = useMemo(() => new Map(state.repair?.lines.map((l) => [l.id, l.text])), [state.repair]);
  const rewordedCount = useMemo(() => segments.filter((s) => corrected.has(s.id) && wordsChanged(s.text, corrected.get(s.id)!)).length, [segments, corrected]);
  useEffect(() => {
    setTab(undefined);
    setOnly(undefined);
    setAsHeard(false);
  }, [session?.id]);
  const playing = player.now && lineAt(segments, player.now.channel, player.now.ms);
  if (!session) return null;

  const points = summary?.sections.some((s) => s.items.length > 0) ? summary.sections : !summary && notes ? notes.sections : undefined;
  const tab: Tab = chosenTab === "points" && !points ? "summary" : (chosenTab ?? (summary || segments.length === 0 ? "summary" : "transcript"));
  const person = only === undefined ? undefined : people.find((p) => p.speaker === only);
  const showSpeaker = (speaker: number) => {
    setOnly(speaker);
    setTab("transcript");
  };

  /** A citation: show the line, and play it when there is audio. */
  const showSource = (segmentId: string) => {
    setTab("transcript");
    setOnly(undefined);
    const line = segments.find((l) => l.id === segmentId);
    if (line && player.available) player.playFrom(line.channel, line.startMs);
  };
  const status = statusLabel(session);
  const ms = durationMs(session);
  const story = session.profile === "ttrpg-session";
  const profileTitle = settings?.profiles.find((p) => p.id === session.profile)?.title ?? session.profile;
  const steps = sessionSteps({
    lines: segments.length,
    people: speakers ? new Set(speakers.turns.map((t) => t.speaker)).size : undefined,
    named: names.size,
    hasSummary: summary !== undefined,
    keySet: settings?.claudeKeySet ?? false,
    ...statuses,
  });
  const openStep = (key: StepKey) => {
    if (key === "transcript" || key === "summary") setTab(key);
    else document.getElementById("speakers-panel")?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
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

          <div className="doc-tabs" role="tablist" aria-label="Parts of the session">
            <button role="tab" id="tab-summary" aria-selected={tab === "summary"} aria-controls="pane-summary" onClick={() => setTab("summary")}>
              Summary
            </button>
            {points && (
              <button role="tab" id="tab-points" aria-selected={tab === "points"} aria-controls="pane-points" onClick={() => setTab("points")}>
                {summary ? "Key points" : "Notes"}
              </button>
            )}
            <button role="tab" id="tab-transcript" aria-selected={tab === "transcript"} aria-controls="pane-transcript" onClick={() => setTab("transcript")}>
              Transcript <span className="count">{segments.length}</span>
            </button>
          </div>

          <div role="tabpanel" id="pane-summary" aria-labelledby="tab-summary" hidden={tab !== "summary"} className="tab-pane">
          <section className="panel" aria-labelledby="summary-h">
            <h2 id="summary-h">Summary</h2>
            {summary && (
              <>
                {summary.keynote !== undefined && <p className="keynote">{summary.keynote}</p>}
                {people.length > 0 && (
                  <ul className="chips" aria-label="Who talked">
                    {people.map((p) => (
                      <li key={p.speaker}>
                        <button className={`chip ${p.className}`} onClick={() => showSpeaker(p.speaker)} title={`Show what ${p.label} said`}>
                          {p.label} <span className="count">{Math.round(p.share * 100)}%</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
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

          {summary?.chapters && summary.chapters.length > 0 && (
            <Chapters
              chapters={summary.chapters}
              starts={starts}
              onShowSource={showSource}
              talkers={(c) => chapterTalkers(c, segments, voices, names)}
              {...(player.available && { onPlay: (ms: number) => player.playFrom(segments[0]?.channel ?? "mic", ms) })}
            />
          )}
          </div>

          {points && (
            <div role="tabpanel" id="pane-points" aria-labelledby="tab-points" hidden={tab !== "points"} className="tab-pane">
              <section className="panel" aria-labelledby="lists-h">
                <h2 id="lists-h">{summary ? "Key points" : "Notes"}</h2>
                <Sections sections={points} starts={starts} onShowSource={showSource} />
              </section>
            </div>
          )}

          <div role="tabpanel" id="pane-transcript" aria-labelledby="tab-transcript" hidden={tab !== "transcript"} className="tab-pane">
          <section className="panel" aria-labelledby="transcript-h">
            <div className="panel-head">
              <h2 id="transcript-h">{person ? person.label : "Transcript"}</h2>
              <span className="muted small">
                {person ? `${person.lines} of ${segments.length} lines` : `${segments.length} ${segments.length === 1 ? "line" : "lines"}`}
              </span>
            </div>
            {segments.length > 0 && player.available && (
              <TranscriptionPanel key={session.id} again sessionId={session.id} startedAt={session.startedAt ?? session.createdAt} onPlay={(at) => player.playFrom("mic", at)} onDone={onTranscribed} />
            )}
            {segments.length > 0 && <RepairPanel key={`repair-${session.id}`} sessionId={session.id} keySet={settings?.claudeKeySet ?? false} onDone={onTranscribed} />}
            {state.repair && (
              <p className="repair-note">
                <label>
                  <input type="checkbox" checked={asHeard} onChange={(e) => setAsHeard(e.target.checked)} /> Show the text as it was heard
                </label>
                <span className="muted small">
                  Corrected by Claude: {rewordedCount} of {segments.length} lines have other words (marked), {corrected.size - rewordedCount} only got punctuation.
                </span>
              </p>
            )}
            {person && (
              <div className="speaker-page">
                <p>
                  Talked for {formatDuration(person.ms)}, {Math.round(person.share * 100)}% of the session's talk.
                </p>
                {summary?.chapters && (
                  <ul className="chips" aria-label={`Chapters ${person.label} talks in`}>
                    {chaptersOf(person.speaker, summary.chapters, segments, voices)
                      .slice(0, 6)
                      .map(({ chapter, ms: talk }) => (
                        <li key={chapter.firstSeq}>
                          <span className="chip">
                            {chapter.title} <span className="count">{formatDuration(talk)}</span>
                          </span>
                        </li>
                      ))}
                  </ul>
                )}
                <div className="buttons">
                  <button onClick={() => setOnly(undefined)}>Show everyone</button>
                </div>
              </div>
            )}
            {!person && people.length > 1 && (
              <ul className="chips" aria-label="Show one speaker">
                {people.map((p) => (
                  <li key={p.speaker}>
                    <button className={`chip ${p.className}`} onClick={() => showSpeaker(p.speaker)}>
                      {p.label}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {segments.length === 0 && session.sttEngine === NO_STT_ENGINE ? (
              <TranscriptionPanel key={session.id} sessionId={session.id} startedAt={session.startedAt ?? session.createdAt} onPlay={(at) => player.playFrom("mic", at)} onDone={onTranscribed} />
            ) : segments.length === 0 ? (
              <p className="muted">Nothing was transcribed.</p>
            ) : (
              <div className="transcript-doc">
                {segments.map((s, i) => {
                  const speaker = voices[i];
                  if (only !== undefined && speaker !== only) return null;
                  const who = speaker === undefined ? channelLabel(s.channel) : { label: speakerLabel(speaker, names), className: voiceClass(speaker) };
                  // The name is shown when the speaker changes.
                  const same = speaker !== undefined && i > 0 && voices[i - 1] === speaker;
                  const fixed = corrected.get(s.id);
                  const reworded = fixed !== undefined && wordsChanged(s.text, fixed);
                  return (
                    <p key={s.id} id={`line-${s.id}`} className={`line ${playing === s ? "playing" : ""} ${reworded ? "reworded" : ""}`}>
                      {player.available ? (
                        <button className="time" aria-label={`Play from ${formatOffset(s.startMs)}`} onClick={() => player.playFrom(s.channel, s.startMs)}>
                          {formatOffset(s.startMs)}
                        </button>
                      ) : (
                        <time>{formatOffset(s.startMs)}</time>
                      )}
                      <span className={`who ${who.className}`}>{same ? "" : who.label}</span>
                      <span className="text" title={reworded ? (asHeard ? `Corrected: ${fixed}` : `Heard: ${s.text}`) : undefined}>
                        {asHeard ? s.text : (fixed ?? s.text)}
                      </span>
                    </p>
                  );
                })}
              </div>
            )}
          </section>
          </div>
        </div>

        <aside className="side">
          <section className="panel" aria-labelledby="steps-h">
            <h2 id="steps-h">Steps</h2>
            <ol className="steps" aria-labelledby="steps-h">
              {steps.map((step) => (
                <li key={step.key} className={`step ${step.state}`}>
                  <span className="mark" aria-hidden="true">
                    {STEP_MARK[step.state]}
                  </span>
                  <button className="link" onClick={() => openStep(step.key)} aria-label={`${step.title}: ${STEP_LABEL[step.state]}`}>
                    {step.title}
                  </button>
                  <span className="muted small">{step.note}</span>
                  {step.state === "running" && <progress max={1} value={step.progress ?? 0} aria-label={`${step.title} progress`} />}
                </li>
              ))}
            </ol>
          </section>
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
