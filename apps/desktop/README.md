# Notetaker desktop

Electron app: the main process runs the recording session and local
Whisper; the renderer records the microphone and shows the live transcript.

```bash
pnpm --filter @notetaker/desktop dev     # hot-reloading dev app
pnpm --filter @notetaker/desktop build   # bundle to out/
pnpm --filter @notetaker/desktop start   # run the built app
pnpm --filter @notetaker/desktop dist:win  # Windows installer (on Windows)
```

## Windows installer

`dist:win` bundles the app and builds `release/Notetaker-Setup-<version>.exe`
with electron-builder (`electron-builder.yml`). Run it on Windows, from a
Windows checkout: Windows Node can't build from a WSL path, and building
from Linux needs Wine. The installer is per user (no admin rights, installs
under `%LOCALAPPDATA%\Programs\Notetaker`, Start menu and desktop
shortcuts). Uninstalling keeps sessions, settings and the Whisper model in
`%APPDATA%\Notetaker`.

It is not code-signed yet, so the first run shows SmartScreen's "Windows
protected your PC": choose **More info → Run anyway**. Signing gets added
through electron-builder's `CSC_LINK`/`CSC_KEY_PASSWORD` (or Azure Trusted
Signing) environment variables, never committed.

Main, preload and renderer are fully bundled, so the installer carries no
`node_modules`; only sherpa-onnx's native files are copied, to `out/native`. The icon is drawn by `pnpm --filter @notetaker/desktop icon`
(`scripts/make-icon.ts` → `build/icon.png`).

Run it as a Windows program for real microphone access (see `ARCHITECTURE.md`,
WSL note): a WSL checkout has no capture device.

## Installing Whisper

On first run the app offers to download Whisper: pick a model (Base 148 MB,
Small 488 MB, Large turbo 574 MB) and it fetches the whisper.cpp Windows
build (b5454) and the model, each pinned by URL, size and SHA-256, with
progress. A stopped download resumes where it left off; a damaged one is
deleted. **Settings → Speech recognition** downloads other models and
switches between downloaded ones; the choice is kept in `preferences.json`
and applies from the next session.
On Linux and macOS only the model can be downloaded; build or install
`whisper-server` yourself.

To install by hand instead, the app looks in its data folder for `whisper/`:

- Windows: `%APPDATA%\Notetaker\whisper\`
- Linux: `~/.config/Notetaker/whisper/`

It needs:

1. **`whisper-server.exe`** (Linux: `whisper-server`), with the DLLs or
   shared libraries it ships with, from a whisper.cpp release build
   (`whisper-bin-x64.zip` on Windows).
2. **One multilingual ggml model**, from
   `https://huggingface.co/ggerganov/whisper.cpp`. The app uses the model
   selected in Settings; without one, the first it finds, in this order: `ggml-large-v3-turbo-q5_0.bin`,
   `ggml-large-v3-turbo.bin`, `ggml-small.bin`, `ggml-base.bin`,
   `ggml-tiny.bin`. `ggml-base.bin` is fast on any CPU; `small` or
   `large-v3-turbo-q5_0` are noticeably better for languages other than
   English.

For development, `NOTETAKER_WHISPER_BIN` and `NOTETAKER_WHISPER_MODEL`
point at a binary and model anywhere.

## Notes and summaries (Claude)

Open **Settings** and paste a Claude API key. It is encrypted with the OS
keychain (Electron `safeStorage`) in `secrets.json` in the app's data folder
and never reaches the window. Pick a notes profile (Meeting or TTRPG
session) before pressing Start: notes update every ~3 minutes while people
talk, and the summary appears when you stop. Click a note to jump to the
transcript line it came from.

