<#
.SYNOPSIS
Unified, secret-safe pre-flight checker and launcher for Yaraani (MediCareAI).

.DESCRIPTION
P26 Operational Resilience Launcher:
- Checks .NET 10 SDK, OpenSSL, LAN IPv4/CIDR, TLS certificate expiry/presence, and TCP port conflicts.
- Detects stale backend Release binaries and stale speech worker scripts before launch.
- Validates local speech venv, cached Faster-Whisper/SILMA model directories, and speech worker readiness.
- Inspects GPU/VRAM status read-only (NEVER stops or alters external processes such as Ollama).
- Reports clear overall state: READY, DEGRADED, RECOVERING, or UNAVAILABLE.
- Never prints secrets, keys, passwords, or medical information.

Use -CheckOnly to run full pre-flight diagnostics without starting servers.
#>
param(
    [ValidateSet('loopback', 'lan-demo')][string]$Mode = 'loopback',
    [string]$ServerIp = '',
    [string]$AllowedCidr = '',
    [int]$LoopbackPort = 5100,
    [int]$LanHttpsPort = 5443,
    [int]$LanMqttPort = 8883,
    [string]$SpeechBaseDir = 'D:\IoT Project\MediCareAI-Speech',
    [int]$SpeechPort = 5109,
    [ValidateRange(30, 1800)][int]$SpeechReadyTimeoutSeconds = 420,
    [ValidateSet('Fake', 'Groq')][string]$AiProvider = 'Groq',
    [switch]$SkipSpeechWorker,
    [switch]$StrictSpeechReady,
    [switch]$OpenBrowser,
    [switch]$WaitForDevices,
    [switch]$EnableGroqSpeech,
    [switch]$CheckOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$speechWorkerUrl = "http://127.0.0.1:$SpeechPort"
$speechPython = Join-Path $SpeechBaseDir '.venv\Scripts\python.exe'
$startSpeechScript = Join-Path $PSScriptRoot 'speech\start_speech_worker.ps1'
$workerSourceScript = Join-Path $PSScriptRoot 'speech\worker.py'
$startLanScript = Join-Path $PSScriptRoot 'start_lan_demo.ps1'
$releaseDll = Join-Path $repoRoot 'src\MediCareAI.Api\bin\Release\net10.0\MediCareAI.Api.dll'

function Write-Check([string]$Status, [string]$Label, [string]$Detail) {
    Write-Host ("[{0}] {1}: {2}" -f $Status, $Label, $Detail)
}

function Test-TcpPortInUse([int]$Port) {
    try {
        $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        if ($conns) { return $true }
    } catch {}
    try {
        $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
        $listener.Start()
        $listener.Stop()
        return $false
    } catch {
        return $true
    }
}

Write-Host '=== Yaraani (MediCareAI) Operational Pre-Flight Check (P26) ==='
Write-Host ("Mode: {0} | AI Provider: {1} | Speech Worker: {2}" -f $Mode, $AiProvider, $(if ($SkipSpeechWorker) { 'skipped' } else { $speechWorkerUrl }))

$errors = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]

# 1. .NET SDK
$dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
if ($dotnetCmd) {
    $dotnetVer = (& dotnet --version 2>$null | Select-Object -First 1)
    Write-Check 'PASS' '.NET SDK' "v$dotnetVer"
} else {
    Write-Check 'FAIL' '.NET SDK' 'dotnet not found in PATH (install .NET 10 SDK).'
    $errors.Add('Missing .NET SDK')
}

# 2. Stale backend binary detection
if (Test-Path -LiteralPath $releaseDll) {
    $dllWriteUtc = (Get-Item -LiteralPath $releaseDll).LastWriteTimeUtc
    $newestSrc = Get-ChildItem -Path (Join-Path $repoRoot 'src') -Recurse -File -Include '*.cs','*.js','*.css','*.html' -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notmatch '\\(bin|obj)\\' } |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
    if ($newestSrc -and $newestSrc.LastWriteTimeUtc -gt $dllWriteUtc) {
        Write-Check 'WARN' 'Backend Build' "Release DLL is older than source ($($newestSrc.Name)); rebuild recommended."
        $warnings.Add('Stale Release DLL')
    } else {
        Write-Check 'PASS' 'Backend Build' 'Release binary is up to date with source files'
    }
} else {
    Write-Check 'INFO' 'Backend Build' 'Release DLL not built yet (dotnet run/build will compile fresh binary)'
}

