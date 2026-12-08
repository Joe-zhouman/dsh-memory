#Requires -Version 7.0
<#
.SYNOPSIS
  Prepare the optional GLM tokenizer environment that dsh-memory's token gate uses.

.DESCRIPTION
  The per-line and whole-index token caps are judged by a real GLM tokenizer, invoked through
  src/token-count.py: a Python interpreter with the `tokenizers` package plus a tokenizer.json.
  Without that environment the gate fails open — the line and byte caps still apply, only the
  token caps are skipped, with one warning in the log.

  This script resolves (or creates) the interpreter, installs `tokenizers` when it is missing,
  downloads the tokenizer files (hf-mirror first, huggingface.co as fallback), smoke-tests the
  exact helper the plugin runs, and prints the cordis.yml snippet that points the plugin at it.

  The ~20 MB tokenizer.json is not committed to this repository; this script is how it is
  obtained. Nothing here touches a conda base environment unless you point -Python at it.

.PARAMETER Python
  Absolute path to the interpreter to use. Skips conda detection.

.PARAMETER EnvName
  Conda environment name to resolve when -Python is omitted. Defaults to `tokenizer`.

.PARAMETER CreateEnv
  Create the conda environment (Python 3.12) when it does not exist yet.

.PARAMETER OutDir
  Directory that receives tokenizer.json and tokenizer_config.json. Defaults to
  %LOCALAPPDATA%\dsh-memory\tokenizers\<owner>_<repo> on Windows and
  ~/.local/share/dsh-memory/tokenizers/<owner>_<repo> elsewhere.

.PARAMETER Repo
  Hugging Face repository holding the tokenizer. Defaults to zai-org/GLM-5.3, the GLM
  tokenizer the caps were calibrated against.

.PARAMETER Mirror
  Hugging Face mirror tried first. Defaults to https://hf-mirror.com.

.PARAMETER Check
  Verify an existing setup only: no install, no download. Exits 1 when the setup is unusable.

.PARAMETER Force
  Re-download the tokenizer files even when they are already present.

.EXAMPLE
  pwsh -File scripts/setup-tokenizer.ps1 -Check

.EXAMPLE
  pwsh -File scripts/setup-tokenizer.ps1 -EnvName tokenizer -CreateEnv

.EXAMPLE
  pwsh -File scripts/setup-tokenizer.ps1 -Python D:\envs\tokenizer\python.exe
#>
[CmdletBinding()]
param(
  [string]$Python = '',
  [string]$EnvName = 'tokenizer',
  [switch]$CreateEnv,
  [string]$OutDir = '',
  [string]$Repo = 'zai-org/GLM-5.3',
  [string]$Mirror = 'https://hf-mirror.com',
  [switch]$Check,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'

$repoRoot = Split-Path -Parent $PSScriptRoot
$helper = Join-Path $repoRoot 'src/token-count.py'
if (-not (Test-Path -LiteralPath $helper)) {
  throw "找不到 src/token-count.py：$helper（请在仓库目录内运行本脚本）"
}

if (-not $OutDir) {
  $slug = $Repo -replace '[\\/:*?"<>|\s]', '_'
  $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME '.local/share' }
  $OutDir = Join-Path $base (Join-Path 'dsh-memory\tokenizers' $slug)
}

function Find-Conda {
  if ($env:CONDA_EXE -and (Test-Path -LiteralPath $env:CONDA_EXE)) { return $env:CONDA_EXE }
  $command = Get-Command conda -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  foreach ($candidate in @(
      (Join-Path $HOME 'miniforge3\Scripts\conda.exe'),
      (Join-Path $HOME 'miniconda3\Scripts\conda.exe'),
      (Join-Path $HOME 'anaconda3\Scripts\conda.exe')
    )) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

function Resolve-PythonExe {
  param([string]$Conda)
  $info = & $Conda info --json | ConvertFrom-Json
  $envDir = @($info.envs) | Where-Object { (Split-Path -Parent $_ | Split-Path -Leaf) -eq 'envs' -and (Split-Path -Leaf $_) -eq $EnvName } | Select-Object -First 1
  if (-not $envDir) {
    # `conda info` also lists environments created with -p; match on the full directory.
    $envDir = @($info.envs) | Where-Object { (Split-Path -Leaf $_) -eq $EnvName } | Select-Object -First 1
  }
  if (-not $envDir) { return $null }
  $exe = if ($IsWindows) { Join-Path $envDir 'python.exe' } else { Join-Path $envDir 'bin/python' }
  if (Test-Path -LiteralPath $exe) { return $exe }
  return $null
}

function Get-Python {
  if ($Python) {
    if (-not (Test-Path -LiteralPath $Python)) { throw "指定的 Python 不存在：$Python" }
    return (Resolve-Path -LiteralPath $Python).Path
  }
  $conda = Find-Conda
  if (-not $conda) {
    throw "找不到 Python：请用 -Python 指定解释器，或先安装 conda 再运行（也可以在已有环境里 pip install tokenizers 后用 -Python 指向它）"
  }
  $exe = Resolve-PythonExe -Conda $conda
  if ($exe) { return $exe }
  if (-not $CreateEnv) {
    throw "conda 里没有名为 $EnvName 的环境：加 -CreateEnv 让脚本创建，或用 -Python 指定已有解释器"
  }
  Write-Host "创建 conda 环境 $EnvName (python=3.12) ..."
  & $conda create -y -n $EnvName 'python=3.12' | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "conda create 失败（exit $LASTEXITCODE）" }
  $exe = Resolve-PythonExe -Conda $conda
  if (-not $exe) { throw "环境已创建但找不到解释器，请检查 conda 输出" }
  return $exe
}

