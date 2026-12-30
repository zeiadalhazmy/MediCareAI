<#
.SYNOPSIS
Yaraani (MediCareAI) — Unified Double-Click Dual-ESP32 Setup, One-Time Flash & Runtime Orchestrator.

.DESCRIPTION
Invoked by Launch-Yaraani.bat to run the complete Yaraani Dual-ESP32 system without opening
Arduino IDE or starting services manually:
  1. Verifies Arduino CLI (or installed Arduino Builder + esptool) and ESP32 Arduino Core 2.0.17.
  2. Verifies/prepares Sensor Node and Audio Node firmware configurations safely (gitignored, zero secrets printed).
  3. Inspects COM5 (Sensor Node) and COM13 (Audio Node) hardware identities (ESP32 chip & MAC via esptool).
  4. Displays wiring & electrical safety verification table before any first-time flash.
  5. Builds & flashes both boards automatically on first-time setup after ONE explicit user confirmation.
  6. Skips re-flashing automatically on all subsequent launches (unless -Reflash is explicitly requested).
  7. Starts or reuses Local Speech Worker (Faster-Whisper + SILMA) without duplicates and without touching Ollama.
  8. Waits strictly for /health confirming BOTH Faster-Whisper and SILMA before starting Backend.
  9. Starts ASP.NET Core Backend + MQTT TLS 8883 using existing LAN certificates and SQLite database.
 10. Opens Yaraani Web UI automatically once Backend /health responds.
 11. Verifies live wireless connection of both ESP32 boards, sensors, BLE scale, microphone, and speaker.

