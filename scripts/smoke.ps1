param([string]$BaseUrl = 'http://127.0.0.1:5100', [string]$StateFile, [switch]$VerifyRestart)
$ErrorActionPreference = 'Stop'
if (-not $env:MEDICARE_ADMIN_KEY) { throw 'Set MEDICARE_ADMIN_KEY' }
$admin = @{ 'X-Admin-Key' = $env:MEDICARE_ADMIN_KEY }
function Assert-Status([scriptblock]$Action, [int]$Expected) {
  try { & $Action | Out-Null } catch {
    if ([int]$_.Exception.Response.StatusCode -eq $Expected) { return }; throw
  }
  throw "Expected HTTP $Expected"
}
$api = "$BaseUrl/api/v1"
$health = Invoke-RestMethod "$BaseUrl/health"
if ($health.status -ne 'ready' -or $health.mode -ne 'simulation') { throw 'Health check failed' }
if ($VerifyRestart) {
  $state = Get-Content $StateFile -Raw | ConvertFrom-Json
  $latest = Invoke-RestMethod "$api/simulation/readings/$($state.deviceId)/latest" -Headers $admin
  if ($latest.id -ne $state.readingId) { throw 'Persistence after restart failed' }
  $devices = Invoke-RestMethod "$api/devices" -Headers $admin
  $device = @($devices | Where-Object deviceId -eq $state.deviceId)
  if ($device.Count -ne 1 -or $device[0].active) { throw 'Revocation persistence failed' }
  Write-Host 'PASS: reading and device revocation survive restart'
  exit 0
}
Assert-Status { Invoke-RestMethod "$api/devices" } 401
Assert-Status { Invoke-RestMethod "$api/devices" -Headers @{'X-Admin-Key'='bad'} } 401
$id = 'sim-' + [guid]::NewGuid().ToString('N')
$id2 = 'sim-' + [guid]::NewGuid().ToString('N')
$reg = Invoke-RestMethod "$api/devices" -Headers $admin -Method Post -ContentType 'application/json' -Body (@{deviceId=$id}|ConvertTo-Json)
$reg2 = Invoke-RestMethod "$api/devices" -Headers $admin -Method Post -ContentType 'application/json' -Body (@{deviceId=$id2}|ConvertTo-Json)
$key = @{ 'X-Device-Key' = $reg.deviceKey }
$key2 = @{ 'X-Device-Key' = $reg2.deviceKey }
Assert-Status { Invoke-RestMethod "$api/devices" -Headers $key } 401
Assert-Status { Invoke-RestMethod "$api/devices" -Headers $admin -Method Post -ContentType 'application/json' -Body (@{deviceId=$id}|ConvertTo-Json) } 409
$body = @{ deviceId=$id; temperatureC=36.8; heartRateBpm=78; spo2Percent=98; objectDetected=$true } | ConvertTo-Json
Assert-Status { Invoke-RestMethod "$api/simulation/readings" -Method Post -ContentType 'application/json' -Body $body } 401
Assert-Status { Invoke-RestMethod "$api/simulation/readings" -Headers $key2 -Method Post -ContentType 'application/json' -Body $body } 401
$first = Invoke-RestMethod "$api/simulation/readings" -Headers $key -Method Post -ContentType 'application/json' -Body $body
$saved = Invoke-RestMethod "$api/simulation/readings" -Headers $key -Method Post -ContentType 'application/json' -Body $body
$latest = Invoke-RestMethod "$api/simulation/readings/$id/latest" -Headers $admin
if ($saved.id -ne $latest.id -or $latest.source -ne 'simulation' -or $latest.heartRateBpm -ne 78) { throw 'Round-trip check failed' }
$history = Invoke-RestMethod "$api/simulation/readings/$id/history?limit=2" -Headers $admin
if ($history.Count -ne 2 -or $history[0].id -ne $saved.id -or $history[1].id -ne $first.id) { throw 'History order failed' }
Assert-Status { Invoke-RestMethod "$api/simulation/readings/$id/latest" -Headers $key } 401
Assert-Status { Invoke-RestMethod "$api/simulation/readings" -Headers $key -Method Post -ContentType 'application/json' -Body (@{deviceId=$id;spo2Percent=101}|ConvertTo-Json) } 400
Assert-Status { Invoke-RestMethod "$api/simulation/readings/unknown-$id/latest" -Headers $admin } 404
Invoke-RestMethod "$api/devices/$id/revoke" -Method Post -Headers $admin | Out-Null
Assert-Status { Invoke-RestMethod "$api/simulation/readings" -Headers $key -Method Post -ContentType 'application/json' -Body $body } 401
if ($StateFile) { @{deviceId=$id;readingId=$saved.id}|ConvertTo-Json|Set-Content $StateFile }
Write-Host 'PASS: health, registration, authentication, cross-device isolation, duplicate rejection, history, validation, revocation'
