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

if ($BindAddress -and !$Lan) { throw '指定 -BindAddress 时必须同时使用 -Lan。' }
if ($Lan -and $Action -eq 'init') { throw '初始化仅使用本机地址。请在 start 或 status 时指定 -Lan。' }

function Get-SuperagentNode {
  $candidates = @(
    (Get-Command node -CommandType Application -All -ErrorAction SilentlyContinue).Source
    if ($env:LOCALAPPDATA) {
      Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/primary-runtime/dependencies/node/bin/node.exe'
    }
  )
  foreach ($candidate in $candidates) {
    if (!$candidate -or !(Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
    try { $version = [version](& $candidate -p 'process.versions.node') } catch { continue }
    if (($version.Major -eq 24 -and $version -ge [version]'24.22.3') -or $version -ge [version]'26.13.1') {
      return $candidate
    }
  }
  throw '未找到兼容的 Node.js。请安装 Node.js 24.22.3 至 24.x 或 26.13.1 及以上版本，也可使用 DeepSeek Harness 自带的兼容运行时。'
}

function Test-SuperagentPnpm([string]$File, [string]$Version) {
  if (!$File -or !(Test-Path -LiteralPath $File -PathType Leaf)) { return $false }
  try {
    $actual = & $File --version
    return $LASTEXITCODE -eq 0 -and ($actual | Select-Object -Last 1) -eq $Version
  } catch { return $false }
}

function Get-SuperagentPackageManager([string]$Manager) {
  $version = $Manager.Split('@')[1]
  $system = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (Test-SuperagentPnpm $system.Source $version) { return $system.Source }

  # Harness also spawns pnpm by name when linking plugins. Keep the fallback on this process's PATH.
  $cache = Join-Path $root ".artifacts/pnpm-$version"
  $bin = Join-Path $cache 'node_modules/.bin'
  $file = Join-Path $bin $(if ($IsWindows) { 'pnpm.cmd' } else { 'pnpm' })
  if (!(Test-SuperagentPnpm $file $version)) {
    Write-Host "未找到匹配的 pnpm，正在为当前项目准备 $Manager …"
    $npm = Get-Command npm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $corepack = Get-Command corepack -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($npm) {
      & $npm.Source install --prefix $cache --no-save --no-package-lock --no-audit --no-fund --ignore-scripts $Manager | Out-Host
    }
    if ($corepack -and !(Test-SuperagentPnpm $file $version)) {
      [IO.Directory]::CreateDirectory($bin) | Out-Null
      & $corepack.Source enable --install-directory $bin pnpm | Out-Host
    }
    if (!(Test-SuperagentPnpm $file $version)) {
      throw "无法运行 $Manager。请检查网络和 npm 镜像，或安装指定版本后重试（npm install -g $Manager）。"
    }
  }
  $env:PATH = $bin + [IO.Path]::PathSeparator + $env:PATH
  return $file
}

function Initialize-SuperagentCheckout {
  $plan = & $runtime $helper check
  if ($LASTEXITCODE -ne 0) { throw "无法检查项目依赖和构建产物，请确认源码完整。目录 $root" }
  $plan = $plan | ConvertFrom-Json
  $linking = $Action -eq 'install-skills' -or !(Test-Path -LiteralPath $profileDir)
  if ($plan.action -eq 'ready' -and !$linking) { return }
  $manager = Get-SuperagentPackageManager $plan.manager
  Write-Host "使用 $($plan.manager)"
  if ($plan.action -eq 'ready') { return }
  if ($plan.action -eq 'install') {
    Write-Host '正在安装或更新项目依赖…'
    & $manager install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw '依赖安装失败。请检查网络、磁盘空间及 pnpm-lock.yaml 与 package.json 是否匹配，再重新运行启动命令。' }
  }
  Write-Host '正在构建 SuperAgent 和技能管理插件…'
  & $manager build
  if ($LASTEXITCODE -ne 0) { throw '构建失败。请根据上方 pnpm build 的错误修复后重试。' }
  & $runtime $helper built $plan.key | Out-Null
  if ($LASTEXITCODE -ne 0) { throw '构建结果校验失败，未启动服务。' }
}

function Invoke-SuperagentDsh {
  & $runtime $cli @args
}

function Install-SuperagentSkillManager {
  $plugin = Join-Path $root 'packages/dsh-skill-manager'
  Invoke-SuperagentDsh plugin --profile $ProfileName add "link:$plugin"
  if ($LASTEXITCODE -ne 0) { throw "技能管理插件安装失败。请检查上方错误，修复后使用 install-skills -ProfileName $ProfileName 重试。" }
}

function New-SuperagentProfile {
  if (!$MultiProject) {
    if (!(Test-Path -LiteralPath $Repository -PathType Container)) { throw "仓库目录不存在：$Repository" }
    $repoPath = (Resolve-Path -LiteralPath $Repository).Path
    $top = git -C $repoPath rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -ne 0 -or (Resolve-Path -LiteralPath $top).Path -ne $repoPath) { throw '请选择 Git 仓库的根目录。' }
    git -C $repoPath rev-parse --verify --end-of-options "$BaseRef^{commit}" 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "基准版本 $BaseRef 无效，请确认仓库至少有一次提交。" }
  }
  if (!$StateDir) { $StateDir = Join-Path $homeDir "state/$ProfileName" }
  $StateDir = [IO.Path]::GetFullPath($StateDir, $callerPath)
  if (Test-Path -LiteralPath $StateDir) { throw "发现已有数据但未找到对应配置。请检查 DSH_HOME 和 -ProfileName，或指定新的 -StateDir。保留原目录 $StateDir" }
  if (Test-Path -LiteralPath $profileDir) { throw "配置目录已由其他进程创建，请重新启动。目录 $profileDir" }
  Write-Host "正在初始化 $ProfileName …"
  Invoke-SuperagentDsh --profile $ProfileName --from-default-profile web --dump-config | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "无法创建 Harness 配置，请检查目录权限和上方错误。目录 $profileDir" }
  Invoke-SuperagentDsh plugin --profile $ProfileName add "link:$root"
  if ($LASTEXITCODE -ne 0) { throw "SuperAgent 插件关联失败，请检查配置目录 $profileDir 和上方错误。" }
  # JSON is valid YAML and preserves backslashes and quotes in Windows paths.
  $config = if ($MultiProject) { @{ stateDir=$StateDir; multiProject=$true } }
            else { @{ stateDir=$StateDir; localRepository=$repoPath; localRef=$BaseRef } }
  $patch = @(
    @{ id='webserver'; config=@{ host='127.0.0.1'; port=$Port } },
    @{ id='dsh-superagent'; config=$config }
  )
  $patch | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $profileDir 'cordis.patch.yml') -Encoding utf8
  Install-SuperagentSkillManager
  Write-Host "已创建配置 $profileDir"
}

