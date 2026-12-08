# 安装与运行环境

dsh-memory 是一个 dsh 插件 bundle：装进某个 profile 后，它把该工作目录的记忆索引注入每次会话，并在写入时守住索引上限（行数、字节、总量 token、单行 token）。

仓库只含源码，没有构建步骤，也没有运行时 npm 依赖。装起来是三件事：把仓库登记进 profile、跑一次 `pnpm install`、完全重启宿主。tokenizer 环境是可选的第四件事，只服务 token 两项上限。

## 1. 前置

| 项 | 要求 | 说明 |
|---|---|---|
| dsh | desktop 或 web profile | 插件挂 `agent/pre-step` 与 `tools/pre-execute` 两个瀑布 |
| Node | ≥ 20（dsh 自带的 24.x 即可） | 纯 ESM，零运行时依赖，无构建步骤 |
| pnpm | 装 profile 依赖时用 | dsh 发布包自带 pnpm 11.x |
| Python + `tokenizers` | 可选 | 只服务单行 / 总量 token 上限；缺席时不阻断写入 |
| `tokenizer.json` | 可选，约 20 MB | 从 `zai-org/GLM-5.3` 取，见第 3 节 |

不需要 dsh 源码树：`test/cordis.test.mjs` 找不到 vendored Cordis 时会自动跳过那两条集成测试。

## 2. 装进 profile

### 2.1 手动三步

1. profile 的 `package.json`
   - `dependencies` 增加 `"dsh-memory": "file:<本仓库绝对路径，用正斜杠>"`
   - `dsh.profile.bundles` 数组追加 `"dsh-memory"`
2. 在该 profile 目录跑一次 `pnpm install`
3. 完全退出并重开 dsh

包自带的 `cordis.patch.yml` 会插入 `id: memory` 那一行，不需要手写。

> profile 用的是 `nodeLinker: hoisted`，`file:` 依赖是**复制**而非软链。改完本仓库源码后必须在 profile 目录重跑 `pnpm install`，否则跑的还是旧副本。

### 2.2 一键脚本

```powershell
pwsh -File scripts/install.ps1 -Profile desktop -DshHome L:\dsh\.dsh-home
```

脚本只做上面三步：备份 profile 的 `package.json`（`package.json.bak-<时间戳>`）→ 加依赖与 bundle 行 → manifest 有改动时跑 `pnpm install`。重复运行是幂等的。

| 参数 | 默认 | 含义 |
|---|---|---|
| `-Profile` | 必填 | `<DshHome>/profiles` 下的目录名，如 `desktop`、`web` |
| `-DshHome` | `$env:DSH_HOME` | dsh 主目录 |
| `-PluginPath` | 脚本的上级目录 | 要安装的本仓库检出 |
| `-SkipInstall` | 关 | 只改 manifest，不跑 `pnpm install` |
| `-ForceInstall` | 关 | manifest 没变也跑一次 `pnpm install`（刷新副本） |
| `-DryRun` | 关 | 只打印计划，不写文件 |

脚本要求 PowerShell 7（`pwsh`）；Windows 10 自带的 `powershell.exe` 是 5.1，不支持这批语法。不想用脚本就按 2.1 手改。

### 2.3 验证

- 重开宿主后开一个新会话：`<工作目录>/.agents/memory/` 应被创建（含自忽略的 `.gitignore`），会话轨迹里出现一段 `Memory store: ...` 的 user 消息。
- 有 dsh CLI 时：`dsh --profile web --dump-config`，组合结果里应能看到 `id: memory` 与 `# == dsh-memory` 这一层，且全树无重复 id。
- 护栏冒烟：让模型把 `MEMORY.md` 写到 201 行或超过 25.6 KB，写入应被拒绝并给出压缩建议。

## 3. 可选：tokenizer 环境

### 为什么需要

行数与字节闸在 `ctx.tools.guard()` 里同步跑；token 计数要起一个 Python 进程并加载约 20 MB 的 tokenizer（本机 1.5–2.5 s），同步护栏等不起，所以 token 闸走 `tools/pre-execute` 异步瀑布。环境缺席、超时或输出对不上时**只跳过 token 两项**（日志警告一次），行数与字节上限照旧生效——这是预算闸，不是安全闸。