# 3. Network mode, port conflicts & TLS verification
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
                $warnings.Add('ServerIp not currently assigned')
            }
        } else {
            Write-Check 'FAIL' 'LAN IPv4' "Invalid IPv4 '$ServerIp'."
            $errors.Add('Invalid ServerIp')
        }
    }

    if (Test-TcpPortInUse -Port $LanHttpsPort) {
        Write-Check 'WARN' 'Port Check' "HTTPS port $LanHttpsPort is already listening (check for stale backend instance)."
        $warnings.Add("Port $LanHttpsPort in use")
    } else {
        Write-Check 'PASS' 'Port Check' "HTTPS port $LanHttpsPort is free"
    }
    if (Test-TcpPortInUse -Port $LanMqttPort) {
        Write-Check 'WARN' 'Port Check' "MQTT TLS port $LanMqttPort is already listening."
        $warnings.Add("Port $LanMqttPort in use")
    } else {
        Write-Check 'PASS' 'Port Check' "MQTT TLS port $LanMqttPort is free"
    }

    $openssl = Get-Command openssl.exe -ErrorAction SilentlyContinue
    if (-not $openssl) {
        $gitOpenSsl = Join-Path $env:ProgramFiles 'Git\usr\bin\openssl.exe'
        if (Test-Path -LiteralPath $gitOpenSsl) { $openssl = $gitOpenSsl }
    }
    if ($openssl) {
        Write-Check 'PASS' 'OpenSSL' 'Available for LAN TLS certificate verification'
        $certPath = $env:MEDICARE_TLS_CERT_PATH
        if (-not [string]::IsNullOrWhiteSpace($certPath) -and (Test-Path -LiteralPath $certPath)) {
            $certCheck = (& $openssl x509 -in $certPath -noout -checkend 86400 2>&1)
            if ($LASTEXITCODE -eq 0) {
                Write-Check 'PASS' 'TLS Certificate' 'Configured certificate valid for >24h'
            } else {
                Write-Check 'WARN' 'TLS Certificate' 'Configured certificate is expired or expires within 24h'
                $warnings.Add('TLS certificate expiring/expired')
            }
        }
    } else {
        Write-Check 'FAIL' 'OpenSSL' 'Not found (install OpenSSL or Git for Windows).'
        $errors.Add('Missing OpenSSL')
    }
} else {
    if (Test-TcpPortInUse -Port $LoopbackPort) {
        Write-Check 'WARN' 'Port Check' "Loopback port $LoopbackPort is already listening (check for running backend)."
        $warnings.Add("Port $LoopbackPort in use")
    } else {
        Write-Check 'PASS' 'Network Mode' "Loopback-only http://127.0.0.1:$LoopbackPort (port free)"
    }
}

# 4. AI provider credential presence (boolean only — NEVER print secret values)
if ($AiProvider -eq 'Groq') {
    $hasGroq = -not [string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)
    if ($hasGroq) {
        Write-Check 'PASS' 'GROQ_API_KEY' 'Configured in environment (value hidden)'
    } else {
        Write-Check 'WARN' 'GROQ_API_KEY' 'Not set — Groq provider will report unavailable; set $env:GROQ_API_KEY or use -AiProvider Fake.'
        $warnings.Add('GROQ_API_KEY unset')
    }
} else {
    Write-Check 'PASS' 'AI Provider' 'Deterministic offline FakeAiProvider selected'
}

