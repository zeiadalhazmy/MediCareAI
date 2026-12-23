param(
    [string]$BaseDir = 'D:\IoT Project\MediCareAI-Speech',
    [switch]$WithSilmaTts,
    [switch]$WithPiperTts
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Guard disk space on target drive before downloading anything.
$driveLetter = (Split-Path -Qualifier $BaseDir).TrimEnd(':')
$drive = Get-PSDrive -Name $driveLetter -ErrorAction Stop
$freeGb = [math]::Round($drive.Free / 1GB, 2)
$requiredGb = if ($WithSilmaTts) { 10 } else { 5 }
if ($freeGb -lt $requiredGb) {
    throw "Insufficient free space on ${driveLetter}: (${freeGb} GB free, need at least ${requiredGb} GB)."
}

$venv = Join-Path $BaseDir '.venv'
$pipCache = Join-Path $BaseDir 'pip-cache'
$hfCache = Join-Path $BaseDir 'hf-cache'
$torchCache = Join-Path $BaseDir 'torch-cache'
$tmpDir = Join-Path $BaseDir 'tmp'
New-Item -ItemType Directory -Force -Path $BaseDir,$pipCache,$hfCache,$torchCache,$tmpDir | Out-Null

$env:PIP_CACHE_DIR = $pipCache
$env:HF_HOME = $hfCache
$env:HUGGINGFACE_HUB_CACHE = (Join-Path $hfCache 'hub')
$env:TORCH_HOME = $torchCache
$env:TEMP = $tmpDir
$env:TMP = $tmpDir

Write-Host "Installing MediCareAI isolated local speech environment on $BaseDir (${freeGb} GB free)"
if (-not (Test-Path (Join-Path $venv 'Scripts\python.exe'))) {
    python -m venv $venv
}
$py = Join-Path $venv 'Scripts\python.exe'
& $py -m pip install --upgrade pip==25.0.1
& $py -m pip install `
    numpy==1.26.4 `
    scipy==1.15.2 `
    soundfile==0.13.1 `
    onnxruntime==1.21.1 `
    ctranslate2==4.9.4 `
    faster-whisper==1.2.1 `
    nvidia-cublas-cu12==12.8.4.1 `
    nvidia-cudnn-cu12==9.8.0.87 `
    fastapi==0.115.12 `
    uvicorn==0.34.0 `
    websockets==15.0.1

if ($WithPiperTts) {
    Write-Host "Installing Piper Arabic Female ONNX TTS (MIT, CPU/zero-VRAM) onto $BaseDir..."
    & $py -m pip install piper-tts==1.4.2
}

if ($WithSilmaTts) {
    Write-Host "Installing SILMA TTS (Apache-2.0) + PyTorch CUDA 12.4 onto $BaseDir..."
    & $py -m pip install torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124
    & $py -m pip install --no-deps silma-tts==1.0.5 catt-tashkeel==1.0.2
    & $py -m pip install `
        cached-path==1.7.1 `
        ema-pytorch==0.7.7 `
        hydra-core==1.3.2 `
        omegaconf==2.3.0 `
        librosa==0.10.2.post1 `
        safetensors==0.5.3 `
        torchdiffeq==0.2.5 `
        transformers==4.49.0 `
        unidecode==1.3.8 `
        vocos==0.1.0 `
        x-transformers==2.1.32 `
        pydub==0.25.1 `
        matplotlib==3.10.1 `
        tomli==2.2.1
}

Write-Host "Done. Start worker via: .\scripts\speech\start_speech_worker.ps1"
