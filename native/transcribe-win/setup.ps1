# One-time setup for Gui's Windows transcriber: a Python virtual environment (in Gui's app
# data folder) with PyTorch for CUDA, torchaudio and Transformers. The Cohere Transcribe 2
# model itself downloads the first time Gui prepares narration (~4 GB, kept in the Hugging
# Face cache). Everything runs on this PC; nothing is sent to a server.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File native\transcribe-win\setup.ps1
#
# Re-run after changing requirements.txt. Needs Python 3.11 or later (and an NVIDIA GPU for
# CUDA; without one the helper still runs on the CPU).
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$venv = Join-Path $env:APPDATA "Gui\transcribe\venv"
$python = Join-Path $venv "Scripts\python.exe"

if (-not (Test-Path $python)) {
  Write-Host "Creating the transcription environment in $venv"
  New-Item -ItemType Directory -Force -Path (Split-Path $venv) | Out-Null
  python -m venv $venv
  if ($LASTEXITCODE -ne 0) { throw "Couldn't create the Python environment. Install Python 3.11 or later and try again." }
}

& $python -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "Couldn't update pip." }
& $python -m pip install -r (Join-Path $here "requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "Couldn't install the transcription packages." }

& $python -c "import torch, transformers; print('torch', torch.__version__, '| CUDA available:', torch.cuda.is_available(), '| transformers', transformers.__version__)"
if ($LASTEXITCODE -ne 0) { throw "The transcription packages didn't import." }
Write-Host "Done. Gui will use $python for narration transcription."
