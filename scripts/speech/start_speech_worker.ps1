param(
    [string]$BaseDir = 'D:\IoT Project\MediCareAI-Speech',
    [int]$Port = 5109,
    [ValidateSet('auto','cuda','cpu')][string]$Device = 'auto',
    [ValidateSet('auto','silma','piper','disabled')][string]$TtsEngine = 'auto'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$py = Join-Path $BaseDir '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $py)) {
    throw "Speech venv not found at $py. Run .\scripts\speech\install_speech_env.ps1 first."
}

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repo 'speech_worker\worker.py'

$env:HF_HOME = Join-Path $BaseDir 'hf-cache'
$env:HUGGINGFACE_HUB_CACHE = Join-Path $BaseDir 'hf-cache\hub'
$env:TORCH_HOME = Join-Path $BaseDir 'torch-cache'
$env:TEMP = Join-Path $BaseDir 'tmp'
$env:TMP = Join-Path $BaseDir 'tmp'
$env:MEDICARE_SPEECH_HOST = '127.0.0.1'
$env:MEDICARE_SPEECH_PORT = "$Port"
$env:MEDICARE_SPEECH_DEVICE = $Device
$env:MEDICARE_LOCAL_TTS_ENGINE = $TtsEngine

Write-Host "Starting MediCareAI Local Speech Worker on http://127.0.0.1:$Port (loopback-only)..."
& $py $worker