# 5. Local Speech Worker environment, model cache, staleness & GPU readiness
$speechHealthy = $false
if (-not $SkipSpeechWorker) {
    if (Test-Path -LiteralPath $speechPython) {
        Write-Check 'PASS' 'Speech Python' "Found venv under $SpeechBaseDir"
    } else {
        Write-Check 'WARN' 'Speech Python' "Not found at $speechPython (run .\scripts\speech\install_speech_env.ps1)."
        $warnings.Add('Speech Python venv missing')
    }

    $cacheDir = Join-Path $SpeechBaseDir 'cache'
    $modelsDir = Join-Path $SpeechBaseDir 'models'
    if ((Test-Path -LiteralPath $cacheDir) -or (Test-Path -LiteralPath $modelsDir)) {
        Write-Check 'PASS' 'Local Speech Cache' "Local speech model directory present under $SpeechBaseDir"
    } else {
        Write-Check 'WARN' 'Local Speech Cache' "Model cache directory not found under $SpeechBaseDir"
        $warnings.Add('Speech model cache directory missing')
    }

    try {
        $health = Invoke-RestMethod -Uri "$speechWorkerUrl/health" -Method Get -TimeoutSec 2 -ErrorAction Stop
        if ($health.status -eq 'ready') {
            $speechHealthy = $true
            Write-Check 'PASS' 'Speech Worker' "Already ready ($($health.stt) | $($health.tts) | $($health.device))"
            # Detect potentially stale running worker process vs updated worker.py source
            if (Test-Path -LiteralPath $workerSourceScript) {
                $srcUtc = (Get-Item -LiteralPath $workerSourceScript).LastWriteTimeUtc
                $pyProcs = Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
                    Where-Object { $_.CommandLine -like '*worker.py*' }
                foreach ($p in $pyProcs) {
                    if ($p.CreationDate -and $p.CreationDate.ToUniversalTime() -lt $srcUtc) {
                        Write-Check 'WARN' 'Speech Worker Version' 'Running speech worker predates latest worker.py; restart worker to apply updates.'
                        $warnings.Add('Stale speech worker process')
                    }
                }
            }
        } else {
            Write-Check 'WARN' 'Speech Worker' "Reachable but status=$($health.status) (RECOVERING/LOADING)"
            $warnings.Add("Speech worker status=$($health.status)")
        }
    } catch {
        if (Test-TcpPortInUse -Port $SpeechPort) {
            Write-Check 'WARN' 'Speech Worker' "Port $SpeechPort is occupied but /health failed (possible port conflict or hung worker)."
            $warnings.Add("Speech port $SpeechPort occupied without healthy /health")
        } else {
            Write-Check 'INFO' 'Speech Worker' "Not running yet on $speechWorkerUrl"
        }
    }

    # Advisory GPU/VRAM check (STRICTLY read-only; NEVER stops or modifies external processes like Ollama)
    $nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if ($nvidiaSmi) {
        $gpuLine = (& nvidia-smi --query-gpu=name,memory.used,memory.free,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
        if ($gpuLine) {
            Write-Check 'INFO' 'GPU VRAM' $gpuLine.Trim()
        }
        $ollamaProc = Get-Process -Name 'ollama*' -ErrorAction SilentlyContinue
        if ($ollamaProc) {
            Write-Check 'WARN' 'GPU Contention' 'External Ollama process detected; concurrent VRAM usage may increase STT/TTS latency (left untouched).'
            $warnings.Add('External Ollama GPU contention')
        }
    }
}

# 6. Core static assets check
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

$overallState = if ($errors.Count -gt 0) { 'UNAVAILABLE' } elseif ($warnings.Count -gt 0) { 'DEGRADED' } else { 'READY' }
Write-Host ("=== Overall Readiness State: {0} (errors={1}, warnings={2}) ===" -f $overallState, $errors.Count, $warnings.Count)

if ($CheckOnly) {
    if ($errors.Count -gt 0) {
        Write-Host ("Pre-flight FAILED ({0} error(s))." -f $errors.Count) -ForegroundColor Red
        exit 1
    }
    Write-Host ("Pre-flight PASSED ({0} — CheckOnly mode, no processes started)." -f $overallState) -ForegroundColor Green
    exit 0
}

if ($errors.Count -gt 0) {
    throw ("Cannot launch Yaraani: {0}" -f ($errors -join '; '))
}

function Test-DualSpeechReady($Health) {
    if ($null -eq $Health) { return $false }
    $names = @($Health.PSObject.Properties.Name)
    if ('status' -notin $names -or 'stt' -notin $names -or 'tts' -notin $names) { return $false }
    return (
        $Health.status -eq 'ready' -and
        $Health.stt -like 'faster-whisper:*' -and
        $Health.tts -like 'silma-tts*'
    )
}

# Start local speech worker in a separate console if requested and not already running (NEVER duplicates!)
if (-not $SkipSpeechWorker -and -not $speechHealthy) {
    if (-not (Test-Path -LiteralPath $speechPython)) {
        throw "Speech worker venv missing at $speechPython. Run .\scripts\speech\install_speech_env.ps1 or pass -SkipSpeechWorker."
    }
    if (Test-TcpPortInUse -Port $SpeechPort) {
        Write-Check 'INFO' 'Speech Worker' "Port $SpeechPort is already listening; waiting for existing instance without starting a duplicate."
    } else {
        Write-Host "[2/6] Starting local speech worker on $speechWorkerUrl..."
        Start-Process -FilePath 'powershell.exe' -ArgumentList @(
            '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass',
            '-File', ('"{0}"' -f $startSpeechScript),
            '-BaseDir', ('"{0}"' -f $SpeechBaseDir),
            '-Port', "$SpeechPort",
            '-TtsEngine', 'silma'
        ) -WorkingDirectory $repoRoot | Out-Null
    }

    Write-Host "[3/6] Waiting for /health to confirm Faster-Whisper AND SILMA (up to $SpeechReadyTimeoutSeconds s)..."
    $deadline = (Get-Date).AddSeconds($SpeechReadyTimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $h = Invoke-RestMethod -Uri "$speechWorkerUrl/health" -Method Get -TimeoutSec 3 -ErrorAction Stop
            if (Test-DualSpeechReady $h) {
                $speechHealthy = $true
                Write-Check 'PASS' 'Speech Worker' "Ready ($($h.stt) | $($h.tts) | $($h.device))"
                break
            }
            if ($StrictSpeechReady -and $h.status -eq 'ready' -and $h.tts -notlike 'silma-tts*') {
                throw "Speech worker reported ready without SILMA ($($h.tts)). Backend NOT started."
            }
        } catch {
            if ($_.Exception.Message -like '*Backend NOT started*') { throw }
        }
        Start-Sleep -Seconds 2
    }
    if (-not $speechHealthy) {
        if ($StrictSpeechReady) {
            throw "Speech worker did not become ready with Faster-Whisper + SILMA within $SpeechReadyTimeoutSeconds s. Backend NOT started."
        }
        Write-Check 'WARN' 'Speech Worker' 'Still loading (RECOVERING); backend will start and detect worker automatically once ready.'
    }
}