### 3.1 脚本

```powershell
# 只检查已有环境（不装、不下载）
pwsh -File scripts/setup-tokenizer.ps1 -Check -Python D:\envs\tokenizer\python.exe -OutDir D:\data\tokenizers\glm-5.3

# 解析 conda 环境（缺 -Python 时按环境名找），缺 tokenizers 就装，然后下载 tokenizer
pwsh -File scripts/setup-tokenizer.ps1 -EnvName tokenizer

# 环境不存在时顺手建一个（python=3.12）
pwsh -File scripts/setup-tokenizer.ps1 -EnvName tokenizer -CreateEnv
```

脚本依次做四件事：解析解释器 → 缺 `tokenizers` 就 `pip install`（`-Check` 模式下不装，直接报错）→ 下载 `tokenizer.json` 与 `tokenizer_config.json`（`hf-mirror` 优先，`huggingface.co` 兜底）→ 用插件自己的 `src/token-count.py` 冒烟计数，最后打印该写进 `cordis.patch.yml` 的 YAML。

| 参数 | 默认 | 含义 |
|---|---|---|
| `-Python` | 空 | 直接指定解释器；给了就跳过 conda 探测 |
| `-EnvName` | `tokenizer` | 没给 `-Python` 时按它找 conda 环境 |
| `-CreateEnv` | 关 | 环境不存在时创建（python 3.12） |
| `-OutDir` | `%LOCALAPPDATA%\dsh-memory\tokenizers\<owner>_<repo>`（非 Windows 为 `~/.local/share/...`） | tokenizer 文件存放目录 |
| `-Repo` | `zai-org/GLM-5.3` | 提供 tokenizer 的 HF 仓库 |
| `-Mirror` | `https://hf-mirror.com` | 优先镜像 |
| `-Check` | 关 | 只验证，不装、不下载 |
| `-Force` | 关 | 即使文件已存在也重新下载 |

下载优先走 Node 的 `fetch`（系统 TLS 栈被限制时 `Invoke-WebRequest` 会报 SSL，Node 自带 OpenSSL 不受影响），失败再回退 `Invoke-WebRequest`。

仓库**不提交** 20 MB 的 `tokenizer.json`：它属于 GLM 上游资产，由脚本按需获取；拿到什么版本由 `-Repo` 决定。

### 3.2 手动（Linux / macOS / 不想跑脚本）

```sh
python -m pip install tokenizers
curl -L -o tokenizer.json https://hf-mirror.com/zai-org/GLM-5.3/resolve/main/tokenizer.json
```

然后把下面配置里的 `tokenizerPython` / `tokenizerFile` 指向实际路径。

## 4. 配置

bundle 已经插入了 `id: memory` 行，要改的是配置：在 profile 的 `cordis.patch.yml` 里写同名行覆盖它。

```yaml
- id: memory
  name: dsh-memory
  config:
    dir: .agents/memory
    maxLines: 200
    maxBytes: 25600
    lineTokenCap: 40
    totalTokenCap: 3000
    tokenizerPython: 'D:\envs\tokenizer\python.exe'
    tokenizerFile: 'D:\data\tokenizers\glm-5.3\tokenizer.json'
```

字段全表与语义见 [README 的配置一节](README.md#配置)。

> `tokenizerPython` / `tokenizerFile` **没有默认值**：插件不内置任何机器路径，两项都必须由 profile 的配置给出。缺任一项时 token 两项上限关闭，启动日志会写明原因，行数与字节上限照旧生效（见 3 节）。

## 5. 升级

- 本仓库更新后：在 profile 目录重跑 `pnpm install`，或 `install.ps1 -ForceInstall`。
- 之后完全重启宿主。web profile 刷新页面即可，但**首次登记新插件必须重启宿主**。
- 版本看 `package.json` 的 `version`；行为变化见 commit 历史。当前 `0.4.0`，测试套件 97 条。

## 6. 卸载与回滚

从 profile 的 `package.json` 删掉 `dependencies` 与 `dsh.profile.bundles` 里的两项，`pnpm install`，重启。

**库不会被删**：`<工作目录>/.agents/memory/` 里的笔记是唯一无法再生的数据，删不删由你决定。