$address = '127.0.0.1'
if ($Action -ne 'status' -or $Lan) { $runtime = Get-SuperagentNode }
if ($Lan) {
  $selection = @(if ($BindAddress) { $BindAddress })
  $address = & $runtime (Join-Path $PSScriptRoot 'lan.mjs') @selection
  if ($LASTEXITCODE -ne 0 -or !$address) { throw '无法确定局域网地址，请使用 -BindAddress 指定本机已分配的局域网 IPv4 地址。' }
}
if ($Action -eq 'status') {
  $url = "http://${address}:$Port/orchestrator/api/status"
  try { $response = Invoke-RestMethod -NoProxy -Uri $url -Headers @{'x-orchestrator-request'='1'} -TimeoutSec 10 }
  catch { throw "无法访问 $url ，请确认服务已启动，地址和端口正确。" }
  $response | ConvertTo-Json -Depth 8
  if ($response.setup.problem) { exit 3 }
  if ($response.health.runtime.state -ne 'ready') { exit 1 }
  exit 0
}

$callerPath = $PWD.Path
$cli = Join-Path $root 'node_modules/@deepseek-ai/dsh/lib/bin.js'
$helper = Join-Path $PSScriptRoot 'prepare.mjs'
$previousHome = $env:DSH_HOME
$previousPath = $env:PATH
$guard = $null
try {
  $PSNativeCommandUseErrorActionPreference = $false
  $env:PATH = (Split-Path -Parent $runtime) + [IO.Path]::PathSeparator + $previousPath
  $env:DSH_HOME = $homeDir
  $version = & $runtime -p 'process.versions.node'
  Write-Host "Node.js $version | $ProfileName"
  if (!(Get-Command git -CommandType Application -ErrorAction SilentlyContinue)) { throw '未找到 Git，请安装 Git 并将其添加到 PATH。' }
  if ($Action -ne 'install-skills' -and !$MultiProject -and !$Repository -and !(Test-Path -LiteralPath $profileDir)) {
    throw '首次启动请使用 start -MultiProject，或通过 start -Repository 指定本地 Git 仓库根目录。'
  }
  if ($Action -eq 'install-skills' -and !(Test-Path -LiteralPath $profileDir)) { throw "未找到配置 $profileDir，请先启动或初始化。" }
  if ($MultiProject -and ($Repository -or $PSBoundParameters.ContainsKey('BaseRef'))) { throw '多项目模式请在面板中设置仓库和基准版本。' }

  # Serialize preparation across launches, but release the lock before starting the foreground server.
  try {
    $artifacts = [IO.Directory]::CreateDirectory((Join-Path $root '.artifacts'))
    $guard = [IO.File]::Open((Join-Path $artifacts.FullName 'launcher.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  } catch { throw "无法锁定启动目录。请等待其他启动命令完成，或检查 $root 的写入权限。" }
  Push-Location -LiteralPath $root
  try { Initialize-SuperagentCheckout } finally { Pop-Location }

  if ($Action -eq 'install-skills') { Install-SuperagentSkillManager; return }
  if (Test-Path -LiteralPath $profileDir) {
    $existing = & $runtime $helper profile $profileDir
    if ($LASTEXITCODE -ne 0) { throw "无法确认已有配置，已保留原目录 $profileDir" }
    $existing = $existing | ConvertFrom-Json
    if (($MultiProject -and !$existing.multi) -or
        ($Repository -and [IO.Path]::GetFullPath($Repository, $callerPath) -ne $existing.repository) -or
        ($StateDir -and [IO.Path]::GetFullPath($StateDir, $callerPath) -ne $existing.state) -or
        ($PSBoundParameters.ContainsKey('BaseRef') -and $BaseRef -ne $existing.ref)) {
      throw '参数与已有配置不一致。请核对仓库、模式和数据目录，或使用新的 -ProfileName。原配置未修改。'
    }
    Write-Host "已识别配置 $profileDir，跳过初始化。"
  } else {
    New-SuperagentProfile
  }
  if ($Action -eq 'init') { return }

  $guard.Dispose()
  $guard = $null
  $options = @('--profile', $ProfileName)
  if ($Lan) {
    Write-Warning "请仅在可信局域网使用。配对地址 http://${address}:$Port/ ，请妥善保管 Harness 令牌。"
    $options += @('--patch', (Join-Path $PSScriptRoot 'lan.patch.yml'), '--host', $address, '--port', "$Port")
  }
  $cliVersion = (Get-Content -LiteralPath (Join-Path $root 'node_modules/@deepseek-ai/dsh/package.json') -Raw | ConvertFrom-Json).version
  Write-Host "正在启动 DeepSeek Harness $cliVersion …"
  Invoke-SuperagentDsh @options --no-open
  if ($LASTEXITCODE -ne 0) { throw "启动失败（退出码 $LASTEXITCODE）。请检查端口占用、配置和上方 Harness 输出。" }
} finally {
  if ($guard) { $guard.Dispose() }
  $env:DSH_HOME = $previousHome
  $env:PATH = $previousPath
}
