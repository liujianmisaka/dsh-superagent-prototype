#requires -Version 7.0
<# Run a dedicated DSH profile in the foreground. Ctrl+C stops this instance. #>
[CmdletBinding()]
param(
  [Parameter(Position=0, Mandatory)][ValidateSet('init','start','status','install-skills')][string]$Action,
  [ValidatePattern('^[a-zA-Z][a-zA-Z0-9_-]*$')][string]$ProfileName = 'superagent-local',
  [switch]$MultiProject,
  [switch]$Lan,
  [ValidateNotNullOrEmpty()][string]$BindAddress,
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

if ($BindAddress -and !$Lan) { throw '-BindAddress requires -Lan.' }
if ($Lan -and $Action -eq 'init') { throw 'Use -Lan with start or status. Initialization always uses loopback.' }

function Get-SuperagentNode {
  $candidates = @(
    (Get-Command node -CommandType Application -ErrorAction SilentlyContinue).Source
    if ($env:LOCALAPPDATA) {
      Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/primary-runtime/dependencies/node/bin/node.exe'
    }
  )
  foreach ($candidate in $candidates) {
    if (!$candidate -or !(Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
    $version = [version](& $candidate -p 'process.versions.node')
    if (($version.Major -eq 24 -and $version -ge [version]'24.22.3') -or $version -ge [version]'26.13.1') {
      return $candidate
    }
  }
  throw 'Harness 0.3.0-rc.4 requires Node.js ^24.22.3 or >=26.13.1.'
}

# Keep the caller's environment intact when invoked directly from a PowerShell session.
function Invoke-SuperagentDsh {
  $previousHome = $env:DSH_HOME
  $previousPath = $env:PATH
  $cli = Join-Path $root 'node_modules/@deepseek-ai/dsh/lib/bin.js'
  if (!(Test-Path -LiteralPath $cli)) { throw 'Run pnpm install --frozen-lockfile in this checkout first.' }
  try {
    $env:DSH_HOME = $homeDir
    $env:PATH = (Split-Path -Parent $runtime) + [IO.Path]::PathSeparator + $previousPath
    if ($Action -eq 'start') {
      $version = & $runtime -p 'process.versions.node'
      $cliVersion = (Get-Content -LiteralPath (Join-Path $root 'node_modules/@deepseek-ai/dsh/package.json') -Raw | ConvertFrom-Json).version
      Write-Host "DeepSeek Harness $cliVersion | Node.js $version | $ProfileName"
    }
    & $runtime $cli @args
  } finally {
    $env:DSH_HOME = $previousHome
    $env:PATH = $previousPath
  }
}

$address = '127.0.0.1'
if ($Action -ne 'status' -or $Lan) { $runtime = Get-SuperagentNode }
if ($Lan) {
  $selection = @(if ($BindAddress) { $BindAddress })
  $address = & $runtime (Join-Path $PSScriptRoot 'lan.mjs') @selection
  if ($LASTEXITCODE -ne 0 -or !$address) { throw 'LAN address selection failed.' }
}
if ($Action -eq 'status') {
  $response = Invoke-RestMethod -NoProxy -Uri "http://${address}:$Port/orchestrator/api/status" -Headers @{'x-orchestrator-request'='1'} -TimeoutSec 10
  $response | ConvertTo-Json -Depth 8
  if ($response.setup.problem) { exit 3 }
  if ($response.health.runtime.state -ne 'ready') { exit 1 }
  exit 0
}
if (!(Test-Path -LiteralPath (Join-Path $root 'lib/index.js'))) { throw 'Run pnpm install and pnpm build in this checkout first.' }
function Install-SuperagentSkillManager {
  $plugin = Join-Path $root 'packages/dsh-skill-manager'
  if (!(Test-Path -LiteralPath (Join-Path $plugin 'lib/index.js'))) { throw 'Build the skill manager using pnpm build first.' }
  Invoke-SuperagentDsh plugin --profile $ProfileName add "link:$plugin"
  if ($LASTEXITCODE -ne 0) { throw 'Could not link the independent skill manager.' }
}
if ($Action -eq 'install-skills') {
  if (!(Test-Path -LiteralPath $profileDir)) { throw "Profile not found at $profileDir." }
  Install-SuperagentSkillManager
  return
}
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
  Install-SuperagentSkillManager
  Write-Output "Created $ProfileName at $profileDir"
  return
}
if (!(Test-Path -LiteralPath $profileDir)) { throw "Profile not found at $profileDir. Run init or set DSH_HOME to the existing profile's home." }
$options = @('--profile', $ProfileName)
if ($Lan) {
  Write-Warning "Trusted LAN only. Pair devices at http://${address}:$Port/ and keep the Harness token private."
  $options += @('--patch', (Join-Path $PSScriptRoot 'lan.patch.yml'), '--host', $address, '--port', "$Port")
}
Invoke-SuperagentDsh @options --no-open
exit $LASTEXITCODE
