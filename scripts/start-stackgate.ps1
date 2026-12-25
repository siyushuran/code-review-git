$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root 'data\logs'
$stdoutLog = Join-Path $logDir 'stackgate.log'
$stderrLog = Join-Path $logDir 'stackgate.error.log'

$createdNew = $false
$mutex = [System.Threading.Mutex]::new($false, 'Local\StackGateServer', [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

try {
  $node = (Get-Command node.exe -ErrorAction Stop).Source
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  $env:HOST = if ($env:HOST) { $env:HOST } else { '0.0.0.0' }
  $env:PORT = if ($env:PORT) { $env:PORT } else { '8787' }

  $process = Start-Process `
    -FilePath $node `
    -ArgumentList @('scripts/server.mjs') `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutLog `
    -RedirectStandardError $stderrLog `
    -PassThru
  $process.WaitForExit()
  exit $process.ExitCode
} catch {
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  Add-Content -LiteralPath (Join-Path $logDir 'stackgate.startup-error.log') `
    -Value ('{0:o} {1}' -f (Get-Date), $_.Exception.Message)
  exit 1
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
