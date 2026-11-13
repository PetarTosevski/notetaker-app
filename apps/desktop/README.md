# Notetaker desktop

Electron app: the main process runs the recording session and local
Whisper; the renderer records the microphone and shows the live transcript.

```bash
pnpm --filter @notetaker/desktop dev     # hot-reloading dev app
pnpm --filter @notetaker/desktop build   # bundle to out/
pnpm --filter @notetaker/desktop start   # run the built app
```

Run it as a Windows program for real microphone access (see `ARCHITECTURE.md`,
WSL note): a WSL checkout has no capture device.

## Installing Whisper

The app looks in its data folder for `whisper/`:

- Windows: `%APPDATA%\Notetaker\whisper\`
- Linux: `~/.config/Notetaker/whisper/`

It needs:

1. **`whisper-server.exe`** (Linux: `whisper-server`), with the DLLs or
   shared libraries it ships with, from a whisper.cpp release build
   (`whisper-bin-x64.zip` on Windows).
2. **One multilingual ggml model**, from
   `https://huggingface.co/ggerganov/whisper.cpp`. The app uses the first
   one it finds, in this order: `ggml-large-v3-turbo-q5_0.bin`,
   `ggml-large-v3-turbo.bin`, `ggml-small.bin`, `ggml-base.bin`,
   `ggml-tiny.bin`. `ggml-base.bin` is fast on any CPU; `small` or
   `large-v3-turbo-q5_0` are noticeably better for languages other than
   English.

For development, `NOTETAKER_WHISPER_BIN` and `NOTETAKER_WHISPER_MODEL`
point at a binary and model anywhere.

## Smoke test without a microphone

Chromium's fake capture device plays a test tone, which exercises the whole
path (worklet → IPC → engine → UI):

```bash
pnpm --filter @notetaker/desktop build
cd apps/desktop && ./node_modules/.bin/electron . --use-fake-device-for-media-stream
```
