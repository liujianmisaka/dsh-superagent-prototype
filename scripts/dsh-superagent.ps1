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
  if (!(Test-Path -LiteralPath $File -PathType Leaf)) { return $false }
  try {
    $actual = & $runtime $File --version
    return $LASTEXITCODE -eq 0 -and ($actual | Select-Object -Last 1) -eq $Version
  } catch { return $false }
}

function Get-SuperagentPackageManager([string]$Manager) {
  $version = $Manager.Split('@')[1]
  $cache = Join-Path $root ".artifacts/pnpm-$version"
  $file = Join-Path $cache 'node_modules/pnpm/bin/pnpm.cjs'
  if (Test-SuperagentPnpm $file $version) { return $file }

  Write-Host "正在为当前项目准备私有 $Manager …"
  [IO.Directory]::CreateDirectory($cache) | Out-Null
  $npm = Get-Command npm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($npm) {
    & $npm.Source install --prefix $cache --no-save --no-package-lock --no-audit --no-fund --ignore-scripts $Manager | Out-Host
    if ($LASTEXITCODE -eq 0 -and (Test-SuperagentPnpm $file $version)) { return $file }
  }
  # Only bootstrap the private copy. Never delegate builds or Harness registration to a global shim.
  $bootstrap = Get-Command corepack,pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($bootstrap) {
    # Keep "add" and its lockfile out of the checkout workspace.
    $bootstrapManifest = Join-Path $cache 'package.json'
    if (!(Test-Path -LiteralPath $bootstrapManifest)) {
      Set-Content -LiteralPath $bootstrapManifest -Value '{"private":true}' -Encoding utf8
    }
    $prefix = @(if ($bootstrap.Name -like 'corepack*') { $Manager })
    & $bootstrap.Source @prefix --dir $cache --ignore-workspace add --ignore-scripts --save-exact $Manager | Out-Host
    if ($LASTEXITCODE -eq 0 -and (Test-SuperagentPnpm $file $version)) { return $file }
  }
  throw "无法准备项目私有 $Manager。请检查 npm、网络、镜像和 .artifacts 目录权限。"
}

function Initialize-SuperagentCheckout {
  $plan = & $runtime $helper check
  if ($LASTEXITCODE -ne 0) { throw "无法检查项目依赖和构建产物，请确认源码完整。目录 $root" }
  $plan = $plan | ConvertFrom-Json
  $script:pnpm = Get-SuperagentPackageManager $plan.manager
  Write-Host "使用项目私有 $($plan.manager)"
  if ($plan.action -eq 'ready') { return }
  if ($plan.action -eq 'install') {
    Write-Host '正在安装或更新项目依赖…'
    & $runtime $pnpm install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw '依赖安装失败。请检查网络、磁盘空间及 pnpm-lock.yaml 与 package.json 是否匹配，再重新运行启动命令。' }
  }
  Write-Host '正在构建 SuperAgent 和技能管理插件…'
  & $runtime $pnpm build
  if ($LASTEXITCODE -ne 0) { throw '构建失败。请根据上方 pnpm build 的错误修复后重试。' }
  & $runtime $helper built $plan.key | Out-Null
  if ($LASTEXITCODE -ne 0) { throw '构建结果校验失败，未启动服务。' }
}

function Invoke-SuperagentDsh {
  & $runtime $cli $pnpm @args
}

function Get-SuperagentProfile([string]$Mode) {
  $result = & $runtime $profileHelper $profileDir $Mode $allowSetup
  if ($LASTEXITCODE -ne 0) { throw "无法确认已有配置，已保留原目录 $profileDir" }
  return $result | ConvertFrom-Json
}

