#Requires -Version 7.0
<#
.SYNOPSIS
  Register dsh-memory in a DeepSeek Harness profile and install its file: dependency.

.DESCRIPTION
  The manual install is three steps: add `"dsh-memory": "file:<this repository>"` to the
  profile's dependencies, add `"dsh-memory"` to `dsh.profile.bundles`, and run `pnpm install`
  in the profile directory. This script does exactly those three steps and nothing else:

    * it backs up the profile's package.json before rewriting it;
    * it is idempotent — a profile that already points here is left untouched;
    * it runs `pnpm install` only when the manifest changed (or -ForceInstall is given),
      because a profile with nodeLinker: hoisted copies the file: dependency instead of
      linking it, so the copy has to be refreshed after the repository changes.

  Restarting the host is required afterwards; a web page refresh is not enough for a
  plugin that is registered for the first time.

.PARAMETER Profile
  Profile name under <DshHome>/profiles, for example `desktop` or `web`.

.PARAMETER DshHome
  DeepSeek Harness home directory. Defaults to the DSH_HOME environment variable.

.PARAMETER PluginPath
  The dsh-memory checkout to install. Defaults to the parent directory of this script.

.PARAMETER SkipInstall
  Edit the profile manifest but do not run `pnpm install`.

.PARAMETER ForceInstall
  Run `pnpm install` even when the manifest already points at this checkout.

.PARAMETER DryRun
  Print the planned changes and exit without touching the profile.

.EXAMPLE
  pwsh -File scripts/install.ps1 -Profile desktop -DshHome L:\dsh\.dsh-home

.EXAMPLE
  pwsh -File scripts/install.ps1 -Profile web -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Profile,
  [string]$DshHome = $env:DSH_HOME,
  [string]$PluginPath = '',
  [switch]$SkipInstall,
  [switch]$ForceInstall,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

if (-not $DshHome) {
  throw '找不到 dsh 目录：请传 -DshHome，或先设置 DSH_HOME 环境变量'
}
if (-not $PluginPath) { $PluginPath = Split-Path -Parent $PSScriptRoot }
$PluginPath = (Resolve-Path -LiteralPath $PluginPath).Path
if (-not (Test-Path -LiteralPath (Join-Path $PluginPath 'index.js'))) {
  throw "$PluginPath 不像 dsh-memory 的检出目录（缺 index.js）"
}

$profileDir = Join-Path (Join-Path $DshHome 'profiles') $Profile
$manifestPath = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
  $known = @()
  $profilesRoot = Join-Path $DshHome 'profiles'
  if (Test-Path -LiteralPath $profilesRoot) {
    $known = Get-ChildItem -LiteralPath $profilesRoot -Directory | Select-Object -ExpandProperty Name
  }
  throw "找不到 profile `$Profile 的 package.json：$manifestPath（现有 profile：$($known -join ', ')）"
}

$pkg = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$dependency = 'file:' + ($PluginPath -replace '\\', '/')
$changes = [System.Collections.Generic.List[string]]::new()

# dependencies: add the row or point an existing row at this checkout.
$dependencies = $pkg.PSObject.Properties['dependencies']
if (-not $dependencies) {
  $pkg | Add-Member -NotePropertyName 'dependencies' -NotePropertyValue ([pscustomobject]@{})
  $dependencies = $pkg.PSObject.Properties['dependencies']
}
$currentDependency = $dependencies.Value.PSObject.Properties['dsh-memory']
if (-not $currentDependency) {
  $dependencies.Value | Add-Member -NotePropertyName 'dsh-memory' -NotePropertyValue $dependency
  $changes.Add("dependencies.dsh-memory = $dependency")
}
elseif ($currentDependency.Value -ne $dependency) {
  $previous = $currentDependency.Value
  $currentDependency.Value = $dependency
  $changes.Add("dependencies.dsh-memory: $previous -> $dependency")
}

# dsh.profile.bundles: register the bundle so its cordis.patch.yml is applied.
if (-not $pkg.PSObject.Properties['dsh']) {
  $pkg | Add-Member -NotePropertyName 'dsh' -NotePropertyValue ([pscustomobject]@{ profile = [pscustomobject]@{} })
}
if (-not $pkg.dsh.PSObject.Properties['profile']) {
  $pkg.dsh | Add-Member -NotePropertyName 'profile' -NotePropertyValue ([pscustomobject]@{})
}
if (-not $pkg.dsh.profile.PSObject.Properties['bundles']) {
  $pkg.dsh.profile | Add-Member -NotePropertyName 'bundles' -NotePropertyValue @()
}
$bundles = @($pkg.dsh.profile.bundles)
if ($bundles -notcontains 'dsh-memory') {
  $pkg.dsh.profile.bundles = @($bundles + 'dsh-memory')
  $changes.Add('dsh.profile.bundles += dsh-memory')
}

Write-Host "profile: $profileDir"
Write-Host "插件:    $PluginPath"
if ($changes.Count -eq 0) {
  Write-Host 'manifest 已指向这个检出，无需改动。'
}
else {
  Write-Host '将做以下改动：'
  $changes | ForEach-Object { Write-Host "  - $_" }
}

if ($DryRun) {
  Write-Host '(DryRun：未写入，也未执行 pnpm install)'
  return
}

if ($changes.Count -gt 0) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backup = "$manifestPath.bak-$stamp"
  Copy-Item -LiteralPath $manifestPath -Destination $backup
  Write-Host "已备份: $backup"
  $json = $pkg | ConvertTo-Json -Depth 32
  [System.IO.File]::WriteAllText($manifestPath, $json + "`n", [System.Text.UTF8Encoding]::new($false))
  Write-Host '已更新 package.json。'
}

$shouldInstall = -not $SkipInstall -and ($changes.Count -gt 0 -or $ForceInstall)
if ($SkipInstall) {
  Write-Host '已按 -SkipInstall 跳过 pnpm install。'
}
elseif (-not $shouldInstall) {
  Write-Host '跳过 pnpm install（manifest 没变；需要强制刷新副本时加 -ForceInstall）。'
}
else {
  $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
  if (-not $pnpm) {
    throw '找不到 pnpm：请把它放进 PATH，或用 -SkipInstall 后自己在 profile 目录跑 pnpm install'
  }
  Push-Location $profileDir
  try {
    & $pnpm.Source install
    if ($LASTEXITCODE -ne 0) { throw "pnpm install 失败（exit $LASTEXITCODE）" }
  }
  finally { Pop-Location }
}

Write-Host ''
Write-Host '完成。接下来：'
Write-Host '  1. 完全退出并重开 dsh（web profile 刷新页面；首次注册必须重启宿主）。'
Write-Host '  2. 开一个新会话，确认 <工作目录>/.agents/memory/ 被创建，轨迹里出现 memory 注入。'
