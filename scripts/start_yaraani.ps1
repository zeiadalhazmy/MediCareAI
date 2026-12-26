<#
.SYNOPSIS
Unified, secret-safe pre-flight checker and launcher for Yaraani (MediCareAI).

.DESCRIPTION
Checks required runtimes (.NET 10, OpenSSL for LAN TLS, local speech Python environment),
network configuration, local speech worker readiness (http://127.0.0.1:5109/health),
GPU/VRAM status (without stopping external processes), and safe presence of environment
variables (never prints secrets, keys, or passwords).

Use -CheckOnly to run the full pre-flight diagnostics without starting servers.
#>
param(
    [ValidateSet('loopback', 'lan-demo')][string]$Mode = 'loopback',
    [string]$ServerIp = '',
    [string]$AllowedCidr = '',
    [int]$LoopbackPort = 5100,
    [string]$SpeechBaseDir = 'D:\IoT Project\MediCareAI-Speech',
    [int]$SpeechPort = 5109,
    [ValidateSet('Fake', 'Groq')][string]$AiProvider = 'Groq',
    [switch]$SkipSpeechWorker,
    [switch]$EnableGroqSpeech,
    [switch]$CheckOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$speechWorkerUrl = "http://127.0.0.1:$SpeechPort"
$speechPython = Join-Path $SpeechBaseDir '.venv\Scripts\python.exe'
$startSpeechScript = Join-Path $PSScriptRoot 'speech\start_speech_worker.ps1'
$startLanScript = Join-Path $PSScriptRoot 'start_lan_demo.ps1'

function Write-Check([string]$Status, [string]$Label, [string]$Detail) {
    Write-Host ("[{0}] {1}: {2}" -f $Status, $Label, $Detail)
}

Write-Host '=== Yaraani (MediCareAI) Pre-Flight Readiness Check ==='
Write-Host ("Mode: {0} | AI Provider: {1} | Speech Worker: {2}" -f $Mode, $AiProvider, $(if ($SkipSpeechWorker) { 'skipped' } else { $speechWorkerUrl }))

$errors = New-Object System.Collections.Generic.List[string]

# 1. .NET SDK
$dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
if ($dotnetCmd) {
    $dotnetVer = (& dotnet --version 2>$null | Select-Object -First 1)
    Write-Check 'PASS' '.NET SDK' "v$dotnetVer"
} else {
    Write-Check 'FAIL' '.NET SDK' 'dotnet not found in PATH (install .NET 10 SDK).'
    $errors.Add('Missing .NET SDK')
}

# 2. LAN mode parameters & OpenSSL
if ($Mode -eq 'lan-demo') {
    if ([string]::IsNullOrWhiteSpace($ServerIp) -or [string]::IsNullOrWhiteSpace($AllowedCidr)) {
        Write-Check 'FAIL' 'LAN Config' 'Specify -ServerIp <private-ip> and -AllowedCidr <subnet/24>.'
        $errors.Add('Missing -ServerIp or -AllowedCidr for lan-demo')
    } else {
        $parsedIp = $null
        if ([System.Net.IPAddress]::TryParse($ServerIp, [ref]$parsedIp) -and $parsedIp.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
            $b = $parsedIp.GetAddressBytes()
            $isPrivate = ($b[0] -eq 10) -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or ($b[0] -eq 192 -and $b[1] -eq 168)
            $assigned = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $ServerIp -ErrorAction SilentlyContinue
            if ($isPrivate -and $assigned) {
                Write-Check 'PASS' 'LAN IPv4' "$ServerIp assigned locally (CIDR $AllowedCidr)"
            } elseif (-not $isPrivate) {
                Write-Check 'FAIL' 'LAN IPv4' "$ServerIp is not an RFC1918 private address."
                $errors.Add('Non-private ServerIp')
            } else {
                Write-Check 'WARN' 'LAN IPv4' "$ServerIp is not currently assigned on a local NIC."
            }
        } else {
            Write-Check 'FAIL' 'LAN IPv4' "Invalid IPv4 '$ServerIp'."
            $errors.Add('Invalid ServerIp')
        }
    }

    $openssl = Get-Command openssl.exe -ErrorAction SilentlyContinue
    if (-not $openssl) {
        $gitOpenSsl = Join-Path $env:ProgramFiles 'Git\usr\bin\openssl.exe'
        if (Test-Path -LiteralPath $gitOpenSsl) { $openssl = $gitOpenSsl }
    }
    if ($openssl) {
        Write-Check 'PASS' 'OpenSSL' 'Available for LAN TLS certificate verification'
    } else {
        Write-Check 'FAIL' 'OpenSSL' 'Not found (install OpenSSL or Git for Windows).'
        $errors.Add('Missing OpenSSL')
    }
} else {
    Write-Check 'PASS' 'Network Mode' "Loopback-only http://127.0.0.1:$LoopbackPort"
}

# 3. AI provider credential presence (boolean only — NEVER print secret values)
if ($AiProvider -eq 'Groq') {
    $hasGroq = -not [string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)
    if ($hasGroq) {
        Write-Check 'PASS' 'GROQ_API_KEY' 'Configured in environment (value hidden)'
    } else {
        Write-Check 'WARN' 'GROQ_API_KEY' 'Not set — Groq provider will report unavailable; set $env:GROQ_API_KEY or use -AiProvider Fake.'
    }
} else {
    Write-Check 'PASS' 'AI Provider' 'Deterministic offline FakeAiProvider selected'
}

# 4. Local Speech Worker environment & health
$speechHealthy = $false
if (-not $SkipSpeechWorker) {
    if (Test-Path -LiteralPath $speechPython) {
        Write-Check 'PASS' 'Speech Python' "Found venv under $SpeechBaseDir"
    } else {
        Write-Check 'WARN' 'Speech Python' "Not found at $speechPython (run .\scripts\speech\install_speech_env.ps1)."
    }

    try {
        $health = Invoke-RestMethod -Uri "$speechWorkerUrl/health" -Method Get -TimeoutSec 2 -ErrorAction Stop
        if ($health.status -eq 'ready') {
            $speechHealthy = $true
            Write-Check 'PASS' 'Speech Worker' "Already ready ($($health.stt) | $($health.tts) | $($health.device))"
        } else {
            Write-Check 'WARN' 'Speech Worker' "Reachable but status=$($health.status)"
        }
    } catch {
        Write-Check 'INFO' 'Speech Worker' "Not running yet on $speechWorkerUrl"
    }

    # Advisory GPU/VRAM check (read-only; never stops or modifies external processes)
    $nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if ($nvidiaSmi) {
        $gpuLine = (& nvidia-smi --query-gpu=name,memory.used,memory.free,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
        if ($gpuLine) {
            Write-Check 'INFO' 'GPU VRAM' $gpuLine.Trim()
        }
        $ollamaProc = Get-Process -Name 'ollama*' -ErrorAction SilentlyContinue
        if ($ollamaProc) {
            Write-Check 'WARN' 'GPU Contention' 'External Ollama process detected; concurrent VRAM usage may increase STT/TTS latency (not modified).'
        }
    }
}

# 5. Core static assets check
$requiredAssets = @(
    'src\MediCareAI.Api\wwwroot\index.html',
    'src\MediCareAI.Api\wwwroot\vendor\signalr.min.js',
    'src\MediCareAI.Api\wwwroot\models\yaraani-character.glb'
)
foreach ($rel in $requiredAssets) {
    $full = Join-Path $repoRoot $rel
    if (-not (Test-Path -LiteralPath $full)) {
        Write-Check 'FAIL' 'Asset' "Missing $rel"
        $errors.Add("Missing $rel")
    }
}
if ($errors.Count -eq 0) {
    Write-Check 'PASS' 'Web & 3D Assets' 'index.html, local SignalR, and yaraani-character.glb verified'
}

if ($CheckOnly) {
    if ($errors.Count -gt 0) {
        Write-Host ("Pre-flight FAILED ({0} error(s))." -f $errors.Count) -ForegroundColor Red
        exit 1
    }
    Write-Host 'Pre-flight PASSED (CheckOnly mode — no processes started).' -ForegroundColor Green
    exit 0
}

if ($errors.Count -gt 0) {
    throw ("Cannot launch Yaraani: {0}" -f ($errors -join '; '))
}

# Start local speech worker in a separate console if requested and not already running
if (-not $SkipSpeechWorker -and -not $speechHealthy) {
    if (-not (Test-Path -LiteralPath $speechPython)) {
        throw "Speech worker venv missing at $speechPython. Run .\scripts\speech\install_speech_env.ps1 or pass -SkipSpeechWorker."
    }
    Write-Host "Starting local speech worker on $speechWorkerUrl..."
    Start-Process -FilePath 'powershell.exe' -ArgumentList @(
        '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', $startSpeechScript,
        '-BaseDir', $SpeechBaseDir,
        '-Port', "$SpeechPort"
    ) | Out-Null

    Write-Host 'Waiting for local speech worker readiness (cold CUDA load takes ~30-45s)...'
    $deadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $deadline) {
        try {
            $h = Invoke-RestMethod -Uri "$speechWorkerUrl/health" -Method Get -TimeoutSec 2 -ErrorAction Stop
            if ($h.status -eq 'ready') {
                $speechHealthy = $true
                Write-Check 'PASS' 'Speech Worker' "Ready ($($h.stt) | $($h.tts) | $($h.device))"
                break
            }
        } catch {}
        Start-Sleep -Seconds 2
    }
    if (-not $speechHealthy) {
        Write-Check 'WARN' 'Speech Worker' 'Still loading after 90s; backend will start and detect worker automatically once ready.'
    }
}

$env:MEDICARE_AI_PROVIDER = $AiProvider
if (-not $SkipSpeechWorker) {
    $env:MEDICARE_SPEECH_WORKER_URL = $speechWorkerUrl
}
if ($EnableGroqSpeech) {
    $env:MEDICARE_GROQ_SPEECH_ENABLED = 'true'
}

if ($Mode -eq 'lan-demo') {
    $lanArgs = @{
        ServerIp = $ServerIp
        AllowedCidr = $AllowedCidr
    }
    if (-not $SkipSpeechWorker) { $lanArgs['SpeechWorkerUrl'] = $speechWorkerUrl }
    if ($EnableGroqSpeech) { $lanArgs['EnableGroqSpeech'] = $true }
    & $startLanScript @lanArgs
    exit $LASTEXITCODE
}

# Loopback mode startup
$pw = Read-Host 'Choose admin web password for local session (min 12 chars)' -AsSecureString
$plainPw = [System.Net.NetworkCredential]::new('', $pw).Password
if ($plainPw.Length -lt 12) { throw 'Password must be at least 12 characters.' }

$env:MEDICARE_NETWORK_MODE = 'loopback'
$env:MEDICARE_ADMIN_KEY = ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
$env:MEDICARE_ADMIN_USERNAME = 'admin'
$env:MEDICARE_ADMIN_PASSWORD = $plainPw

Push-Location $repoRoot
try {
    Write-Host "Opening Yaraani (Loopback): http://127.0.0.1:$LoopbackPort"
    dotnet run --no-launch-profile --project src/MediCareAI.Api -- --urls "http://127.0.0.1:$LoopbackPort"
} finally {
    $plainPw = $null
    $pw.Dispose()
    Pop-Location
}
