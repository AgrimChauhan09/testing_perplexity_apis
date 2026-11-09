# Full REI + TI prepare → OpenSearch ingest (log: output/vectorless/full_pipeline.log)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$logDir = Join-Path $Root "output\vectorless"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir "full_pipeline.log"

function Log($msg) {
  $line = "$(Get-Date -Format o) $msg"
  Add-Content -Path $log -Value $line
  Write-Output $line
}

Log "=== START full vectorless prepare (rei + ti) ==="
try {
  Log "REI prepare..."
  node src/rag/runPipeline.js --profile rei 2>&1 | ForEach-Object { Add-Content $log $_; $_ }
  if ($LASTEXITCODE -ne 0) { throw "REI prepare exit $LASTEXITCODE" }

  Log "TI prepare..."
  node src/rag/runPipeline.js --profile ti 2>&1 | ForEach-Object { Add-Content $log $_; $_ }
  if ($LASTEXITCODE -ne 0) { throw "TI prepare exit $LASTEXITCODE" }

  Log "OpenSearch ingest (reindex all)..."
  node src/rag/opensearch/runVectorlessIngest.js --profiles rei,ti --reindex-all 2>&1 | ForEach-Object { Add-Content $log $_; $_ }
  if ($LASTEXITCODE -ne 0) { throw "Ingest exit $LASTEXITCODE" }

  Log "=== DONE full vectorless pipeline ==="
} catch {
  Log "FAILED: $_"
  exit 1
}