function Assert-Tokenizers {
  param([string]$Interpreter)
  $version = & $Interpreter -c "import tokenizers; print(tokenizers.__version__)" 2>&1
  if ($LASTEXITCODE -eq 0) { return ([string]$version).Trim() }
  if ($Check) { throw "该解释器还不能 import tokenizers：$Interpreter" }
  Write-Host "在 $Interpreter 里安装 tokenizers ..."
  & $Interpreter -m pip install --disable-pip-version-check tokenizers | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "pip install tokenizers 失败（exit $LASTEXITCODE）" }
  $version = & $Interpreter -c "import tokenizers; print(tokenizers.__version__)" 2>&1
  if ($LASTEXITCODE -ne 0) { throw "安装后仍无法 import tokenizers：$version" }
  return ([string]$version).Trim()
}

function Save-RemoteFile {
  param([string]$Uri, [string]$Path)
  $partial = "$Path.part"
  # Node's fetch is the reliable downloader on hosts where the system TLS stack is restricted.
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node) {
    $code = "import fs from 'node:fs';const r=await fetch(process.argv[1]);if(!r.ok)throw new Error('HTTP '+r.status);fs.writeFileSync(process.argv[2],Buffer.from(await r.arrayBuffer()));"
    & $node.Source --input-type=module -e $code $Uri $partial
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $partial)) {
      Move-Item -LiteralPath $partial -Destination $Path -Force
      return
    }
    Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
    Write-Verbose "node 下载失败，改用 Invoke-WebRequest：$Uri"
  }
  Invoke-WebRequest -Uri $Uri -OutFile $partial -UseBasicParsing -TimeoutSec 300
  Move-Item -LiteralPath $partial -Destination $Path -Force
}

function Get-TokenizerFile {
  param([string]$Uri, [string]$Path)
  if ((Test-Path -LiteralPath $Path) -and -not $Force) { return }
  if ($Check) { throw "缺少 tokenizer 文件：$Path（去掉 -Check 重新运行以下载）" }
  $dir = Split-Path -Parent $Path
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Write-Host "下载 $Uri ..."
  Save-RemoteFile -Uri $Uri -Path $Path
  $size = (Get-Item -LiteralPath $Path).Length
  if ($Uri -like '*/tokenizer.json' -and ($Path -like '*tokenizer.json') -and ($size -lt 15000000)) {
    throw "下载结果只有 $size 字节，不像完整的 tokenizer.json（预期约 20 MB）"
  }
}

function Invoke-SmokeTest {
  param([string]$Interpreter, [string]$TokenizerPath)
  $request = [ordered]@{ tokenizer = $TokenizerPath; texts = @("hello 世界", "a short memory hook") } | ConvertTo-Json -Compress
  $out = $request | & $Interpreter $helper
  if ($LASTEXITCODE -ne 0) { throw "token-count.py 计数失败（exit $LASTEXITCODE）：$($out -join ' ')" }
  # 助手返回 { texts: [{ counts: [...], total: n }, ...] }：逐行计数管单行预算，total 是整段成本。
  $result = ($out -join '' | ConvertFrom-Json).texts
  if (-not $result -or $result.Count -ne 2) {
    throw "token-count.py 返回的结构不对：$($out -join ' ')"
  }
  if (-not $result[0].counts -or $result[0].counts.Count -ne 1) {
    throw "token-count.py 未返回逐行计数：$($out -join ' ')"
  }
  if ($result[0].counts[0] -le 0 -or $result[0].total -le 0) {
    throw "token 计数为 0，tokenizer 文件可能损坏：$($out -join ' ')"
  }
  return $result[0].total
}

Write-Host '== dsh-memory tokenizer setup =='
$pythonExe = Get-Python
Write-Host "解释器: $pythonExe"
$tokenizersVersion = Assert-Tokenizers -Interpreter $pythonExe
Write-Host "tokenizers: $tokenizersVersion"

$tokenizerPath = Join-Path $OutDir 'tokenizer.json'
$configPath = Join-Path $OutDir 'tokenizer_config.json'
$primary = "$Mirror/$Repo/resolve/main"
$fallback = "https://huggingface.co/$Repo/resolve/main"

try {
  Get-TokenizerFile -Uri "$primary/tokenizer.json" -Path $tokenizerPath
  Get-TokenizerFile -Uri "$primary/tokenizer_config.json" -Path $configPath
} catch {
  if ($Check) { throw }
  Write-Warning "主镜像失败：$($_.Exception.Message)；改用 huggingface.co"
  Get-TokenizerFile -Uri "$fallback/tokenizer.json" -Path $tokenizerPath
  Get-TokenizerFile -Uri "$fallback/tokenizer_config.json" -Path $configPath
}
Write-Host "tokenizer: $tokenizerPath"

$sample = Invoke-SmokeTest -Interpreter $pythonExe -TokenizerPath $tokenizerPath
Write-Host "冒烟测试: 'hello 世界' = $sample tok"

$yaml = @"
- id: memory
  name: dsh-memory
  config:
    tokenizerPython: '$pythonExe'
    tokenizerFile: '$tokenizerPath'
"@
Write-Host ''
Write-Host '把这行加进 profile 的 cordis.patch.yml（或换成你自己的 config 行）：'
Write-Host $yaml
if ($Check) { Write-Host '检查通过。' }