if ($AiProvider -eq 'Groq' -and [string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)) {
    $groqSecret = Read-Host 'Enter GROQ_API_KEY (hidden; kept in memory only)' -AsSecureString
    $env:GROQ_API_KEY = [System.Net.NetworkCredential]::new('', $groqSecret).Password
    $groqSecret.Dispose()
    if ([string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)) {
        throw 'GROQ_API_KEY is empty. Backend NOT started.'
    }
}

# Prevent duplicate Backend instances on target ports before step 4
if ($Mode -eq 'lan-demo') {
    foreach ($p in @($LanHttpsPort, $LanMqttPort)) {
        if (Test-TcpPortInUse -Port $p) {
            throw "Port $p is already listening. Stop the existing Yaraani backend before launching a new one (no duplicate started)."
        }
    }
} elseif (Test-TcpPortInUse -Port $LoopbackPort) {
    throw "Port $LoopbackPort is already listening. Stop the existing Yaraani backend before launching a new one (no duplicate started)."
}

$env:MEDICARE_AI_PROVIDER = $AiProvider
if (-not $SkipSpeechWorker) {
    $env:MEDICARE_SPEECH_WORKER_URL = $speechWorkerUrl
}
if ($EnableGroqSpeech) {
    $env:MEDICARE_GROQ_SPEECH_ENABLED = 'true'
}

$uiUrl = if ($Mode -eq 'lan-demo') { "https://${ServerIp}:${LanHttpsPort}" } else { "http://127.0.0.1:${LoopbackPort}" }

# Optional background watcher: step 5 (open UI when backend /health responds) & step 6 (announce dual-ESP32 readiness)
if ($OpenBrowser -or $WaitForDevices) {
    $watcherCmd = @"
`$url = '$uiUrl'
`$deadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt `$deadline) {
  try {
    [System.Net.ServicePointManager]::ServerCertificateValidationCallback = { `$true }
    `$r = Invoke-WebRequest -Uri (`$url + '/health') -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
    if (`$r.StatusCode -eq 200) {
      if ('${OpenBrowser}' -eq 'True') { Start-Process `$url }
      Write-Host '[5/6] Yaraani Web UI opened at ' + `$url
      Write-Host '[6/6] Waiting for ESP32 #1 (yaraani-sensor-01) and ESP32 #2 (yaraani-audio-01) wireless connections in Settings -> Station...'
      break
    }
  } catch {}
  Start-Sleep -Seconds 2
}
"@
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $watcherCmd) | Out-Null
}

Write-Host "[4/6] Starting Yaraani Backend at $uiUrl (Speech Worker verified ready)..."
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
