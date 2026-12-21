param(
    [Parameter(Mandatory = $true)][string]$ServerIp,
    [string]$DeviceId = 'esp32-medical-demo',
    [string]$NtpServer = 'pool.ntp.org'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($DeviceId -notmatch '^[A-Za-z0-9_-]{1,64}$') { throw 'Invalid device ID.' }
$parsed = [System.Net.IPAddress]::Parse($ServerIp)
if ($parsed.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { throw 'Expected IPv4.' }
$work = Join-Path $env:LOCALAPPDATA ("MediCareAI\lan-" + $parsed.ToString())
$caPath = Join-Path $work 'ca.pem'
$devicePath = Join-Path $work ("device-" + $DeviceId + '.json')
if (-not (Test-Path -LiteralPath $caPath) -or -not (Test-Path -LiteralPath $devicePath)) {
    throw 'Register the device and prepare the LAN certificates first.'
}
$device = Get-Content -Raw -LiteralPath $devicePath | ConvertFrom-Json
if ($device.deviceId -ne $DeviceId -or [string]::IsNullOrWhiteSpace($device.deviceKey)) { throw 'Invalid local device record.' }
$ca = (Get-Content -Raw -LiteralPath $caPath).Trim()
if ($ca -notmatch '^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$' -or $ca.Contains('PRIVATE KEY')) {
    throw 'Invalid public CA certificate.'
}
$repo = Split-Path -Parent $PSScriptRoot
$relative = 'firmware/esp32/MediCareAI/DeviceSecrets.h'
Push-Location $repo
try {
    git check-ignore -q -- $relative
    if ($LASTEXITCODE -ne 0) { throw 'Secret header is not ignored by Git. Stop and update the repository.' }
    $tracked = @(git ls-files -- $relative)
    if ($tracked.Count -gt 0) { throw 'Secret header is tracked. Stop.' }
    $file = Join-Path $repo $relative
    if (Test-Path -LiteralPath $file) { throw "Local config already exists: $file. Do not overwrite automatically." }
    $ssid = Read-Host 'Wi-Fi network name (exact SSID)'
    if ([string]::IsNullOrWhiteSpace($ssid)) { throw 'SSID required.' }
    $password = Read-Host 'Wi-Fi password' -AsSecureString
    try {
        $plain = [System.Net.NetworkCredential]::new('', $password).Password
        function AsCppString([string]$value) {
            $encoded = [System.Text.Encoding]::UTF8.GetBytes($value) | ForEach-Object { '\x{0:X2}' -f $_ }
            return '"' + ($encoded -join '') + '"'
        }
        $lines = @(
            '#pragma once',
            '// Local secrets. Never commit or share.',
            ('static const char WIFI_SSID[] = ' + (AsCppString $ssid) + ';'),
            ('static const char WIFI_PASSWORD[] = ' + (AsCppString $plain) + ';'),
            ('static const char SERVER_HOST[] = ' + (AsCppString $ServerIp) + ';'),
            ('static const char DEVICE_ID[] = ' + (AsCppString $DeviceId) + ';'),
            ('static const char DEVICE_KEY[] = ' + (AsCppString $device.deviceKey) + ';'),
            ('static const char NTP_SERVER[] = ' + (AsCppString $NtpServer) + ';'),
            'static const char ROOT_CA[] = R"MEDCA(',
            $ca,
            ')MEDCA";'
        )
        [System.IO.File]::WriteAllLines($file, $lines, [System.Text.UTF8Encoding]::new($false))
        Write-Host "Local ESP32 config created: $file"
        Write-Host 'Credentials not printed. Keep this file local.'
    } finally { $plain = $null; $password.Dispose() }
} finally { Pop-Location }
