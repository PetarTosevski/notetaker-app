"""Word and character error rate of a running whisper-server on FLEURS clips.

    python3 fleurs-wer.py <dir with *.wav and dev.tsv> [--server URL]
        [--language mk] [--curl curl.exe] [--limit N] [--show]

FLEURS (google/fleurs, data/<lang>/) ships <split>.tsv (id, file,
raw transcription, normalized transcription, ...) and the WAV clips.
Both texts are compared lowercased with punctuation removed.

--curl names the curl binary that sends the requests; from WSL in NAT mode
use /mnt/c/Windows/System32/curl.exe so a Windows whisper-server on
127.0.0.1 is reachable, and paths are passed in Windows form.
"""

import argparse
import json
import re
import subprocess
import sys
import time
import unicodedata
from pathlib import Path


def normalize(text):
    text = unicodedata.normalize("NFC", text).lower()
    text = re.sub(r"[^\w\s]", " ", text)
    return text.split()


def edit_distance(ref, hyp):
    prev = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        cur = [i] + [0] * len(hyp)
        for j, h in enumerate(hyp, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r != h))
        prev = cur
    return prev[-1]


def to_arg_path(path, curl):
    if curl.endswith(".exe") and str(path).startswith("/"):
        return subprocess.run(["wslpath", "-w", str(path)], capture_output=True, text=True, check=True).stdout.strip()
    return str(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("--server", default="http://127.0.0.1:8399")
    ap.add_argument("--language", default="mk")
    ap.add_argument("--curl", default="curl")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--show", action="store_true")
    args = ap.parse_args()

    root = Path(args.dir)
    refs = {}
    for tsv in root.glob("*.tsv"):
        for line in tsv.read_text(encoding="utf8").splitlines():
            cols = line.split("\t")
            if len(cols) > 3:
                refs[cols[1]] = cols[3]
    clips = sorted(p for p in root.glob("*.wav") if p.name in refs)
    if args.limit:
        clips = clips[: args.limit]
    if not clips:
        sys.exit("no clips with transcripts found")

    words = word_errs = chars = char_errs = 0
    started = time.monotonic()
    for clip in clips:
        out = subprocess.run(
            [args.curl, "-s", "-m", "600", f"{args.server}/inference",
             "-F", f"file=@{to_arg_path(clip, args.curl)}",
             "-F", f"language={args.language}", "-F", "response_format=json", "-F", "temperature=0"],
            capture_output=True, check=True,
        ).stdout
        hyp_text = json.loads(out.decode("utf8"))["text"]
        ref, hyp = normalize(refs[clip.name]), normalize(hyp_text)
        we, ce = edit_distance(ref, hyp), edit_distance(" ".join(ref), " ".join(hyp))
        words += len(ref); word_errs += we
        chars += len(" ".join(ref)); char_errs += ce
        if args.show:
            print(f"{clip.name}  WER {we / max(len(ref), 1):.0%}\n  ref: {' '.join(ref)}\n  hyp: {' '.join(hyp)}")
    print(f"{len(clips)} clips  WER {word_errs / words:.1%}  CER {char_errs / chars:.1%}  ({time.monotonic() - started:.0f} s)")


if __name__ == "__main__":
    main()
