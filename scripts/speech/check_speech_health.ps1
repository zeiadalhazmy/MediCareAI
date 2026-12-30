param(
    [int]$Port = 5109
)
Set-StrictMode -Version Latest
try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Method Get -TimeoutSec 3
    $res | ConvertTo-Json -Depth 4
    if ($res.status -ne 'ready') { exit 2 }
    exit 0
} catch {
    Write-Error "Local speech worker not reachable on http://127.0.0.1:$Port/health. Start it with .\scripts\speech\start_speech_worker.ps1"
    exit 1
}