function Repair-SuperagentPlugins($Plan) {
  foreach ($name in $Plan.missing) {
    $target = if ($name -eq 'dsh-superagent') { $root } else { Join-Path $root 'packages/dsh-skill-manager' }
    $link = 'link:' + $target.Replace('\', '/')
    Write-Host "正在关联 $name …"
    Invoke-SuperagentDsh plugin --profile $ProfileName add $link
    if ($LASTEXITCODE -ne 0) { throw "$name 插件关联失败。配置已保留，修复后重新运行原命令即可继续。" }
  }
  $mode = if ($Action -eq 'install-skills') { 'verify-skills' } else { 'verify' }
  $result = Get-SuperagentProfile $mode
  if ($result.registered.Count) { Write-Host "已恢复插件注册：$($result.registered -join ', ')" }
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
  if ($newProfile) {
    if (Test-Path -LiteralPath $profileDir) { throw '配置目录已由其他进程创建，请重新启动。' }
    Write-Host "正在初始化 $ProfileName …"
    Invoke-SuperagentDsh --profile $ProfileName --from-default-profile web --dump-config | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "无法创建 Harness 配置，请检查目录权限和上方错误。目录 $profileDir" }
  } else {
    Write-Host "正在恢复未完成的初始化 $ProfileName …"
  }
  # Save settings before linking so a retry can recover the original port, repository and state path.
  $config = if ($MultiProject) { @{ stateDir=$StateDir; multiProject=$true } }
            else { @{ stateDir=$StateDir; localRepository=$repoPath; localRef=$BaseRef } }
  $patch = @(
    @{ id='webserver'; config=@{ host='127.0.0.1'; port=$Port } },
    @{ id='dsh-superagent'; config=$config }
  )
  $patch | ConvertTo-Json -Depth 5 | & $runtime $profileHelper $profileDir configure $allowSetup | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "无法保存启动配置。目录 $profileDir" }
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
$cli = Join-Path $PSScriptRoot 'harness.mjs'
$profileHelper = Join-Path $PSScriptRoot 'profile.mjs'
$previousPmPolicy = $env:pnpm_config_pm_on_fail
$helper = Join-Path $PSScriptRoot 'prepare.mjs'
$previousHome = $env:DSH_HOME
$previousPath = $env:PATH
$guard = $null
try {
  $PSNativeCommandUseErrorActionPreference = $false
  $env:PATH = (Split-Path -Parent $runtime) + [IO.Path]::PathSeparator + $previousPath
  $env:DSH_HOME = $homeDir
  $env:pnpm_config_pm_on_fail = 'ignore'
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

  $newProfile = !(Test-Path -LiteralPath $profileDir)
  $allowSetup = if ($newProfile -or $Action -eq 'init') { 'yes' } else { 'no' }
  if ($Action -eq 'install-skills') {
    Repair-SuperagentPlugins (Get-SuperagentProfile 'skills')
    return
  }
  $existing = if (!$newProfile) { Get-SuperagentProfile 'inspect' }
  if ($newProfile -or $existing.pending) {
    if (!$MultiProject -and !$Repository) { throw '请指定 -Repository 或使用 -MultiProject 以完成初始化。' }
    New-SuperagentProfile
    $existing = Get-SuperagentProfile 'inspect'
  } else {
    if (($MultiProject -and !$existing.multi) -or
        ($Repository -and [IO.Path]::GetFullPath($Repository, $callerPath) -ne $existing.repository) -or
        ($StateDir -and [IO.Path]::GetFullPath($StateDir, $callerPath) -ne $existing.state) -or
        ($PSBoundParameters.ContainsKey('BaseRef') -and $BaseRef -ne $existing.ref)) {
      throw '参数与已有配置不一致。请核对仓库、模式和数据目录，或使用新的 -ProfileName。原配置未修改。'
    }
    Write-Host "已识别配置 $profileDir，跳过初始化。"
  }
  Repair-SuperagentPlugins $existing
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
  $env:pnpm_config_pm_on_fail = $previousPmPolicy
  $env:DSH_HOME = $previousHome
  $env:PATH = $previousPath
}
