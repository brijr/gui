#!/usr/bin/env python3
"""gui-transcribe for Windows: transcribes narrated recordings on this PC with Cohere
Transcribe 2 (CohereLabs/cohere-transcribe-2.0), locally on the GPU or CPU.

Gui runs it from src/main/transcribe.ts. A file prints one JSON object to stdout:
  {"locale": "en-US", "segments": [{"start": ms, "end": ms, "text": "…",
    "words": [{"start": ms, "end": ms, "text": "…"}]}]}
Times are ms from the clip's start, as the frames' and timeline's clock. Words carry the
word-level timestamps (10 ms resolution) Gui pairs with where the pointer was.

  gui_transcribe.py <audio.wav> [--locale en-US]
  gui_transcribe.py --prepare [--locale en-US]

--prepare downloads the model and loads it once, so the first clip doesn't wait for the
download; it prints nothing on stdout.

Exit codes: 0 done, 2 bad arguments, 3 unavailable on this computer (dependencies or model
missing), 1 anything else. Errors go to stderr as one line.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

# Transformers reports through stderr; keep stdout clean for the JSON Gui reads.
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
os.environ.setdefault("TRANSFORMERS_NO_ADVISORY_WARNINGS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

MODEL_ID = "CohereLabs/cohere-transcribe-2.0"
SUPPORTED_LANGUAGES = (
    "ar",
    "de",
    "el",
    "en",
    "es",
    "fr",
    "it",
    "ja",
    "ko",
    "nl",
    "pl",
    "pt",
    "vi",
    "zh",
)
SPACELESS_LANGUAGES = ("zh", "ja")
SENTENCE_END = re.compile(r"[.!?…。！？]\s*$")
MAX_WORD_MS_GAP = 1200
MAX_SEGMENT_MS = 15_000
MAX_SEGMENT_WORDS = 60
MAX_WORD_CHARS = 200
MAX_SEGMENT_CHARS = 10_000


def fail(message: str, code: int) -> None:
    sys.stderr.write(str(message).replace("\n", " ").strip() + "\n")
    sys.stderr.flush()
    raise SystemExit(code)


def language_for(locale: str | None) -> str | None:
    """The Cohere Transcribe 2 language for a user locale (en-US -> en), or None to detect."""
    if not locale:
        return None
    base = locale.replace("_", "-").split("-")[0].lower()
    return base if base in SUPPORTED_LANGUAGES else None


def to_ms(seconds: float) -> int:
    return max(0, int(round(float(seconds) * 1000)))


def load_model():
    """Cohere Transcribe 2 and its processor, on the GPU when CUDA is available, else the CPU."""
    try:
        import torch
        from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
    except Exception as error:  # the venv isn't set up or is missing packages
        fail(f"Speech transcription isn’t installed: {error}", 3)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    try:
        processor = AutoProcessor.from_pretrained(MODEL_ID)
        model = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL_ID, dtype=dtype)
        model = model.to(device)
        model.eval()
        return processor, model, device, dtype
    except Exception as error:
        fail(f"Couldn’t load Cohere Transcribe 2: {error}", 3)


def transcribe_file(processor, model, device, dtype, audio, language):
    """Transcribes one audio file with 10 ms word timestamps (CTC + word boundary heads)."""
    import torch

    inputs = processor.apply_transcription_request(
        audio, language=language, transcript_mode="clean"
    ).to(device, dtype=dtype)
    with torch.inference_mode():
        outputs = model.generate(**inputs, return_alignment_logits=True)
        texts = processor.decode(outputs.sequences, skip_special_tokens=True)
        timestamps = processor.align_word_timestamps(
            texts,
            outputs.alignment_logits,
            inputs["attention_mask"],
            language=language,
            audio_chunk_index=inputs.get("audio_chunk_index"),
        )
    return timestamps[0] if isinstance(timestamps, list) else timestamps


def is_spaceless(words: list[dict], language: str | None) -> bool:
    if language in SPACELESS_LANGUAGES:
        return True
    for word in words:
        for char in word["text"]:
            code = ord(char)
            if 0x3040 <= code <= 0x30FF or 0x4E00 <= code <= 0x9FFF or 0xAC00 <= code <= 0xD7AF:
                return True
    return False


def build_segments(result: dict, language: str | None) -> list[dict]:
    """The pipeline's word chunks, grouped into sentences/phrases with word times in ms."""
    words: list[dict] = []
    for chunk in result.get("chunks") or []:
        text = " ".join(str(chunk.get("text", "")).split())
        stamp = chunk.get("timestamp")
        if not text or not stamp or len(stamp) != 2:
            continue
        start_s, end_s = stamp
        if start_s is None or end_s is None:
            continue
        start = to_ms(start_s)
        end = max(start, to_ms(end_s))
        words.append({"start": start, "end": end, "text": text[:MAX_WORD_CHARS]})
    if not words:
        return []
    joiner = "" if is_spaceless(words, language) else " "
    segments: list[dict] = []
    current: list[dict] = []

    def flush() -> None:
        nonlocal current
        if not current:
            return
        segments.append(
            {
                "start": current[0]["start"],
                "end": current[-1]["end"],
                "text": joiner.join(word["text"] for word in current)[:MAX_SEGMENT_CHARS],
                "words": current,
            }
        )
        current = []

    for word in words:
        if current:
            previous = current[-1]
            gap = word["start"] - previous["end"]
            if (
                gap > MAX_WORD_MS_GAP
                or word["end"] - current[0]["start"] > MAX_SEGMENT_MS
                or len(current) >= MAX_SEGMENT_WORDS
                or SENTENCE_END.search(previous["text"])
            ):
                flush()
        current.append(word)
    flush()
    return segments


def main() -> None:
    real_stdout = sys.stdout
    sys.stdout = sys.stderr  # libraries must not write into Gui's JSON
    for stream in (sys.stderr, sys.stdout):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    parser = argparse.ArgumentParser(
        prog="gui-transcribe",
        description="Transcribe a narrated recording with Cohere Transcribe 2.",
    )
    parser.add_argument("audio", nargs="?", help="16 kHz mono WAV file to transcribe")
    parser.add_argument("--locale", default="", help="The user's locale, such as en-US")
    parser.add_argument(
        "--prepare", action="store_true", help="Download and load the model, then exit"
    )
    args = parser.parse_args()

    if not args.prepare and not args.audio:
        fail("No audio file to transcribe.", 2)
    if args.audio and not os.path.isfile(args.audio):
        fail(f"The audio file isn’t there: {args.audio}", 1)

    language = language_for(args.locale)
    started = time.monotonic()
    processor, model, device, dtype = load_model()
    loaded = time.monotonic()
    if args.prepare:
        sys.stderr.write(f"Cohere Transcribe 2 ready in {loaded - started:.1f}s\n")
        return

    try:
        result = transcribe_file(processor, model, device, dtype, args.audio, language)
    except Exception as error:
        fail(f"Couldn’t transcribe the recording: {error}", 1)

    segments = build_segments(result, language)
    locale = args.locale if language else "auto"
    real_stdout.write(json.dumps({"locale": locale, "segments": segments}, ensure_ascii=True))
    real_stdout.flush()
    sys.stderr.write(f"Transcribed {len(segments)} segments in {time.monotonic() - loaded:.1f}s\n")


if __name__ == "__main__":
    main()
