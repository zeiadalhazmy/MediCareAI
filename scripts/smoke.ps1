param([string]$BaseUrl = 'http://127.0.0.1:5100')
$ErrorActionPreference = 'Stop'
$health = Invoke-RestMethod "$BaseUrl/health"
if ($health.status -ne 'ready' -or $health.mode -ne 'simulation') { throw 'Health check failed' }
$id = 'sim-' + [guid]::NewGuid().ToString('N')
$body = @{ deviceId=$id; temperatureC=36.8; heartRateBpm=78; spo2Percent=98; objectDetected=$true } | ConvertTo-Json
$saved = Invoke-RestMethod "$BaseUrl/api/v1/simulation/readings" -Method Post -ContentType 'application/json' -Body $body
$latest = Invoke-RestMethod "$BaseUrl/api/v1/simulation/readings/$id/latest"
if ($saved.id -ne $latest.id -or $latest.source -ne 'simulation' -or $latest.heartRateBpm -ne 78) { throw 'Round-trip check failed' }
function Assert-Status([scriptblock]$Action, [int]$Expected) {
  try { & $Action | Out-Null } catch {
    if ([int]$_.Exception.Response.StatusCode -eq $Expected) { return }; throw
  }
  throw "Expected HTTP $Expected"
}
Assert-Status { Invoke-RestMethod "$BaseUrl/api/v1/simulation/readings" -Method Post -ContentType 'application/json' -Body '{"deviceId":"invalid","spo2Percent":101}' } 400
Assert-Status { Invoke-RestMethod "$BaseUrl/api/v1/simulation/readings/unknown-$id/latest" } 404
Write-Host 'PASS: health, simulation round-trip, invalid input, unknown device'
