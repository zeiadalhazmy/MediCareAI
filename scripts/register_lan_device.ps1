param(
    [Parameter(Mandatory = $true)][string]$ServerIp,
    [string]$DeviceId = 'esp32-medical-demo'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($DeviceId -notmatch '^[A-Za-z0-9_-]{1,64}$') { throw 'Invalid device ID.' }
$parsed = [System.Net.IPAddress]::Parse($ServerIp)
if ($parsed.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { throw 'Expected IPv4.' }
$work = Join-Path $env:LOCALAPPDATA ("MediCareAI\lan-" + $parsed.ToString())
$ca = Join-Path $work 'ca.pem'
$file = Join-Path $work ("device-" + $DeviceId + '.json')
if (-not (Test-Path -LiteralPath $ca)) { throw 'Run the LAN startup script first.' }
if (Test-Path -LiteralPath $file) { throw "Local device credentials already exist at $file. Do not register again." }
$origin = "https://${ServerIp}:5443"
$jar = [IO.Path]::GetTempFileName()
$oldEncoding = $OutputEncoding
$password = $null
$authenticated = $false
try {
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $password = Read-Host 'Admin web password' -AsSecureString
    $login = @{
        username = 'admin'
        password = [System.Net.NetworkCredential]::new('', $password).Password
    } | ConvertTo-Json -Compress
    $tls = @('--silent', '--show-error', '--fail', '--ssl-revoke-best-effort', '--cacert', $ca)
    $headers = @('-H', 'Content-Type: application/json', '-H', "Origin: $origin")
    $loginResult = $login | & curl.exe @tls @headers -c $jar --data-binary '@-' "$origin/api/v1/auth/login"
    $login = $null
    if ($LASTEXITCODE -ne 0) { throw 'Login failed. Check password and server.' }
    $actor = $loginResult | ConvertFrom-Json
    if ($actor.authenticated -ne $true -or $actor.role -ne 'admin') { throw 'Admin authentication required.' }
    $authenticated = $true

    $registration = @{ deviceId = $DeviceId } | ConvertTo-Json -Compress
    $response = $registration | & curl.exe @tls @headers -b $jar --data-binary '@-' "$origin/api/v1/devices"
    if ($LASTEXITCODE -ne 0) { throw 'Registration failed. If the device already exists, do not revoke or overwrite it automatically.' }
    $result = $response | ConvertFrom-Json
    if ($result.deviceId -ne $DeviceId -or [string]::IsNullOrWhiteSpace($result.deviceKey)) { throw 'Unexpected registration response.' }
    $payload = @{ deviceId = $result.deviceId; deviceKey = $result.deviceKey } | ConvertTo-Json -Compress
    # CreateNew avoids overwriting existing credentials.
    $stream = [System.IO.File]::Open($file, [System.IO.FileMode]::CreateNew)
    try {
        $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($payload)
        $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
    Write-Host "Registered: $DeviceId"
    Write-Host "Device credentials saved privately: $file"
    Write-Host 'Do not share this file or commit it to Git.'
} finally {
    if ($authenticated) {
        & curl.exe @tls -H "Origin: $origin" -b $jar -X POST "$origin/api/v1/auth/logout" | Out-Null
    }
    Remove-Item -LiteralPath $jar -Force -ErrorAction SilentlyContinue
    if ($password) { $password.Dispose() }
    $OutputEncoding = $oldEncoding
}
