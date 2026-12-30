param(
    [Parameter(Mandatory = $true)][string]$ServerIp,
    [Parameter(Mandatory = $true)][string]$AllowedCidr,
    [string]$SpeechWorkerUrl = '',
    [switch]$EnableGroqSpeech
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$parsed = [System.Net.IPAddress]::Parse($ServerIp)
if ($parsed.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
    throw 'ServerIp must be a private IPv4 address.'
}
$b = $parsed.GetAddressBytes()
if (-not ($b[0] -eq 10 -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or ($b[0] -eq 192 -and $b[1] -eq 168))) {
    throw 'Use a private LAN IP, not a public IP or wildcard.'
}
if (-not (Get-NetIPAddress -AddressFamily IPv4 -IPAddress $ServerIp -ErrorAction SilentlyContinue)) {
    throw "Address $ServerIp is not assigned to this computer. Run ipconfig."
}
# Backend additionally validates the CIDR. Avoid an accidental broad allowlist.
if ($AllowedCidr -notmatch '^\d{1,3}(\.\d{1,3}){3}/(2[4-9]|3[0-2])$') {
    throw 'Supply a private IPv4 subnet /24 or narrower.'
}

$openssl = Get-Command openssl.exe -ErrorAction SilentlyContinue
if ($openssl) {
    $opensslPath = $openssl.Source
} else {
    $opensslPath = Join-Path $env:ProgramFiles 'Git\usr\bin\openssl.exe'
    if (-not (Test-Path -LiteralPath $opensslPath)) {
        throw 'OpenSSL not found. Install or locate OpenSSL (Git for Windows usually includes it).'
    }
}
$null = Get-Command dotnet -ErrorAction Stop
function Invoke-OpenSsl {
    & $opensslPath @args
    if ($LASTEXITCODE -ne 0) { throw 'OpenSSL command failed.' }
}

# Keep all credentials, certificates and test data outside the repository.
$work = Join-Path $env:LOCALAPPDATA ("MediCareAI\lan-" + $ServerIp)
New-Item -ItemType Directory -Path $work -Force | Out-Null
$ca = Join-Path $work 'ca.pem'
$caKey = Join-Path $work 'ca.key'
$leaf = Join-Path $work 'server.pem'
$leafKey = Join-Path $work 'server.key'
$csr = Join-Path $work 'server.csr'
$ext = Join-Path $work 'server-ext.cnf'
$serial = Join-Path $work 'ca.srl'
$required = @($ca, $caKey, $leaf, $leafKey)
$present = @($required | Where-Object { Test-Path -LiteralPath $_ }).Count
if ($present -eq 0) {
    Invoke-OpenSsl req -x509 -newkey rsa:2048 -nodes -sha256 -days 365 -keyout $caKey -out $ca -subj '/CN=MediCareAI-LAN-Demo-CA' -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' -addext 'subjectKeyIdentifier=hash'
    Invoke-OpenSsl req -new -newkey rsa:2048 -nodes -sha256 -keyout $leafKey -out $csr -subj "/CN=$ServerIp"
    @"
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:$ServerIp
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
"@ | Set-Content -LiteralPath $ext -Encoding ascii
    Invoke-OpenSsl x509 -req -in $csr -CA $ca -CAkey $caKey -CAserial $serial -CAcreateserial -out $leaf -days 90 -sha256 -extfile $ext
} elseif ($present -ne $required.Count) {
    throw "Incomplete certificate set in $work. Inspect it before retrying; nothing is overwritten."
}
Invoke-OpenSsl verify -CAfile $ca -purpose sslserver -verify_ip $ServerIp $leaf
Invoke-OpenSsl x509 -in $leaf -checkend 86400 -noout

$secret = Read-Host 'Choose admin web password (at least 12 characters)' -AsSecureString
$plain = [System.Net.NetworkCredential]::new('', $secret).Password
if ($plain.Length -lt 12) { throw 'Password must contain at least 12 characters.' }

$settings = @{
    MEDICARE_NETWORK_MODE = 'lan-demo'
    MEDICARE_LAN_ALLOWED_CIDRS = $AllowedCidr
    MEDICARE_LAN_BIND_IP = $ServerIp
    MEDICARE_TLS_CERT_PATH = $leaf
    MEDICARE_TLS_KEY_PATH = $leafKey
    MEDICARE_TLS_PFX_PATH = $null
    MEDICARE_TLS_PFX_PASSWORD = $null
    MEDICARE_MQTT_ENABLED = 'true'
    MEDICARE_MQTT_TLS_ENABLED = 'true'
    MEDICARE_MQTT_TLS_PORT = '8883'
    MEDICARE_ADMIN_KEY = ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
    MEDICARE_ADMIN_USERNAME = 'admin'
    MEDICARE_ADMIN_PASSWORD = $plain
    MEDICARE_USER_USERNAME = $null
    MEDICARE_USER_PASSWORD = $null
    MEDICARE_DB_PATH = (Join-Path $work 'demo.db')
    MEDICARE_AI_PROVIDER = if ($env:MEDICARE_AI_PROVIDER) { $env:MEDICARE_AI_PROVIDER } else { 'Fake' }
    MEDICARE_SPEECH_WORKER_URL = if ($SpeechWorkerUrl) { $SpeechWorkerUrl } elseif ($env:MEDICARE_SPEECH_WORKER_URL) { $env:MEDICARE_SPEECH_WORKER_URL } else { $null }
    MEDICARE_GROQ_SPEECH_ENABLED = if ($EnableGroqSpeech) { 'true' } elseif ($env:MEDICARE_GROQ_SPEECH_ENABLED) { $env:MEDICARE_GROQ_SPEECH_ENABLED } else { $null }
}
$previous = @{}
$scope = [System.EnvironmentVariableTarget]::Process
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
try {
    foreach ($name in $settings.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, $scope)
        [Environment]::SetEnvironmentVariable($name, $settings[$name], $scope)
    }
    Write-Host "HTTPS: https://${ServerIp}:5443"
    Write-Host "MQTT TLS: ${ServerIp}:8883"
    Write-Host "Public CA certificate: $ca"
    Write-Host "Test DB: $($settings.MEDICARE_DB_PATH)"
    Write-Host "Health (another PowerShell): curl.exe --cacert `"$ca`" https://${ServerIp}:5443/health"
    Write-Host 'No system trust or firewall changes were made.'
    dotnet run --no-launch-profile --project src/MediCareAI.Api -- --urls "https://${ServerIp}:5443"
    if ($LASTEXITCODE -ne 0) { throw 'Backend failed to start.' }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], $scope)
    }
    $plain = $null
    $secret.Dispose()
    Pop-Location
}
