# Windows transcription helper (`gui-transcribe`)

Gui's "Record with Voice" narration was macOS-only: the Mac helper (`native/transcribe`) uses
Apple's SpeechAnalyzer (macOS 26+). On Windows this helper transcribes the same 16 kHz mono
WAV that `src/main/transcribe.ts` already saves, using **Cohere Transcribe 2**
(`CohereLabs/cohere-transcribe-2.0`, Apache 2.0) locally — on the GPU when CUDA is available,
otherwise on the CPU.

It prints the same JSON the Mac helper prints, with word-level timestamps (10 ms resolution,
from the model's word-timestamp + word-boundary heads), so the rest of Gui — transcript,
captions, pointer/dwell pairing, "this/here" frame picking — works unchanged:

```json
{
  "locale": "en-US",
  "segments": [
    {
      "start": 0,
      "end": 1500,
      "text": "Make this button bigger.",
      "words": [
        { "start": 0, "end": 300, "text": "Make" },
        { "start": 310, "end": 480, "text": "this" }
      ]
    }
  ]
}
```

## Setup (once)

Needs Python 3.11+ on PATH (and an NVIDIA GPU for CUDA; CPU works too, just slower).

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native\transcribe-win\setup.ps1
```

This creates a virtual environment at `%APPDATA%\Gui\transcribe\venv` (shared by dev and
packaged builds) and installs PyTorch (CUDA 13.0 wheels), torchaudio and Transformers. The
speech model downloads on first use — about 4 GB — into the Hugging Face cache, when Gui
calls the helper with `--prepare` as soon as you choose "Record with Voice".

## Usage

```
gui_transcribe.py <audio.wav> [--locale en-US]
gui_transcribe.py --prepare [--locale en-US]
```

- `--locale`: the user's locale; its language is used when one of Cohere Transcribe 2's 14
  languages matches (`en`, `fr`, `de`, `es`, `it`, `pt`, `nl`, `pl`, `el`, `ar`, `ja`, `ko`,
  `vi`, `zh`). Otherwise the model detects the language.
- Transcript mode is `clean` (fillers and false starts removed); change `transcript_mode` in
  `gui_transcribe.py` to `verbatim` if you want every word kept.

Exit codes: `0` done, `2` bad arguments, `3` unavailable (missing packages/model), `1` other
errors (message on stderr as one line).

## Files

- `gui_transcribe.py` — the helper `src/main/transcribe.ts` runs on Windows.
- `requirements.txt` — pinned CUDA PyTorch/torchaudio and Transformers.
- `setup.ps1` — creates the venv and installs the requirements.

The venv is not packaged; `electron-builder.yml` copies `gui_transcribe.py` into
`resources/bin/gui-transcribe/` for the packaged app.
