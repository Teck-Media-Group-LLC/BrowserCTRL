$ErrorActionPreference = 'Stop'

# Start the BrowserCTRL broker on Windows. The MCP server normally auto-spawns
# it; this launcher is for foreground debugging and starting it ahead of time.
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

$NodeBin = $env:GEMMA_DOM_BRIDGE_NODE
if ([string]::IsNullOrWhiteSpace($NodeBin)) { $NodeBin = $env:BROWSERCTRL_NODE_PATH }
if ([string]::IsNullOrWhiteSpace($NodeBin)) {
  if (-not [string]::IsNullOrWhiteSpace($env:WEBCTRL_NODE_PATH)) {
    Write-Warning 'WEBCTRL_NODE_PATH is deprecated; use BROWSERCTRL_NODE_PATH.'
    $NodeBin = $env:WEBCTRL_NODE_PATH
  }
}
if ([string]::IsNullOrWhiteSpace($NodeBin)) {
  $NodeCommand = Get-Command node -ErrorAction SilentlyContinue
  if ($NodeCommand) { $NodeBin = $NodeCommand.Source }
}
if ([string]::IsNullOrWhiteSpace($NodeBin) -or -not (Test-Path $NodeBin)) {
  throw 'Could not find node.exe. Install Node.js 18+ or set BROWSERCTRL_NODE_PATH.'
}

if (-not (Test-Path 'broker/node_modules')) {
  Write-Host 'Installing broker dependencies...'
  Push-Location broker
  try {
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "broker dependency install failed with exit code $LASTEXITCODE" }
  } finally { Pop-Location }
}
if (-not (Test-Path 'mcp-server/node_modules')) {
  Write-Host 'Installing MCP server dependencies...'
  Push-Location mcp-server
  try {
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "MCP server dependency install failed with exit code $LASTEXITCODE" }
  } finally { Pop-Location }
}

Write-Host 'Launching BrowserCTRL broker...'
& $NodeBin broker/index.js @args
exit $LASTEXITCODE
