#requires -Version 7.0
<# Run a dedicated DSH profile in the foreground. Ctrl+C stops this instance. #>
[CmdletBinding()]
param(
  [Parameter(Position=0, Mandatory)][ValidateSet('init','start','status')][string]$Action,
  [ValidatePattern('^[a-zA-Z][a-zA-Z0-9_-]*$')][string]$ProfileName = 'superagent-local',
  [switch]$MultiProject,
  [string]$Repository,
  [string]$StateDir,
  [string]$BaseRef = 'HEAD',
  [ValidateRange(1,65535)][int]$Port = 3082
)
$ErrorActionPreference = 'Stop'
if ($MultiProject -and !$PSBoundParameters.ContainsKey('ProfileName')) { $ProfileName = 'superagent-projects' }
$root = Split-Path -Parent $PSScriptRoot
$homeDir = if ($env:DSH_HOME) { [IO.Path]::GetFullPath($env:DSH_HOME, $PWD.Path) } else { Join-Path $HOME '.dsh-superagent' }
$profileDir = Join-Path $homeDir "profiles/$ProfileName"

# Keep the caller's environment intact when invoked directly from a PowerShell session.
function Invoke-SuperagentDsh {
  $previousHome = $env:DSH_HOME
  try {
    $env:DSH_HOME = $homeDir
    dsh @args
  } finally {
    $env:DSH_HOME = $previousHome
  }
}

if ($Action -eq 'status') {
  $response = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/orchestrator/api/state" -Headers @{'x-orchestrator-request'='1'} -TimeoutSec 10
  $response | ConvertTo-Json -Depth 8
  if ($response.setup.problem) { exit 3 }
  if ($response.health.runtime.state -ne 'ready') { exit 1 }
  exit 0
}
if (!(Test-Path -LiteralPath (Join-Path $root 'lib/index.js'))) { throw 'Run pnpm install and pnpm build in this checkout first.' }
if ($Action -eq 'init') {
  if (Test-Path -LiteralPath $profileDir) { throw "Existing profile left unchanged: $profileDir" }
  if ($MultiProject -and ($Repository -or $PSBoundParameters.ContainsKey('BaseRef'))) { throw 'Set repositories and base revisions in the multi-project panel.' }
  if (!$MultiProject) {
    if (!$Repository) { throw 'Specify -Repository with the path to a local Git repository or use -MultiProject.' }
    $repoPath = (Resolve-Path -LiteralPath $Repository).Path
    $top = git -C $repoPath rev-parse --show-toplevel
    if ($LASTEXITCODE -ne 0 -or (Resolve-Path -LiteralPath $top).Path -ne $repoPath) { throw 'Select the root of a Git working tree.' }
    git -C $repoPath rev-parse --verify --end-of-options "$BaseRef^{commit}" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The base revision must point to an existing commit.' }
  }
  if (!$StateDir) { $StateDir = Join-Path $homeDir "state/$ProfileName" }
  $StateDir = [IO.Path]::GetFullPath($StateDir, $PWD.Path)
  if (Test-Path -LiteralPath $StateDir) { throw 'Choose a new -StateDir for this installation.' }
  Invoke-SuperagentDsh --profile $ProfileName --from-default-profile web --dump-config | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not create DSH profile.' }
  Invoke-SuperagentDsh plugin --profile $ProfileName add "link:$root"
  if ($LASTEXITCODE -ne 0) { throw 'Could not link the bundle.' }
  # JSON is valid YAML and preserves backslashes and quotes in Windows paths.
  $config = if ($MultiProject) { @{ stateDir=$StateDir; multiProject=$true } }
            else { @{ stateDir=$StateDir; localRepository=$repoPath; localRef=$BaseRef } }
  $patch = @(
    @{ id='webserver'; config=@{ host='127.0.0.1'; port=$Port } },
    @{ id='dsh-superagent'; config=$config }
  )
  $patch | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $profileDir 'cordis.patch.yml') -Encoding utf8
  Write-Output "Created $ProfileName at $profileDir"
  return
}
if (!(Test-Path -LiteralPath $profileDir)) { throw "Profile not found at $profileDir. Run init or set DSH_HOME to the existing profile's home." }
Invoke-SuperagentDsh --profile $ProfileName --no-open
exit $LASTEXITCODE