Never prints secrets/keys/passwords, never overwrites DeviceSecrets.h/ca.pem/demo.db, and never kills external processes.
#>
[CmdletBinding()]
param(
    [string]$ServerIp = '192.168.8.111',
    [string]$AllowedCidr = '192.168.8.0/24',
    [string]$SpeechBaseDir = 'D:\IoT Project\MediCareAI-Speech',
    [ValidateRange(1, 65535)][int]$SpeechPort = 5109,
    [ValidateRange(30, 1800)][int]$SpeechReadyTimeoutSeconds = 420,
    [ValidateSet('Groq', 'Fake')][string]$AiProvider = 'Groq',
    [string]$GroqModel = 'openai/gpt-oss-20b',
    [string]$SensorPort = 'COM5',
    [string]$AudioPort = 'COM13',
    [string]$StationId = 'station-01',
    [string]$AudioDeviceId = 'yaraani-audio-01',
    [string]$NtpServer = 'pool.ntp.org',
    [int]$DeviceConnectTimeoutSeconds = 60,
    [switch]$Reflash,
    [switch]$SkipFlash,
    [switch]$CheckOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$sensorSketchDir = Join-Path $repoRoot 'firmware\esp32\MediCareAI'
$sensorSketch = Join-Path $sensorSketchDir 'MediCareAI.ino'
$sensorSecretsPath = Join-Path $sensorSketchDir 'DeviceSecrets.h'
$audioSketchDir = Join-Path $repoRoot 'firmware\esp32\YaraaniAudioNode'
$audioSketch = Join-Path $audioSketchDir 'YaraaniAudioNode.ino'
$audioSecretsPath = Join-Path $audioSketchDir 'AudioSecrets.h'

$lanWorkDir = Join-Path $env:LOCALAPPDATA ("MediCareAI\lan-" + $ServerIp)
$caPath = Join-Path $lanWorkDir 'ca.pem'
$caKeyPath = Join-Path $lanWorkDir 'ca.key'
$leafPath = Join-Path $lanWorkDir 'server.pem'
$leafKeyPath = Join-Path $lanWorkDir 'server.key'
$dbPath = Join-Path $lanWorkDir 'demo.db'
$flashStatePath = Join-Path $lanWorkDir 'esp32-flash-state.json'

$speechUrl = "http://127.0.0.1:$SpeechPort"
$speechPython = Join-Path $SpeechBaseDir '.venv\Scripts\python.exe'
$startSpeechScript = Join-Path $PSScriptRoot 'speech\start_speech_worker.ps1'
$httpsOrigin = "https://${ServerIp}:5443"

function Write-Step([int]$Num, [string]$Title) {
    Write-Host ""
    Write-Host ("[{0}/11] {1}" -f $Num, $Title) -ForegroundColor Cyan
}

function Write-Status([string]$Kind, [string]$Label, [string]$Detail) {
    $color = switch ($Kind) {
        'PASS' { 'Green' }
        'SKIP' { 'DarkGreen' }
        'WARN' { 'Yellow' }
        'FAIL' { 'Red' }
        default { 'Gray' }
    }
    Write-Host ("  [{0}] {1}: {2}" -f $Kind, $Label, $Detail) -ForegroundColor $color
}

function Test-TcpPortInUse([int]$Port) {
    try {
        if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { return $true }
    } catch {}
    return $false
}

function Decode-CppLiteral([string]$RawLiteral) {
    if ([string]::IsNullOrEmpty($RawLiteral)) { return '' }
    $trimmed = $RawLiteral.Trim()
    if ($trimmed.StartsWith('"') -and $trimmed.EndsWith('"') -and $trimmed.Length -ge 2) {
        $inner = $trimmed.Substring(1, $trimmed.Length - 2)
    } else {
        $inner = $trimmed
    }
    if ($inner -match '^(?:\\x[0-9A-Fa-f]{2})+$') {
        $matches = [regex]::Matches($inner, '\\x([0-9A-Fa-f]{2})')
        $bytes = New-Object byte[] $matches.Count
        for ($i = 0; $i -lt $matches.Count; $i++) {
            $bytes[$i] = [Convert]::ToByte($matches[$i].Groups[1].Value, 16)
        }
        return [System.Text.Encoding]::UTF8.GetString($bytes)
    }
    return $inner
}

function Extract-SecretMacroOrConst([string]$FilePath, [string]$Name) {
    if (-not (Test-Path -LiteralPath $FilePath)) { return $null }
    $content = Get-Content -Raw -LiteralPath $FilePath
    $m1 = [regex]::Match($content, ('(?m)^\s*static\s+const\s+char\s+' + [regex]::Escape($Name) + '\[\]\s*=\s*("[^"]*");'))
    if ($m1.Success) { return Decode-CppLiteral $m1.Groups[1].Value }
    $m2 = [regex]::Match($content, ('(?m)^\s*#define\s+' + [regex]::Escape($Name) + '\s+("[^"]*")'))
    if ($m2.Success) { return Decode-CppLiteral $m2.Groups[1].Value }
    return $null
}

function As-CppHexString([string]$Value) {
    $encoded = [System.Text.Encoding]::UTF8.GetBytes($Value) | ForEach-Object { '\x{0:X2}' -f $_ }
    return '"' + ($encoded -join '') + '"'
}

function Get-SketchSourceHash([string]$SketchDir, [string[]]$ExcludeFiles) {
    $files = Get-ChildItem -LiteralPath $SketchDir -File |
        Where-Object { ($_.Extension -in '.ino', '.h', '.cpp', '.c') -and ($_.Name -notin $ExcludeFiles) } |
        Sort-Object Name
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $sb = New-Object System.Text.StringBuilder
        foreach ($f in $files) {
            $fh = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
            [void]$sb.Append($f.Name).Append(':').Append($fh).Append("`n")
        }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($sb.ToString())
        return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Find-Esp32Toolchain {
    $arduinoCli = $null
    $cmd = Get-Command 'arduino-cli' -ErrorAction SilentlyContinue
    if ($cmd) { $arduinoCli = $cmd.Source }
    if (-not $arduinoCli) {
        foreach ($cand in @(
            'C:\Program Files\Arduino CLI\arduino-cli.exe',
            "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe",
            "$env:USERPROFILE\bin\arduino-cli.exe"
        )) {
            if (Test-Path -LiteralPath $cand) { $arduinoCli = $cand; break }
        }
    }

    $builder = 'C:\Program Files (x86)\Arduino\arduino-builder.exe'
    if (-not (Test-Path -LiteralPath $builder)) { $builder = $null }

    $packagesDir = Join-Path $env:LOCALAPPDATA 'Arduino15\packages'
    $esp32CoreDir = Join-Path $packagesDir 'esp32\hardware\esp32\2.0.17'
    $hasCore2017 = Test-Path -LiteralPath $esp32CoreDir
    $bootApp0 = Join-Path $esp32CoreDir 'tools\partitions\boot_app0.bin'
    $esptool = Get-ChildItem -Path (Join-Path $packagesDir 'esp32\tools\esptool_py') -Recurse -Filter 'esptool*.exe' -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty FullName

    $userLibs = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Arduino\libraries'
    $hasArduinoJson = Test-Path -LiteralPath (Join-Path $userLibs 'ArduinoJson')
    $hasMlx = Test-Path -LiteralPath (Join-Path $userLibs 'Adafruit_MLX90614_Library')
    $hasMax = Test-Path -LiteralPath (Join-Path $userLibs 'MAX30100lib')

    $mode = if ($arduinoCli -and $hasCore2017) {
        'arduino-cli'
    } elseif ($builder -and $esptool -and $hasCore2017) {
        'arduino-builder+esptool'
    } else {
        'missing'
    }

    return [pscustomobject]@{
        Mode = $mode
        ArduinoCli = $arduinoCli
        ArduinoBuilder = $builder
        Esptool = $esptool
        PackagesDir = $packagesDir
        Esp32CoreDir = $esp32CoreDir
        BootApp0 = $bootApp0
        UserLibs = $userLibs
        HasCore2017 = $hasCore2017
        HasArduinoJson = $hasArduinoJson
        HasMlx = $hasMlx
        HasMax = $hasMax
    }
}

function Get-SerialPortCatalog {
    $map = @{}
    try {
        $pnp = Get-CimInstance Win32_PnPEntity -Filter "Name LIKE '%(COM%'" -ErrorAction SilentlyContinue
        foreach ($item in $pnp) {
            if ($item.Name -match '\((COM\d+)\)') {
                $portName = $Matches[1].ToUpperInvariant()
                $map[$portName] = [pscustomobject]@{
                    Port = $portName
                    Name = $item.Name
                    DeviceID = $item.DeviceID
                    Status = $item.Status
                }
            }
        }
    } catch {}
    foreach ($p in [System.IO.Ports.SerialPort]::GetPortNames()) {
        $up = $p.ToUpperInvariant()
        if (-not $map.ContainsKey($up)) {
            $map[$up] = [pscustomobject]@{ Port = $up; Name = $up; DeviceID = 'unknown'; Status = 'OK' }
        }
    }
    return $map
}

function Parse-EsptoolProbeOutput([string]$RawOutput) {
    $chip = $null
    if (-not [string]::IsNullOrEmpty($RawOutput)) {
        # 1. Prefer the authoritative final "Chip is <model>" line reported by esptool.
        $chipIsMatches = [regex]::Matches($RawOutput, '(?m)^\s*Chip is\s+([^\r\n]+)')
        if ($chipIsMatches.Count -gt 0) {
            $chip = $chipIsMatches[$chipIsMatches.Count - 1].Groups[1].Value.Trim()
        } else {
            # 2. Fall back to the final confirmed "Detecting chip type..." line, ignoring retry notices.
            $detectMatches = [regex]::Matches($RawOutput, '(?m)^\s*Detecting chip type\.\.\.\s*([^\r\n]+)')
            for ($i = $detectMatches.Count - 1; $i -ge 0; $i--) {
                $candidate = $detectMatches[$i].Groups[1].Value.Trim()
                if ($candidate -and ($candidate -notmatch '(?i)unsupported detection protocol|switching|trying again|retrying|error|failed')) {
                    $chip = $candidate
                    break
                }
            }
        }
    }

    # Never assume ESP32 when no confirmed chip line is present.
    if ([string]::IsNullOrWhiteSpace($chip)) {
        $chip = 'unknown'
    }

    $mac = $null
    if (-not [string]::IsNullOrEmpty($RawOutput)) {
        $macMatches = [regex]::Matches($RawOutput, '(?m)^\s*MAC:\s*([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})\b')
        if ($macMatches.Count -gt 0) {
            $mac = $macMatches[$macMatches.Count - 1].Groups[1].Value.ToLowerInvariant()
        }
    }

    $isClassic = ($chip -match '^ESP32(?:$|[\s\-](?!S2|S3|C2|C3|C6|H2|P4))')
    $hasIdentity = $isClassic -and (-not [string]::IsNullOrWhiteSpace($mac))

    return [pscustomobject]@{
        Chip = $chip
        IsClassicEsp32 = $isClassic
        Mac = $mac
        HasConfirmedIdentity = $hasIdentity
    }
}

function Probe-Esp32Board([string]$Port, [string]$EsptoolPath) {
    if ([string]::IsNullOrWhiteSpace($EsptoolPath) -or -not (Test-Path -LiteralPath $EsptoolPath)) {
        return [pscustomobject]@{ Reachable = $false; Chip = 'unknown'; IsClassicEsp32 = $false; Mac = $null; HasConfirmedIdentity = $false; Detail = 'esptool.exe not found' }
    }
    try {
        # Use --after hard_reset so read-only probing never leaves a board stuck in bootloader mode.
        $out = (& $EsptoolPath --port $Port --baud 115200 --before default_reset --after hard_reset chip_id 2>&1) -join "`n"
        if ($LASTEXITCODE -ne 0) {
            return [pscustomobject]@{ Reachable = $false; Chip = 'unknown'; IsClassicEsp32 = $false; Mac = $null; HasConfirmedIdentity = $false; Detail = 'Board did not answer chip_id (check cable or BOOT button)' }
        }
        $parsed = Parse-EsptoolProbeOutput -RawOutput $out
        return [pscustomobject]@{
            Reachable = $true
            Chip = $parsed.Chip
            IsClassicEsp32 = $parsed.IsClassicEsp32
            Mac = $parsed.Mac
            HasConfirmedIdentity = $parsed.HasConfirmedIdentity
            Detail = "$($parsed.Chip) (MAC=$($parsed.Mac))"
        }
    } catch {
        return [pscustomobject]@{ Reachable = $false; Chip = 'unknown'; IsClassicEsp32 = $false; Mac = $null; HasConfirmedIdentity = $false; Detail = $_.Exception.Message }
    }
}

function Get-ObjProp($Obj, [string]$Name) {
    if ($null -eq $Obj) { return $null }
    if ($Obj -is [hashtable]) { return $(if ($Obj.ContainsKey($Name)) { $Obj[$Name] } else { $null }) }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -ne $prop) { return $prop.Value }
    return $null
}

function Load-FlashState([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return @{} }
    try {
        $obj = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
        $ht = @{}
        foreach ($prop in $obj.PSObject.Properties) { $ht[$prop.Name] = $prop.Value }
        return $ht
    } catch {
        return @{}
    }
}

function Save-FlashState([string]$Path, [hashtable]$State) {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $State | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $Path -Encoding utf8
}

function Invoke-BuildAndFlashEsp32 {
    param(
        [Parameter(Mandatory = $true)]$Toolchain,
        [Parameter(Mandatory = $true)][string]$SketchPath,
        [Parameter(Mandatory = $true)][string]$Port,
        [Parameter(Mandatory = $true)][string]$PartitionScheme,
        [Parameter(Mandatory = $true)][string]$BoardLabel
    )
    $fqbn = "esp32:esp32:esp32:PartitionScheme=$PartitionScheme"
    $sketchName = Split-Path -Leaf $SketchPath
    $buildDir = Join-Path $env:LOCALAPPDATA ("MediCareAI\esp32-build\" + [System.IO.Path]::GetFileNameWithoutExtension($sketchName))
    New-Item -ItemType Directory -Path $buildDir -Force | Out-Null

    Write-Host "  Building $BoardLabel ($fqbn)..." -ForegroundColor Cyan
    if ($Toolchain.Mode -eq 'arduino-cli') {
        & $Toolchain.ArduinoCli compile --fqbn $fqbn --output-dir $buildDir (Split-Path -Parent $SketchPath)
        if ($LASTEXITCODE -ne 0) { throw "Compilation failed for $BoardLabel." }
        Write-Host "  Uploading $BoardLabel to $Port..." -ForegroundColor Cyan
        & $Toolchain.ArduinoCli upload -p $Port --fqbn $fqbn --input-dir $buildDir (Split-Path -Parent $SketchPath)
        if ($LASTEXITCODE -ne 0) { throw "Upload failed for $BoardLabel on $Port." }
        return
    }

    if ($Toolchain.Mode -ne 'arduino-builder+esptool') {
        throw "No ESP32 compiler toolchain available (install arduino-cli or Arduino IDE with ESP32 Core 2.0.17)."
    }

    & $Toolchain.ArduinoBuilder `
        -compile `
        -hardware 'C:\Program Files (x86)\Arduino\hardware' `
        -hardware $Toolchain.PackagesDir `
        -tools 'C:\Program Files (x86)\Arduino\tools-builder' `
        -tools 'C:\Program Files (x86)\Arduino\hardware\tools\avr' `
        -tools $Toolchain.PackagesDir `
        -built-in-libraries 'C:\Program Files (x86)\Arduino\libraries' `
        -libraries $Toolchain.UserLibs `
        -fqbn $fqbn `
        -warnings 'default' `
        -build-path $buildDir `
        $SketchPath
    if ($LASTEXITCODE -ne 0) { throw "Compilation failed for $BoardLabel." }

    $bootloaderBin = Join-Path $buildDir ($sketchName + '.bootloader.bin')
    $partitionsBin = Join-Path $buildDir ($sketchName + '.partitions.bin')
    $appBin = Join-Path $buildDir ($sketchName + '.bin')
    foreach ($b in @($bootloaderBin, $partitionsBin, $Toolchain.BootApp0, $appBin)) {
        if (-not (Test-Path -LiteralPath $b)) { throw "Expected firmware binary missing: $b" }
    }

    Write-Host "  Uploading $BoardLabel to $Port via esptool (ESP32 Core 2.0.17)..." -ForegroundColor Cyan
    & $Toolchain.Esptool `
        --chip esp32 `
        --port $Port `
        --baud 921600 `
        --before default_reset `
        --after hard_reset `
        write_flash -z `
        --flash_mode dio `
        --flash_freq 80m `
        --flash_size 4MB `
        0x1000 $bootloaderBin `
        0x8000 $partitionsBin `
        0xe000 $Toolchain.BootApp0 `
        0x10000 $appBin
    if ($LASTEXITCODE -ne 0) { throw "Upload failed for $BoardLabel on $Port. Verify the board is on $Port and not open in Serial Monitor." }
}

function Get-SpeechHealth {
    try {
        Invoke-RestMethod -Uri "$speechUrl/health" -Method Get -TimeoutSec 3 -ErrorAction Stop
    } catch {
        return $null
    }
}

function Test-SpeechReady($Health) {
    if ($null -eq $Health) { return $false }
    $names = @($Health.PSObject.Properties.Name)
    if ('status' -notin $names -or 'stt' -notin $names -or 'tts' -notin $names) { return $false }
    return (
        $Health.status -eq 'ready' -and
        $Health.stt -like 'faster-whisper:*' -and
        $Health.tts -like 'silma-tts*'
    )
}

function Ensure-AudioSecretsFile {
    param(
        [Parameter(Mandatory = $true)][string]$DeviceId,
        [Parameter(Mandatory = $true)][string]$DeviceKey
    )
    if (Test-Path -LiteralPath $audioSecretsPath) { return $true }
    Push-Location $repoRoot
    try {
        git check-ignore -q -- 'firmware/esp32/YaraaniAudioNode/AudioSecrets.h'
        if ($LASTEXITCODE -ne 0) { throw 'AudioSecrets.h is not gitignored! Refusing to write credentials.' }
    } finally { Pop-Location }

    if (-not (Test-Path -LiteralPath $caPath)) { throw "Missing LAN CA certificate at $caPath." }
    $caText = (Get-Content -Raw -LiteralPath $caPath).Trim()
    if ($caText -notmatch '^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$' -or $caText.Contains('PRIVATE KEY')) {
        throw 'Invalid public CA certificate.'
    }

    # Reuse Wi-Fi SSID/Password in memory from existing DeviceSecrets.h (NEVER printed!) or prompt once.
    $ssid = Extract-SecretMacroOrConst -FilePath $sensorSecretsPath -Name 'WIFI_SSID'
    $wifiPass = Extract-SecretMacroOrConst -FilePath $sensorSecretsPath -Name 'WIFI_PASSWORD'
    $secWifi = $null
    try {
        if ([string]::IsNullOrWhiteSpace($ssid)) {
            $ssid = Read-Host 'Wi-Fi SSID for ESP32 #2 Audio Node'
            if ([string]::IsNullOrWhiteSpace($ssid)) { throw 'Wi-Fi SSID is required for AudioSecrets.h.' }
        }
        if ([string]::IsNullOrWhiteSpace($wifiPass)) {
            $secWifi = Read-Host 'Wi-Fi password for ESP32 #2 Audio Node (hidden)' -AsSecureString
            $wifiPass = [System.Net.NetworkCredential]::new('', $secWifi).Password
        }
        $lines = @(
            '#pragma once',
            '// Local Audio Node secrets (yaraani-audio-01). Gitignored — NEVER commit or share.',
            ('static const char WIFI_SSID[] = ' + (As-CppHexString $ssid) + ';'),
            ('static const char WIFI_PASSWORD[] = ' + (As-CppHexString $wifiPass) + ';'),
            ('static const char SERVER_HOST[] = ' + (As-CppHexString $ServerIp) + ';'),
            ('static const char STATION_ID_VALUE[] = ' + (As-CppHexString $StationId) + ';'),
            '#define STATION_ID STATION_ID_VALUE',
            ('static const char DEVICE_ID[] = ' + (As-CppHexString $DeviceId) + ';'),
            ('static const char DEVICE_KEY[] = ' + (As-CppHexString $DeviceKey) + ';'),
            ('static const char NTP_SERVER[] = ' + (As-CppHexString $NtpServer) + ';'),
            'static const char ROOT_CA[] = R"MEDCA(',
            $caText,
            ')MEDCA";'
        )
        [System.IO.File]::WriteAllLines($audioSecretsPath, $lines, [System.Text.UTF8Encoding]::new($false))
        Write-Status 'PASS' 'AudioSecrets.h' 'Created securely (gitignored; credentials not printed)'
        return $true
    } finally {
        $wifiPass = $null
        if ($null -ne $secWifi) { $secWifi.Dispose() }
    }
}

function Invoke-ApiCurlJson {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$CookieJar,
        [object]$Body = $null
    )
    $tls = @('--silent', '--show-error', '--ssl-revoke-best-effort', '--cacert', $caPath)
    $headers = @('-H', "Origin: $httpsOrigin", '-b', $CookieJar, '-c', $CookieJar, '-X', $Method)
    if ($null -ne $Body) {
        $json = $Body | ConvertTo-Json -Compress
        $raw = $json | & curl.exe @tls @headers -H 'Content-Type: application/json' --data-binary '@-' ($httpsOrigin + $Path)
    } else {
        $raw = & curl.exe @tls @headers ($httpsOrigin + $Path)
    }
    if ($LASTEXITCODE -ne 0) { return $null }
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    try { return ($raw | ConvertFrom-Json) } catch { return $null }
}

# ==============================================================================
# STEP 1: Verify Arduino CLI / ESP32 Core 2.0.17, .NET, LAN IP, Certificates & GPU
# ==============================================================================
Write-Step 1 'Verifying Arduino CLI, ESP32 Core 2.0.17, .NET, LAN network and GPU'

$fatalErrors = New-Object System.Collections.Generic.List[string]
$toolchain = Find-Esp32Toolchain

if ($toolchain.Mode -eq 'arduino-cli') {
    Write-Status 'PASS' 'Arduino CLI' "$($toolchain.ArduinoCli) + ESP32 Core 2.0.17"
} elseif ($toolchain.Mode -eq 'arduino-builder+esptool') {
    Write-Status 'WARN' 'Arduino CLI' 'arduino-cli not on PATH; using verified installed arduino-builder.exe + esptool.exe (Core 2.0.17)'
} else {
    Write-Status 'WARN' 'ESP32 Toolchain' 'ESP32 Core 2.0.17 / arduino-cli not found (first-time flashing unavailable until installed; wireless runtime unaffected)'
}
Write-Status $(if ($toolchain.HasArduinoJson) { 'PASS' } else { 'WARN' }) 'Libraries' "ArduinoJson=$($toolchain.HasArduinoJson) MLX90614=$($toolchain.HasMlx) MAX30100=$($toolchain.HasMax)"

$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if ($dotnet) {
    Write-Status 'PASS' '.NET SDK' ("v" + (& dotnet --version 2>$null | Select-Object -First 1))
} else {
    Write-Status 'FAIL' '.NET SDK' 'dotnet not found in PATH'
    $fatalErrors.Add('Missing .NET 10 SDK')
}

$parsedIp = $null
if (-not ([System.Net.IPAddress]::TryParse($ServerIp, [ref]$parsedIp) -and $parsedIp.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork)) {
    Write-Status 'FAIL' 'LAN IP' "Invalid IPv4: $ServerIp"
    $fatalErrors.Add("Invalid ServerIp: $ServerIp")
} elseif (-not (Get-NetIPAddress -AddressFamily IPv4 -IPAddress $ServerIp -ErrorAction SilentlyContinue)) {
    Write-Status 'WARN' 'LAN IP' "$ServerIp is not currently assigned to a local adapter (run ipconfig or set YARAANI_SERVER_IP)"
    if (-not $CheckOnly) { $fatalErrors.Add("LAN IP $ServerIp not assigned locally") }
} else {
    Write-Status 'PASS' 'LAN IP' "$ServerIp assigned locally (allowed CIDR $AllowedCidr)"
}

if ((Test-Path -LiteralPath $caPath) -and (Test-Path -LiteralPath $leafPath) -and (Test-Path -LiteralPath $leafKeyPath)) {
    Write-Status 'PASS' 'TLS Certs & DB' "Preserving existing LAN CA/TLS certs and SQLite DB in $lanWorkDir"
} else {
    Write-Status 'WARN' 'TLS Certs' "LAN certificate set not yet initialized in $lanWorkDir (will be created safely without overwriting existing files)"
}

if (Test-Path -LiteralPath $speechPython) {
    Write-Status 'PASS' 'Speech Env' "Verified venv at $SpeechBaseDir"
} else {
    Write-Status 'FAIL' 'Speech Env' "Missing local speech Python venv at $speechPython"
    $fatalErrors.Add("Missing Speech venv at $speechPython")
}

# Advisory GPU/VRAM inspection (STRICTLY read-only; NEVER kills Ollama or other external processes)
$nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nvidiaSmi) {
    $gpu = (& nvidia-smi --query-gpu=name,memory.used,memory.free,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
    if ($gpu) { Write-Status 'INFO' 'GPU VRAM' $gpu.Trim() }
    if (Get-Process -Name 'ollama*' -ErrorAction SilentlyContinue) {
        Write-Status 'WARN' 'GPU Contention' 'Ollama detected running (left untouched per policy; monitor VRAM if TTS slows down)'
    }
}

# ==============================================================================
# STEP 2: Verify Firmware & Secrets Safely (Zero Secret Printing, Preserves Existing)
# ==============================================================================
Write-Step 2 'Preparing Dual-ESP32 firmware and verifying secret isolation'

$sensorDeviceId = Extract-SecretMacroOrConst -FilePath $sensorSecretsPath -Name 'DEVICE_ID'
if ([string]::IsNullOrWhiteSpace($sensorDeviceId)) { $sensorDeviceId = 'yaraani-sensor-01' }

$hasSensorSecrets = Test-Path -LiteralPath $sensorSecretsPath
$hasAudioSecrets = Test-Path -LiteralPath $audioSecretsPath
$sensorHash = Get-SketchSourceHash -SketchDir $sensorSketchDir -ExcludeFiles @('DeviceSecrets.h')
$audioHash = Get-SketchSourceHash -SketchDir $audioSketchDir -ExcludeFiles @('AudioSecrets.h')
$flashState = Load-FlashState -Path $flashStatePath

Write-Status $(if ($hasSensorSecrets) { 'PASS' } else { 'WARN' }) 'ESP32 #1 Config' "DeviceSecrets.h exists=$hasSensorSecrets | DeviceId=$sensorDeviceId | SourceHash=$($sensorHash.Substring(0,12))"
Write-Status $(if ($hasAudioSecrets) { 'PASS' } else { 'INFO' }) 'ESP32 #2 Config' "AudioSecrets.h exists=$hasAudioSecrets | DeviceId=$AudioDeviceId | SourceHash=$($audioHash.Substring(0,12))"

$sensorRecordedHash = Get-ObjProp (Get-ObjProp $flashState 'sensor') 'sourceHash'
$audioRecordedHash = Get-ObjProp (Get-ObjProp $flashState 'audio') 'sourceHash'
$sensorRecordedMac = Get-ObjProp (Get-ObjProp $flashState 'sensor') 'mac'
$audioRecordedMac = Get-ObjProp (Get-ObjProp $flashState 'audio') 'mac'

$sensorAlreadyFlashed = (-not $Reflash) -and ($sensorRecordedHash -eq $sensorHash)
$audioAlreadyFlashed = (-not $Reflash) -and ($audioRecordedHash -eq $audioHash)
$sensorNeedsFlash = (-not $SkipFlash) -and (-not $sensorAlreadyFlashed)
$audioNeedsFlash = (-not $SkipFlash) -and (-not $audioAlreadyFlashed)

if ($sensorAlreadyFlashed) {
    Write-Status 'SKIP' 'ESP32 #1 Flash' "Already flashed with current firmware ($($sensorHash.Substring(0,12))) — skipping re-flash"
}
if ($audioAlreadyFlashed) {
    Write-Status 'SKIP' 'ESP32 #2 Flash' "Already flashed with current firmware ($($audioHash.Substring(0,12))) — skipping re-flash"
}

# ==============================================================================
# STEP 3 & 4: Verify COM5 / COM13 Board Identities & Wiring Compatibility
# ==============================================================================
Write-Step 3 "Checking USB serial ports ($SensorPort = Sensor Node, $AudioPort = Audio Node)"

$ports = Get-SerialPortCatalog
$sensorPortKey = $SensorPort.ToUpperInvariant()
$audioPortKey = $AudioPort.ToUpperInvariant()
$sensorPortPresent = $ports.ContainsKey($sensorPortKey)
$audioPortPresent = $ports.ContainsKey($audioPortKey)

Write-Status $(if ($sensorPortPresent) { 'PASS' } else { 'INFO' }) $sensorPortKey $(if ($sensorPortPresent) { $ports[$sensorPortKey].Name } else { 'Not connected via USB (OK if running wirelessly)' })
Write-Status $(if ($audioPortPresent) { 'PASS' } else { 'INFO' }) $audioPortKey $(if ($audioPortPresent) { $ports[$audioPortKey].Name } else { 'Not connected via USB (OK if running wirelessly)' })

if ($sensorPortKey -eq $audioPortKey) {
    $fatalErrors.Add("SensorPort ($sensorPortKey) and AudioPort ($audioPortKey) cannot be identical.")
}
$sensorProbe = $null
$audioProbe = $null
if ($sensorNeedsFlash -or $audioNeedsFlash) {
    if ($sensorNeedsFlash -and $sensorPortPresent) {
        $sensorProbe = Probe-Esp32Board -Port $sensorPortKey -EsptoolPath $toolchain.Esptool
        Write-Status $(if ($sensorProbe.Reachable -and $sensorProbe.HasConfirmedIdentity) { 'PASS' } else { 'WARN' }) "$sensorPortKey Probe" $sensorProbe.Detail
    }
    if ($audioNeedsFlash -and $audioPortPresent) {
        $audioProbe = Probe-Esp32Board -Port $audioPortKey -EsptoolPath $toolchain.Esptool
        Write-Status $(if ($audioProbe.Reachable -and $audioProbe.HasConfirmedIdentity) { 'PASS' } else { 'WARN' }) "$audioPortKey Probe" $audioProbe.Detail
    }
    if ($sensorProbe -and $audioProbe -and $sensorProbe.Reachable -and $audioProbe.Reachable -and $sensorProbe.Mac -and ($sensorProbe.Mac -eq $audioProbe.Mac)) {
        $fatalErrors.Add("Both $sensorPortKey and $audioPortKey reported identical MAC $($sensorProbe.Mac).")
    }
    if ($sensorRecordedMac -and $audioProbe -and $audioProbe.Mac -and ($audioProbe.Mac -eq $sensorRecordedMac)) {
        $fatalErrors.Add("SWAPPED CABLES DETECTED: $audioPortKey has Sensor Node's recorded MAC ($($audioProbe.Mac))! Swap cables before flashing.")
    }
    if ($audioRecordedMac -and $sensorProbe -and $sensorProbe.Mac -and ($sensorProbe.Mac -eq $audioRecordedMac)) {
        $fatalErrors.Add("SWAPPED CABLES DETECTED: $sensorPortKey has Audio Node's recorded MAC ($($sensorProbe.Mac))! Swap cables before flashing.")
    }
}

Write-Step 4 'Hardware Wiring & Electrical Safety Compatibility Review'
Write-Host '  +-----------------------------------------------------------------------------+' -ForegroundColor DarkCyan
Write-Host ("  | ESP32 #1 Sensor Node ({0}, min_spiffs, {1})                           " -f $sensorPortKey, $sensorDeviceId) -ForegroundColor DarkCyan
Write-Host '  |   I2C SDA=21, SCL=22 (MLX90614 + MAX30100) | HW-511=GPIO27 (preserved)      |' -ForegroundColor DarkCyan
Write-Host '  |   LEDs: Red=18, Yellow=19, Blue=23 | Active Buzzer=GPIO25                   |' -ForegroundColor DarkCyan
Write-Host '  |   HC-SR04: TRIG=GPIO32 | ECHO=GPIO35 via 5V->3.3V divider (1k+2k ohm!)      |' -ForegroundColor Yellow
Write-Host '  |   BLE Scale: IF_B2A (kg-only, NVS bound)                                    |' -ForegroundColor DarkCyan
Write-Host '  +-----------------------------------------------------------------------------+' -ForegroundColor DarkCyan
Write-Host ("  | ESP32 #2 Audio Node  ({0}, default 4MB, {1})                         " -f $audioPortKey, $AudioDeviceId) -ForegroundColor DarkCyan
Write-Host '  |   Hybrid Audio: Phone/Laptop Mic (Browser WSS) + LM386 Robot Speaker        |' -ForegroundColor DarkCyan
Write-Host '  |   MAX4466 Mic : Deferred (GPIO34 excluded while Hybrid Audio is active)     |' -ForegroundColor DarkCyan
Write-Host '  |   LM386 Amp   : Audio IN=GPIO26 (SAFE bench_limited MAX_DAC=16 by default)  |' -ForegroundColor Yellow
Write-Host '  |   Audio LEDs  : GPIO18 (25kHz PWM, dual parallel w/ individual resistors)   |' -ForegroundColor DarkCyan
Write-Host '  +-----------------------------------------------------------------------------+' -ForegroundColor DarkCyan

if ($fatalErrors.Count -gt 0) {
    throw ("Pre-flight failed: " + ($fatalErrors -join '; '))
}

if ($CheckOnly) {
    Write-Host ""
    Write-Host "CheckOnly completed cleanly (errors=0). No boards flashed and no services started." -ForegroundColor Green
    exit 0
}

# ==============================================================================
# STEP 5 & 6: One-Time User-Confirmed Build & Flash (Never Re-Flashes Every Run!)
# ==============================================================================
Write-Step 5 'One-Time ESP32 Firmware Provisioning (skipped automatically once flashed)'

$flashApprovedByUser = $false
$canFlashSensorNow = $sensorNeedsFlash -and $hasSensorSecrets -and $sensorPortPresent -and ($toolchain.Mode -ne 'missing')
$willProvisionAndFlashAudio = $audioNeedsFlash -and $audioPortPresent -and ($toolchain.Mode -ne 'missing')

if ($canFlashSensorNow -or $willProvisionAndFlashAudio) {
    Write-Host "  First-time (or updated) firmware flash is available for:" -ForegroundColor Yellow
    if ($canFlashSensorNow) { Write-Host "    - ESP32 #1 Sensor Node -> $sensorPortKey ($sensorDeviceId, min_spiffs)" -ForegroundColor Yellow }
    if ($willProvisionAndFlashAudio) { Write-Host "    - ESP32 #2 Audio Node  -> $audioPortKey ($AudioDeviceId, default 4MB)" -ForegroundColor Yellow }
    $ans = Read-Host '  Confirm wiring matches the table above and flash now? [Y/N] (N = skip flashing and start services)'
    if ($ans -match '^(y|yes)$') {
        $flashApprovedByUser = $true
    } else {
        Write-Status 'SKIP' 'Firmware Flash' 'Skipped by user; continuing to start Yaraani services.'
    }
} else {
    Write-Status 'SKIP' 'Firmware Flash' 'Both boards already up-to-date or not attached via USB; no re-flash performed.'
}

if ($flashApprovedByUser -and $canFlashSensorNow) {
    if ($null -eq $sensorProbe -or -not $sensorProbe.Reachable -or -not $sensorProbe.HasConfirmedIdentity) {
        $probeDetail = if ($sensorProbe) { $sensorProbe.Detail } else { 'no probe result' }
        throw "Refusing to flash $sensorPortKey because chip/MAC probe failed or is not ESP32 Classic ($probeDetail)."
    }
    Invoke-BuildAndFlashEsp32 -Toolchain $toolchain -SketchPath $sensorSketch -Port $sensorPortKey -PartitionScheme 'min_spiffs' -BoardLabel 'ESP32 #1 Sensor Node'
    $flashState['sensor'] = @{
        deviceId = $sensorDeviceId
        port = $sensorPortKey
        mac = $sensorProbe.Mac
        sourceHash = $sensorHash
        flashedAtUtc = [DateTimeOffset]::UtcNow.ToString('O')
    }
    Save-FlashState -Path $flashStatePath -State $flashState
    Write-Status 'PASS' 'ESP32 #1 Flash' "Flashed $sensorDeviceId on $sensorPortKey and recorded flash state (will not re-flash on next launch)"
}

if ($flashApprovedByUser -and $willProvisionAndFlashAudio -and $hasAudioSecrets) {
    if ($null -eq $audioProbe -or -not $audioProbe.Reachable -or -not $audioProbe.HasConfirmedIdentity) {
        $probeDetail = if ($audioProbe) { $audioProbe.Detail } else { 'no probe result' }
        throw "Refusing to flash $audioPortKey because chip/MAC probe failed or is not ESP32 Classic ($probeDetail)."
    }
    Invoke-BuildAndFlashEsp32 -Toolchain $toolchain -SketchPath $audioSketch -Port $audioPortKey -PartitionScheme 'default' -BoardLabel 'ESP32 #2 Audio Node'
    $flashState['audio'] = @{
        deviceId = $AudioDeviceId
        port = $audioPortKey
        mac = $audioProbe.Mac
        sourceHash = $audioHash
        flashedAtUtc = [DateTimeOffset]::UtcNow.ToString('O')
    }
    Save-FlashState -Path $flashStatePath -State $flashState
    $willProvisionAndFlashAudio = $false
    Write-Status 'PASS' 'ESP32 #2 Flash' "Flashed $AudioDeviceId on $audioPortKey and recorded flash state (will not re-flash on next launch)"
}

Write-Step 6 'Flash state verified — proceeding to runtime services without redundant re-flashing'

# ==============================================================================
# STEP 7 & 8: Start/Reuse Faster-Whisper + SILMA & Wait Strictly for /health
# ==============================================================================
Write-Step 7 'Starting or reusing Local Speech Worker (Faster-Whisper + SILMA)'

$speechProcess = $null
$speechHealth = Get-SpeechHealth
if (Test-SpeechReady $speechHealth) {
    Write-Status 'PASS' 'Speech Worker' "Already ready ($($speechHealth.stt) | $($speechHealth.tts) | $($speechHealth.device)) — reusing without duplicate"
} else {
    if (Test-TcpPortInUse -Port $SpeechPort) {
        Write-Status 'INFO' 'Speech Worker' "Port $SpeechPort already listening; waiting for existing worker (no duplicate started)"
    } else {
        $workerArgs = @(
            '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass',
            '-File', ('"{0}"' -f $startSpeechScript),
            '-BaseDir', ('"{0}"' -f $SpeechBaseDir),
            '-Port', "$SpeechPort",
            '-TtsEngine', 'silma'
        )
        $speechProcess = Start-Process -FilePath 'powershell.exe' -ArgumentList $workerArgs -WorkingDirectory $repoRoot -PassThru
        Write-Status 'INFO' 'Speech Worker' "Started dedicated speech console (PID=$($speechProcess.Id))"
    }

    Write-Step 8 "Waiting for /health to confirm BOTH Faster-Whisper and SILMA (timeout ${SpeechReadyTimeoutSeconds}s)"
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt $SpeechReadyTimeoutSeconds) {
        if ($null -ne $speechProcess) {
            $speechProcess.Refresh()
            if ($speechProcess.HasExited) {
                throw "Speech Worker exited prematurely (code $($speechProcess.ExitCode)). Backend NOT started."
            }
        }
        $speechHealth = Get-SpeechHealth
        if (Test-SpeechReady $speechHealth) { break }
        if ($null -ne $speechHealth -and $speechHealth.status -eq 'ready' -and $speechHealth.tts -notlike 'silma-tts*') {
            throw "Speech Worker became ready WITHOUT SILMA ($($speechHealth.tts)). Backend NOT started."
        }
        Start-Sleep -Seconds 2
    }
    if (-not (Test-SpeechReady $speechHealth)) {
        throw "Speech Worker did not become ready with Faster-Whisper + SILMA within ${SpeechReadyTimeoutSeconds}s. Backend NOT started."
    }
    Write-Status 'PASS' 'Speech Ready' "$($speechHealth.stt) | $($speechHealth.tts) | $($speechHealth.device)"
}

# ==============================================================================
# STEP 9: Start ASP.NET Core Backend & MQTT TLS 8883 (No Duplicates, Secrets in Memory)
# ==============================================================================
Write-Step 9 "Starting Yaraani Backend (HTTPS $ServerIp`:5443) and MQTT TLS (8883)"

$backendAlreadyRunning = Test-TcpPortInUse -Port 5443
if ($backendAlreadyRunning) {
    Write-Status 'INFO' 'Backend' 'Port 5443 is already listening; reusing running Backend without starting a duplicate.'
} elseif (Test-TcpPortInUse -Port 8883) {
    throw 'Port 8883 (MQTT TLS) is occupied by another process while 5443 is closed. Resolve the port conflict before retrying.'
}

$groqSecret = $null
$adminSecret = $null
$plainAdmin = $null
$envNames = @(
    'GROQ_API_KEY', 'MEDICARE_AI_PROVIDER', 'MEDICARE_GROQ_MODEL', 'MEDICARE_GROQ_SPEECH_ENABLED',
    'MEDICARE_SPEECH_WORKER_URL', 'MEDICARE_NETWORK_MODE', 'MEDICARE_LAN_ALLOWED_CIDRS',
    'MEDICARE_LAN_BIND_IP', 'MEDICARE_TLS_CERT_PATH', 'MEDICARE_TLS_KEY_PATH',
    'MEDICARE_MQTT_ENABLED', 'MEDICARE_MQTT_TLS_ENABLED', 'MEDICARE_MQTT_TLS_PORT',
    'MEDICARE_ADMIN_KEY', 'MEDICARE_ADMIN_USERNAME', 'MEDICARE_ADMIN_PASSWORD', 'MEDICARE_DB_PATH'
)
$prevEnv = @{}
foreach ($n in $envNames) { $prevEnv[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }

$cookieJar = [IO.Path]::GetTempFileName()
$loggedInForCheck = $false
try {
    if (-not $backendAlreadyRunning) {
        if (-not (Test-Path -LiteralPath $caPath) -or -not (Test-Path -LiteralPath $leafPath) -or -not (Test-Path -LiteralPath $leafKeyPath)) {
            throw "LAN certificates missing in $lanWorkDir. Run scripts\start_lan_demo.ps1 once or generate the local CA/server certificates first."
        }
        if ($AiProvider -eq 'Groq' -and [string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)) {
            $groqSecret = Read-Host '  Enter GROQ_API_KEY (hidden; kept in memory only)' -AsSecureString
            $env:GROQ_API_KEY = [System.Net.NetworkCredential]::new('', $groqSecret).Password
            if ([string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)) { throw 'GROQ_API_KEY is empty. Backend NOT started.' }
        }
        if ([string]::IsNullOrWhiteSpace($env:MEDICARE_ADMIN_PASSWORD)) {
            $adminSecret = Read-Host '  Enter Yaraani admin web password (min 12 chars, hidden)' -AsSecureString
            $plainAdmin = [System.Net.NetworkCredential]::new('', $adminSecret).Password
        } else {
            $plainAdmin = $env:MEDICARE_ADMIN_PASSWORD
        }
        if ($plainAdmin.Length -lt 12) { throw 'Admin password must contain at least 12 characters.' }

        $env:MEDICARE_AI_PROVIDER = $AiProvider
        $env:MEDICARE_GROQ_MODEL = $GroqModel
        $env:MEDICARE_GROQ_SPEECH_ENABLED = 'false'
        $env:MEDICARE_SPEECH_WORKER_URL = $speechUrl
        $env:MEDICARE_NETWORK_MODE = 'lan-demo'
        $env:MEDICARE_LAN_ALLOWED_CIDRS = $AllowedCidr
        $env:MEDICARE_LAN_BIND_IP = $ServerIp
        $env:MEDICARE_TLS_CERT_PATH = $leafPath
        $env:MEDICARE_TLS_KEY_PATH = $leafKeyPath
        $env:MEDICARE_MQTT_ENABLED = 'true'
        $env:MEDICARE_MQTT_TLS_ENABLED = 'true'
        $env:MEDICARE_MQTT_TLS_PORT = '8883'
        $env:MEDICARE_ADMIN_KEY = ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
        $env:MEDICARE_ADMIN_USERNAME = 'admin'
        $env:MEDICARE_ADMIN_PASSWORD = $plainAdmin
        $env:MEDICARE_DB_PATH = $dbPath

        $releaseExe = Join-Path $repoRoot 'src\MediCareAI.Api\bin\Release\net10.0\MediCareAI.Api.exe'
        $releaseDll = Join-Path $repoRoot 'src\MediCareAI.Api\bin\Release\net10.0\MediCareAI.Api.dll'
        $escapeSingle = { param([string]$s) $s.Replace("'", "''") }
        $safeOrigin = & $escapeSingle $httpsOrigin
        $backendCmd = if (Test-Path -LiteralPath $releaseExe) {
            "& '$(& $escapeSingle $releaseExe)' --urls '$safeOrigin'"
        } elseif (Test-Path -LiteralPath $releaseDll) {
            "dotnet '$(& $escapeSingle $releaseDll)' --urls '$safeOrigin'"
        } else {
            "dotnet run --no-launch-profile --project src/MediCareAI.Api -- --urls '$safeOrigin'"
        }
        # Use UTF-16LE Base64 -EncodedCommand so paths with spaces (e.g. "D:\IoT Project\...") never break Start-Process quoting.
        $encodedBackendCmd = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($backendCmd))
        $backendProc = Start-Process -FilePath 'powershell.exe' `
            -ArgumentList @('-NoExit', '-NoProfile', '-EncodedCommand', $encodedBackendCmd) `
            -WorkingDirectory $repoRoot -PassThru
        Write-Status 'INFO' 'Backend' "Started dedicated Backend + MQTT TLS console (PID=$($backendProc.Id))"

        # Immediately clear secrets from parent process environment after child inherited them
        foreach ($n in $envNames) { [Environment]::SetEnvironmentVariable($n, $prevEnv[$n], 'Process') }
    } else {
        if ([string]::IsNullOrWhiteSpace($env:MEDICARE_ADMIN_PASSWORD)) {
            $adminSecret = Read-Host '  Enter running Yaraani admin password to verify devices (or press Enter to skip live API check)' -AsSecureString
            $plainAdmin = [System.Net.NetworkCredential]::new('', $adminSecret).Password
        } else {
            $plainAdmin = $env:MEDICARE_ADMIN_PASSWORD
        }
    }

    # Wait for Backend /health with strict CA verification (never disables TLS verification!)
    $healthReady = $false
    $beClock = [System.Diagnostics.Stopwatch]::StartNew()
    while ($beClock.Elapsed.TotalSeconds -lt 60) {
        $hOut = & curl.exe --silent --fail --ssl-revoke-best-effort --cacert $caPath "$httpsOrigin/health" 2>$null
        if ($LASTEXITCODE -eq 0 -and $hOut -like '*"ready"*') {
            $healthReady = $true
            break
        }
        Start-Sleep -Seconds 2
    }
    if (-not $healthReady) {
        throw "Backend did not respond ready on $httpsOrigin/health within 60s. Check the Backend console window."
    }
    Write-Status 'PASS' 'Backend & MQTT' "Healthy at $httpsOrigin (HTTPS + WSS + MQTT TLS 8883)"

    # ==============================================================================
    # STEP 10: Open Yaraani Web UI Automatically
    # ==============================================================================
    Write-Step 10 "Opening Yaraani Web UI ($httpsOrigin)"
    if ($env:YARAANI_NO_BROWSER -eq '1') {
        Write-Status 'SKIP' 'Web UI' "Skipped auto-opening browser (YARAANI_NO_BROWSER=1); UI ready at $httpsOrigin"
    } else {
        Start-Process $httpsOrigin
        Write-Status 'PASS' 'Web UI' "Launched default browser at $httpsOrigin"
    }

    # ==============================================================================
    # STEP 11: Auto-Provision Audio Node (First Setup Only) & Verify Dual-ESP32 Live
    # ==============================================================================
    Write-Step 11 'Verifying Dual-ESP32 wireless connection, sensors, BLE scale, mic and speaker'

    if (-not [string]::IsNullOrWhiteSpace($plainAdmin)) {
        $loginRes = Invoke-ApiCurlJson -Method 'POST' -Path '/api/v1/auth/login' -CookieJar $cookieJar -Body @{
            username = 'admin'
            password = $plainAdmin
        }
        if ($loginRes -and $loginRes.authenticated -eq $true) {
            $loggedInForCheck = $true

            # If AudioSecrets.h is missing on first setup, register yaraani-audio-01 (or reuse local device JSON) and create it safely!
            if (-not $hasAudioSecrets) {
                $audioDevFile = Join-Path $lanWorkDir ("device-" + $AudioDeviceId + '.json')
                $audioKey = $null
                if (Test-Path -LiteralPath $audioDevFile) {
                    $saved = Get-Content -Raw -LiteralPath $audioDevFile | ConvertFrom-Json
                    $audioKey = $saved.deviceKey
                } else {
                    $regRes = Invoke-ApiCurlJson -Method 'POST' -Path '/api/v1/devices' -CookieJar $cookieJar -Body @{ deviceId = $AudioDeviceId }
                    if ($regRes -and $regRes.deviceKey) {
                        $audioKey = $regRes.deviceKey
                        $regPayload = @{ deviceId = $AudioDeviceId; deviceKey = $audioKey } | ConvertTo-Json -Compress
                        [System.IO.File]::WriteAllText($audioDevFile, $regPayload, [System.Text.UTF8Encoding]::new($false))
                        Write-Status 'PASS' 'Audio Node Registration' "Registered $AudioDeviceId privately in $audioDevFile"
                    } else {
                        Write-Status 'WARN' 'Audio Node Registration' "$AudioDeviceId may already be registered without local JSON; create AudioSecrets.h once if needed."
                    }
                }
                if (-not [string]::IsNullOrWhiteSpace($audioKey)) {
                    $hasAudioSecrets = Ensure-AudioSecretsFile -DeviceId $AudioDeviceId -DeviceKey $audioKey
                }
            }

            # If user already confirmed first-time flash in Step 5 and AudioSecrets.h was just created, flash ESP32 #2 now!
            if ($flashApprovedByUser -and $willProvisionAndFlashAudio -and $hasAudioSecrets) {
                if ($null -eq $audioProbe -or -not $audioProbe.Reachable -or -not $audioProbe.HasConfirmedIdentity) {
                    $probeDetail = if ($audioProbe) { $audioProbe.Detail } else { 'no probe result' }
                    Write-Status 'WARN' 'ESP32 #2 Flash' "Skipped: $audioPortKey chip/MAC probe failed or is not ESP32 Classic ($probeDetail)"
                } else {
                    Invoke-BuildAndFlashEsp32 -Toolchain $toolchain -SketchPath $audioSketch -Port $audioPortKey -PartitionScheme 'default' -BoardLabel 'ESP32 #2 Audio Node'
                    $flashState['audio'] = @{
                        deviceId = $AudioDeviceId
                        port = $audioPortKey
                        mac = if ($audioProbe) { $audioProbe.Mac } else { $null }
                        sourceHash = $audioHash
                        flashedAtUtc = [DateTimeOffset]::UtcNow.ToString('O')
                    }
                    Save-FlashState -Path $flashStatePath -State $flashState
                    Write-Status 'PASS' 'ESP32 #2 Flash' "Flashed $AudioDeviceId on $audioPortKey and recorded flash state"
                }
            }

            # Poll devices & stations wirelessly up to DeviceConnectTimeoutSeconds
            $pollSw = [System.Diagnostics.Stopwatch]::StartNew()
            $bothOnline = $false
            $lastSensor = $null
            $lastAudio = $null
            $lastStation = $null
            Write-Host "  Waiting up to ${DeviceConnectTimeoutSeconds}s for ESP32 #1 ($sensorDeviceId) & ESP32 #2 ($AudioDeviceId)..." -ForegroundColor Cyan
            while ($pollSw.Elapsed.TotalSeconds -lt $DeviceConnectTimeoutSeconds) {
                $devs = @(Invoke-ApiCurlJson -Method 'GET' -Path '/api/v1/devices' -CookieJar $cookieJar)
                $stns = @(Invoke-ApiCurlJson -Method 'GET' -Path '/api/v1/stations' -CookieJar $cookieJar)
                $lastSensor = $devs | Where-Object { $_.deviceId -eq $sensorDeviceId -or $_.nodeRole -eq 'sensor' } | Select-Object -First 1
                $lastAudio = $devs | Where-Object { $_.deviceId -eq $AudioDeviceId -or $_.nodeRole -eq 'audio' } | Select-Object -First 1
                $lastStation = $stns | Select-Object -First 1
                $sOnline = ($null -ne $lastSensor) -and $lastSensor.active -and ($lastSensor.connectionStatus -eq 'online')
                $aOnline = ($null -ne $lastStation) -and $lastStation.audioNodeSocketConnected -and ($null -ne $lastAudio) -and $lastAudio.active -and ($lastAudio.connectionStatus -eq 'online')
                if ($sOnline -and $aOnline) {
                    $bothOnline = $true
                    break
                }
                Start-Sleep -Seconds 3
            }

            if ($null -ne $lastSensor) {
                $sd = $lastSensor.diagnostics
                $sOn = $lastSensor.active -and ($lastSensor.connectionStatus -eq 'online')
                Write-Status $(if ($sOn) { 'PASS' } else { 'WARN' }) "ESP32 #1 ($($lastSensor.deviceId))" `
                    "status=$($lastSensor.connectionStatus) | MLX=$($sd.mlxReady) | MAX30100=$($sd.maxReady) | HC-SR04=$($sd.distanceReady) | Scale=$($lastSensor.scaleConnected) ($($lastSensor.scaleProtocol)) | Heap=$($sd.freeHeapBytes) | maxPulseGap=$($sd.maxPulseGapMs)ms"
            } else {
                Write-Status 'WARN' "ESP32 #1 ($sensorDeviceId)" 'Not seen yet on Wi-Fi (power on board and verify Wi-Fi/TLS logs)'
            }

            if ($null -ne $lastAudio) {
                $ad = $lastAudio.diagnostics
                $aWs = ($null -ne $lastStation) -and $lastStation.audioNodeSocketConnected
                $aOwner = if ($null -ne $lastStation -and $lastStation.activeAudioOwner) { $lastStation.activeAudioOwner } else { 'web_client' }
                $micSummary = if ($aOwner -eq 'hybrid') { 'browser(hybrid)' } else { "$($ad.micReady)" }
                $aOn = $aWs -or ($lastAudio.active -and ($lastAudio.connectionStatus -eq 'online'))
                Write-Status $(if ($aOn) { 'PASS' } else { 'WARN' }) "ESP32 #2 ($($lastAudio.deviceId))" `
                    "status=$($lastAudio.connectionStatus) | WSS=$aWs | AudioOwner=$aOwner | Mic=$micSummary | Speaker=$($ad.speakerReady) | Safety=$($ad.audioOutputSafetyMode) | Rate=$($ad.sampleRateHz)Hz | Heap=$($ad.freeHeapBytes)"
            } else {
                Write-Status 'INFO' "ESP32 #2 ($AudioDeviceId)" 'Not connected yet — browser microphone/speaker fallback remains active automatically.'
            }

            if ($bothOnline) {
                Write-Host ""
                Write-Host "  ALL READY: Speech Worker + Backend + MQTT TLS + ESP32 #1 + ESP32 #2 are ONLINE!" -ForegroundColor Green
            } else {
                Write-Host ""
                Write-Host "  Yaraani is running at $httpsOrigin (bind station in Settings once both boards connect; browser voice fallback works immediately)." -ForegroundColor Yellow
            }
        } else {
            Write-Status 'WARN' 'Live Device Check' 'Could not authenticate for live device check; inspect status directly in Yaraani Settings -> Diagnostics.'
        }
    }
} finally {
    if ($loggedInForCheck) {
        Invoke-ApiCurlJson -Method 'POST' -Path '/api/v1/auth/logout' -CookieJar $cookieJar | Out-Null
    }
    Remove-Item -LiteralPath $cookieJar -Force -ErrorAction SilentlyContinue
    foreach ($n in $envNames) { [Environment]::SetEnvironmentVariable($n, $prevEnv[$n], 'Process') }
    $plainAdmin = $null
    if ($null -ne $groqSecret) { $groqSecret.Dispose() }
    if ($null -ne $adminSecret) { $adminSecret.Dispose() }
}