Other apps (dualityheart in the browser, scripts) control the app through
the local API on `127.0.0.1:47913` (or the next free port of a short fixed
list when another program holds it; the sdk's `discover()` finds it): **Settings → Pair an app** shows a
one-time code to enter in that app; **Disconnect** revokes it. See
`packages/sdk` for the client.

**Sending sessions to dualityheart:** in dualityheart, open the campaign's
The Scribe notes tab and create a notetaker connection; copy the code
(`dh1.…`) into **Settings → Send sessions to** and press Connect. The app
checks it with dualityheart (which names the campaign) and stores it
encrypted, like the Claude key, so it needs a keychain (not WSL). From then
on the Start screen offers **Send to dualityheart**; the transcript, notes
and summary of such a session are delivered through the outbox
(**Settings → Delivery status**). Disconnect there, or revoke the code in
dualityheart.

Sessions are saved as they happen in `sessions/` in the app's data folder
(transcript, notes, summary); **History** reopens them.

## Recordings

Every session is recorded as Opus/WebM next to its transcript, about 20 MB
an hour per channel:

- `recording.json` lists the files ("parts"). A new part starts after a
  pause, when a lost microphone comes back, or after the laptop slept.
- `mic-001.webm`, `system-002.webm`, ... are the parts, numbered in the
  order they started.

Audio is written to disk every 5 seconds, so a crash loses at most that; the
cut-off file is completed at the next start. If only the window crashes, it
loads again and carries on in a new part. If the whole app quit or crashed,
open the session from History and press **Continue recording**: it goes on
as the same session in a new part, with the time in between as a gap, like a
pause. That is offered until the recording is turned into text, and for 3
hours after its last audio; later, start a new session. While a session records, the
app keeps Windows from going to sleep by itself (closing the lid still
suspends it, unless Windows is set to do nothing). **Show audio files** on a
finished session opens its folder. Nothing deletes recordings yet: remove a
session's folder by hand.

**Live transcript** on the Start screen also runs the older live
transcription; it is off by default, and recording doesn't need Whisper.

## Importing a recording

**Import a recording** on the Start screen makes a session of an audio or
video file (m4a, mp3, wav, ogg, flac, mp4, ...), for example from a phone,
with the title, profile and language of the form. The sound is converted to
the same Opus files as a recording made here (mediabunny, with Chromium's
decoders), as a stream, so long files are fine.

On a finished session, a line's time plays the recording from there.

## Forgotten recordings

When nobody has talked for 15 minutes the app asks "Still recording?", and
after 45 quiet minutes it stops by itself. It also stops when the laptop
wakes after 20 minutes or more of sleep. Quiet is judged against how loud
that session usually is, and never before people have talked for some
minutes. A pause doesn't count.

## Leaving out dead time

When a recording is opened, the app listens to a few seconds of every half
minute and offers how much to transcribe: up to each break of 20 minutes or
more, up to where people stopped talking, the whole recording, or another
time. It recommends the cut where nobody talked for 3 hours or more, else
where people stopped for good; a shorter break is only offered. The audio
itself is never changed.

## Transcribing a recording

Open a finished session and press **Transcribe recording**. The job runs
whisper.cpp and can take longer than the session itself.
**Stop**, quitting or a crash keeps the finished clips
(`transcription.jsonl` next to the audio), and **Continue transcribing** goes
on from there; another language starts over. While a session is being
recorded the job waits.

**Names and unusual words** is a short list (240 characters) that Whisper sees
before each clip, so it spells people, places and terms your way. It is one
list for all sessions. Changing it affects only clips not yet transcribed.

**Transcribe again** on a finished session makes a new transcript of the same
stretch, for example after adding names. The old one stays in use until the
new one is complete, and stays on disk after that (`segments.jsonl`,
`session-1.json`). Speakers and their names are kept; the summary cites
lines, so it has to be written again. A session that was already sent to
another app has to be sent again; that replaces its lines there.

The best installed model for the first language is used. For Macedonian that
is the BuzzASR fine-tune, which can't be downloaded in the app yet: put
`ggml-buzzasr-mk-large-v3-q8_0.bin` (made with
`packages/stt-whisper/bench/convert-hf-to-ggml.py` and quantized) into the
`whisper/` folder described above.

On a computer with an Intel graphics chip the Macedonian model can run there,
which is faster and leaves the processor free. By hand for now, in
`whisper/openvino/`: `node_modules/` with `openvino-genai-node` 2026.5.1 and
its native files, and `buzzasr-mk-int8/`, the model exported with
`optimum-cli export openvino --weight-format int8`. The app then uses it by
itself, and goes on with whisper.cpp when the GPU fails. The first start
compiles the model, which takes about a minute.

## Transcribing with Soniox instead (optional)

A recording can be transcribed by [Soniox](https://soniox.com), a paid cloud
service, instead of this laptop. It takes minutes instead of hours and writes
two languages in one sentence each in its own spelling.

1. Make an API key at console.soniox.com and paste it in **Settings →
   Soniox**. It is stored encrypted, like the Claude key.
2. In the Transcribe form (or **Transcribe again…**) choose **Soniox** under
   *Transcribe with*. The choice is remembered for the next recording.

What to know:

- **The recording is uploaded to Soniox**, each stored audio file whole.
  Nothing is uploaded unless you choose it for a recording.
- **Soniox also tells the speakers apart.** Its speakers replace the ones
  found on this laptop before, and names given to those. Naming works the
  same afterwards; remembering a voice for later sessions needs the
  speakers to be found on this laptop.
- **A job is remembered.** Once a file is uploaded the work goes on at
  Soniox. If the app is closed, the laptop sleeps or the network drops,
  **Continue transcribing** asks the same job for its result: nothing is
  uploaded or paid for twice.
- If Soniox gives up on a file, it is sent once more. If that fails too,
  the recording goes in five-minute pieces instead (the form says so), and
  speakers then have to be found on this laptop.
- The upload and its result are deleted at Soniox once the text is stored
  here. A job you stop and never continue stays there until Soniox's own
  clean-up after 30 days.
- A file longer than 295 minutes, or a recording in several files, can't
  have one set of speakers: a long file goes in pieces, and several files
  get speakers numbered per file.
- Only the chosen stretch (the trim) ends up in the transcript, but the
  whole file is uploaded and paid for.
- It costs about $0.10 per hour of audio (Soniox's price, 2026-12), paid to
  Soniox on your key.
- The names list is sent along as a hint.
- A transcript is made one way from start to end: continuing goes on with
  the way it was started; choosing the other way starts over.
- Not yet run against the real service (2026-12-29): tested with a stand-in
  built from Soniox's documentation.

### Live transcript with Soniox

The Record screen asks what happens while recording: **Record only** (the
default), **Live transcript on this laptop**, or **Live transcript with
Soniox**. With Soniox the audio is sent to Soniox as it is recorded and the
text appears as people speak.

- The recording is saved on this laptop as always. If the network, the key
  or the account fails in the middle, the live text stops (and comes back
  when it can) and **the recording goes on**; a banner says what happened.
- It costs about $0.12 per hour (Soniox's price, 2026-12), per channel:
  recording call audio as well doubles it.
- After a pause in the audio the connection is ended, so silence isn't
  billed; it opens again with the next sound.
- Speakers are not told apart live. Afterwards, **Transcribe again… →
  Soniox** makes a better transcript of the whole recording, with speakers.
- Not yet run against the real service (2026-12-30).

## Telling speakers apart

On a transcribed recording, enter how many people talked under **Speakers**
and press **Find speakers**. The first time it downloads two voice models
(46 MB) into `speakers/` in the app's data folder. It runs locally with
sherpa-onnx in a process of its own, can be stopped and continued, and marks
lines *Speaker 1*, *Speaker 2*, ... in the order people first speak. With
another number it only regroups the voices, which takes a moment.
`voices.jsonl` in the session's folder holds the voice fingerprints; they
identify people, stay on the laptop and go away with the session's folder.

## Repairing mis-heard words

A room microphone and several people talking give a transcript with wrong
word endings, similar-sounding words in the wrong place, names spelled a new
way each time, and English words written by ear in Cyrillic. On the
**Transcript** tab, **Repair mis-heard words** has Claude read the transcript,
80 lines at a time with the 12 lines before them as context, and correct what
the context makes clear. It also adds punctuation and capital letters, and
spells the names from the names list.

- The transcript itself is never changed. The corrected text is kept next to
  it, line by line, and **Show the text as it was heard** switches back.
- Lines that got other words are marked with a bar; hover over one to see
  what was heard. Lines that only got punctuation are not marked.
- Claude can only correct lines: it can't add, remove, merge or reorder
  them, and a "correction" much longer or shorter than the line is refused.
- It can still get a word wrong, or "correct" something that was right.
- **Stop** keeps what is done; **Continue repairing** goes on from there.
- Once repaired, the summary, the Markdown export and what is sent to other
  apps use the corrected text. The JSON export holds both.
- It needs the Claude API key and costs credit: the transcript text is sent
  to Claude (never the audio), about as much text back as goes in.

Transcribing again starts over with new lines, so the repair is dropped
with the old transcript.

## Names and summaries

Under **Speakers**, type a name for each speaker; every line, the summary and
the export then use it. **Suggest names** asks Claude who is who: each
suggestion shows the line it rests on, and nothing is applied until you
accept it. Grouping the voices again keeps the names with the people.

**Remember these voices** keeps the voices of the speakers named in a
session (`voices.json` in the app's data folder). In later sessions a speaker
who sounds like one of them gets the name suggested. Nothing is remembered
or named by itself, nothing leaves the laptop, and **Settings → Remembered
voices → Forget** deletes a voice.

**Write the summary** has Claude (Sonnet, or Opus on request) summarize the
transcript on three levels: a keynote of a line or two, the full story, and
chapters with details. Citations jump to the line and play it. Only text is
sent, only when you press the button, and it uses your Claude API credits.
Finished steps are kept in `summary.jsonl`, so trying again after a failure
doesn't pay for them twice.

## A session's page

Three tabs: **Summary** (keynote, who talked and how much, the story, and
chapters that open to details and can be played from their start), **Key
points** (the lists of the notes profile) and **Transcript**. A speaker's
chip shows only their lines, with how long they talked and in which
chapters. **Steps** at the side shows what was done to the session
(transcript, speakers, names, summary) and how far a running step is.

## Sending a finished session

**Send to dualityheart** on a session's page sends its transcript, with the
speakers' names, and its summary to the connected campaign's The Scribe tab;
never the audio. It happens only when you press it. Sending again, after
naming speakers or transcribing again, replaces the lines and the summary
there.

## Tuning transcription (development)

Three switches, read only by unpackaged builds:

- `NOTETAKER_SAVE_AUDIO=1` keeps each session's audio, exactly as Whisper
  received it, as `audio-mic.wav` (and `audio-system.wav`) next to its
  transcript. Recordings of people: off unless you set it, delete them
  when done.
- `NOTETAKER_MIC_PROCESSING=0` records the mic without the browser's echo
  cancellation, noise suppression and auto gain.
- `NOTETAKER_STT_MODE=streaming` uses the experimental streaming Whisper
  engine (re-transcribes a growing buffer, no fixed clips) instead of
  clips. It needs more CPU than clip mode.

```powershell
$env:NOTETAKER_SAVE_AUDIO = "1"; pnpm --filter @notetaker/desktop dev
```

Without a keychain (WSL, CI), unpackaged builds fall back to the
`ANTHROPIC_API_KEY` and `SONIOX_API_KEY` environment variables, and then to
the same names in `~/.config/notetaker-dev.env` (one `NAME=value` per line;
keep it readable by you only: `chmod 600`). The file is outside the repo and
outside the app's data folder, so it survives rebuilds and throwaway data
folders. Packaged builds never read either. `ANTHROPIC_BASE_URL` points the
SDK at a stand-in server for testing.

## Shortcuts

In the window: **Ctrl+Shift+R** start listening, **Ctrl+Shift+P** pause or
resume, **Ctrl+Shift+S** stop, **End** jump to the live transcript.
**Settings → Shortcuts in the background** makes the first three work while
another app is in front; it is off by default because those keys then stop
working everywhere else. The app has no menu with reload keys, so Ctrl+R
can't drop the microphone mid-session (development builds reload on F5).

## Call audio (Windows)

Tick **Call audio** before Start to also transcribe what the computer plays
(the other side of a Teams/Zoom/Meet call) as a separate channel, marked
*Call* in the transcript (the microphone is *Room*). Use headphones, or remote voices are picked up by
the microphone too.

## Smoke test without a microphone

Chromium's fake capture device plays a test tone, which exercises the whole
path (worklet → IPC → engine → UI):

```bash
pnpm --filter @notetaker/desktop build
cd apps/desktop && ./node_modules/.bin/electron . --use-fake-device-for-media-stream
```
