# dsh-memory

给 DeepSeek Harness 的工作区级长期记忆：每个会话工作目录一份，存在 `<工作目录>/.agents/memory/`（或设 `anchor: project` 改为每个 git 仓库一份），`MEMORY.md` 是索引，每条事实一个 markdown 文件。

零 npm 依赖、无构建步骤，纯 ESM；单行 token 闸会调用本机 Python tokenizer 环境，环境缺席时自动放行。

安装与运行环境（profile 登记、`pnpm install`、可选的 tokenizer 环境）见 [INSTALL.md](INSTALL.md)。仓库就是插件源码：`index.js` + `src/`，没有构建产物，也没有运行时依赖。

## 它做三件事

**知道库在哪里。** 默认（`anchor: workdir`）库就在会话的当前工作目录本身：`<工作目录>/.agents/memory`。把 dsh 装在仓库旁的部署目录里、再在仓库里开会话，两边各有一份，互不混用；不在 git 仓库里也有库。设 `anchor: project` 则回到按仓库共享：从工作目录向上找最近的 `.git`，会话在 `packages/app` 里打开时用的仍是仓库根那一份，不会在旁边新建第二份。路径是相对的、随目录移动，不需要任何配置。

**把索引送到模型眼前。** 注入块是一条带自有 source kind 的**持久 user 消息**，内容包含库的绝对路径、写作纪律、以及索引正文（超过 200 行 / 25.6 KB 时截断并附 WARNING）。同一份内容只发一次：下一步会读会话的派生历史，如果最新的记忆块摘要相同就不再追加；索引改了、或者压缩把旧块带走了，就重新发一份。

不用 runtime context 是有实测理由的：dsh 会把所有 runtime context 拼成一个快照，任何一部分变化（一次 `cd`、一次审批切换、一条压缩提醒）就整份重发，一份接近上限的索引会在一次长会话里被复制成好几份。上游 engramory 在 dsh 0.2.1-rc.5 上量到过 13 步里 6 份 20 KB 索引，因此改成了消息。

**硬性守住索引上限。** `ctx.tools.guard()` 是同步、单调的拒绝：一旦返回理由，后面的监听器无法把它改回允许。所以 200 行 / 25.6 KB 在这里是**被拒绝**的，不只是写在提示词里的请求。

单行 token 上限走另一条路：真 tokenizer 是独立进程，同步护栏等不起。`tools/pre-execute` 上的异步闸把写入后的**全文**交给 tokenizer 逐行计数，任何会留下超限行的写入都被拒绝，理由里给出超限行的行号、token 数与截断文本，模型当次就能改短。

## 库长什么样

```tree
- <工作目录>/ .agents/
  - memory/
    - .gitignore        写入时自动创建，内容是 *（自忽略，不进版本控制）
    - MEMORY.md         索引：一行一个指针
    - deploy-target.md  一条事实一个文件
    - test-runner.md
```

`MEMORY.md` 是**目录**，不是正文。每行是 `- [标题](file.md) — 一句话钩子`；笔记本身按需读，不整批注入。

## 安装

手动三步、一键脚本（`scripts/install.ps1`）、验证清单和卸载步骤都在 [INSTALL.md](INSTALL.md)。摘要：登记 `file:` 依赖与 `dsh.profile.bundles` → 在 profile 目录跑 `pnpm install` → 完全重启宿主。

包自带的 `cordis.patch.yml` 会插入 `id: memory` 那一行，不需要手写。profile 用的是 `nodeLinker: hoisted`，`file:` 依赖是**复制**而非软链：改完本仓库源码，必须在 profile 目录重跑 `pnpm install` 才会生效，否则跑的还是旧副本。

tokenizer 环境是可选的（`scripts/setup-tokenizer.ps1`）：解释器与 tokenizer 文件由 profile 的 `tokenizerPython` / `tokenizerFile` 指定，两者缺席只让 token 两项上限失效（启动日志会说明），行数与字节上限照旧。

## 配置

```yaml
- id: memory
  name: dsh-memory
  config:
    dir: .agents/memory
    maxLines: 200
    maxBytes: 25600
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 关掉后不注册护栏也不注入，等价于没装 |
| `dir` | `.agents/memory` | 库目录。相对路径按 `anchor` 解析；绝对路径原样使用（可用于把多个项目指向同一个 vault） |
| `anchor` | `workdir` | 相对 `dir` 锚在哪：`workdir` 是会话工作目录本身；`project` 是最近的 `.git` 祖先（仓库外落不了库） |
| `indexName` | `MEMORY.md` | 索引文件名，只接受文件名不能带路径 |
| `maxLines` | `200` | 索引硬上限（行） |
| `maxBytes` | `25600` | 索引硬上限（字节） |
| `maxIndexBytes` | `1048576` | 单次最多读索引多少字节，防止误指向巨型文件 |
| `lineTokenCap` | `40` | 索引单行 token 上限（GLM-5.3 tokenizer 口径）；0 关闭 |
| `totalTokenCap` | `3000` | 索引总量 token 上限（整段计数）；0 关闭 |
| `tokenizerPython` | 空 | 跑计数的解释器，**必须由 profile 填**；空或计数失败 = token 两项上限关闭 |
| `tokenizerFile` | 空 | 计数加载的 tokenizer.json，**必须由 profile 填**；空或计数失败 = token 两项上限关闭 |
| `injectIndex` | `true` | 不注入索引正文时，仍给出索引文件的绝对路径让模型自己读 |
| `injectSubagents` | `false` | 子会话是否也拿记忆块 |
| `createStore` | `true` | 库不存在时创建目录与 `.gitignore` |
| `gitignore` | `true` | 新建库时写自忽略的 `.gitignore` |
| `rules` | 内置 | 整段替换写作纪律正文，位置与索引照旧 |

## 索引上限怎么判

拒绝的条件是：**写入后仍超顶，且比磁盘上的现文件更大**。

| 调用 | 结果 |
|---|---|
| 写在限额内的整文件写 | 放行 |
| 整文件写让索引超顶且变大 | **拒绝**，报出具体行数/字节与如何压缩 |
| 缩减或持平的整文件写 | 放行 —— 210 → 205 → 198 能逐步压缩 |
| `edit` 带 `old_string`/`new_string` | 按模拟结果判，规则同上 |
| 结果无法模拟的局部编辑（如 `insert`）落在已超顶的索引上 | **拒绝**，并说明「整文件缩减写一律放行」 |
| 结果无法模拟的局部编辑落在健康索引上 | 放行 |
| `read`、`view`、未知工具 | 一律放行 —— 已超顶的索引更不能拦读取 |
| 任何其他文件，包括别的项目里同名的 `MEMORY.md` | 放行 |

比较路径时用的是解析过软链接、且「尚不存在的文件也先算好身份」的键，所以 `../../.agents/memory/MEMORY.md` 和绝对路径是同一个东西；Windows 上折叠大小写。

### 单行 token 闸

`tools/pre-execute` 上的异步闸对**改动后全文**逐行计 token（不是只看新增片段），判定表：

| 情况 | 结果 |
|---|---|
| 全文每行 ≤ 40 tok | 放行 |
| 任一行 > 40 tok | **拒绝**，报出行号、token 数、截断文本，让模型当场改短 |
| 整段 > 3000 tok 且比现文件更大 | **拒绝**，提示把细节沉入 note 或删冷条目 |
| 整段 > 3000 tok 但在缩小 | 放行 —— 允许 3200 → 3100 → 2950 逐步压 |
| 结果无法重建的局部写（缺 `old_string`、`insert_line` 越界） | 放行，交给上面的行 / 字节闸 |
| tokenizer 缺席、超时、输出对不上 | **fail-open**：`logger.warn` 报一次后放行 —— 这是预算闸，不是安全闸 |

token 数来自真 tokenizer（`src/token-count.py` 载入 `tokenizerFile`），不是字符估算：中文约 0.49 tok/字符、英文正文约 0.22，字符数估不准。**逐行计数与整段计数不是一回事**：一行 token 数管单行预算，整段 token 数是索引真正要占的上下文，tokenizer 会跨行合并，所以总量不能用逐行相加代替（本机实测同一段文本 23 vs 25）。计数一次要起 Python 并载入约 20 MB 的 tokenizer（本机约 1.5–2.5 s），所以只在 `MEMORY.md` 的整文件写和可重建的编辑上花这个成本；非索引文件在 basename 预筛就返回，不启进程；tokenizer 配置不全会直接关掉两项 token 上限，不进入这条路径。

计数环境（`tokenizerPython`）只需要 `tokenizers` 一个包；升级它之前先用 `scripts/setup-tokenizer.ps1 -Check` 复验一次（换了 tokenizer 文件要一起验）。

**启用与否由一次真实计数决定，不由路径存在决定。** 启动时插件会拿一段极短文本跑一次 `token-count.py`：解释器缺 `tokenizers`、文件下载不全、JSON 损坏，都会让这次计数失败，于是两项 token 上限关闭、启动日志写出原因，注入文本也不再宣称它们。路径都在但计数失败是最坏的一种情况——模型被告知有预算，而每次写入都 fail-open 放行。

探测是进程级的，跨会话共享。等待它的那一步如果被取消，就立刻放弃等待并且不写记忆块：取消的回合不会打开 step，也不发请求，往里补一条记忆事件只是噪音。探测本身继续跑，供后续步骤和其他会话复用。

## 模型看到什么

记忆块是一条持久 user 消息，来源类型 `memory`，带索引正文的摘要（digest）。**索引变化时，新块以 surface replacement 顶掉旧块**（`surfaceOp: { op: 'replace', startSeq, endSeq }`）：日志里每个版本都在，回放 / 恢复 / fork 都能重建，但 `deriveMessages()` 只派生出一块，所以后续请求里不会同时出现「旧索引 + 新索引」。没有这一步时，被改掉或删掉的那条事实会继续随旧块进入每一次请求。

刷新发生在 `agent/pre-step`，包括**同一轮工具调用之后的续跑步**（那一步没有新入队消息，但仍会发起请求）。0.3.0 之前写坏的会话可能已经有两块以上，第一次接触时更早的块会就地退休：替换成一个空的 `system/message`，dsh 对空 system 节点不产生消息，于是它们从派生历史里消失，而对话本身与被遮蔽的原块都留在日志里。

代价有两条，写在这里免得被当成 bug：替换节点保持它第一次注入的位置（通常在第 2 个节点附近），所以每次索引变化都会让该位置之后的 prompt 缓存失效；一次变化多一条日志事件。

`src/rules.js` 的 `RULES_REVISION` 现在是 4。第 2 版按 Claude Code 2.1.318 实际发出的记忆协议重写：把「该存什么」和「不该存什么」分开，每种类型给出保存时机，并单列一节讲 **怎么用**——包括用户明确说「别用记忆」时不许引用、以及回忆前要验证什么。第 3 版把索引行规范从「~150 字符」换成 token 预算：一行一个决策钩子，目标 ≤30 tok、硬上限 40 tok，细节归 note 文件。第 4 版只陈述这台部署真的能测的上限：tokenizer 不可用时不再宣称 40 / 3000，启动日志同时说明原因。

````markdown
<system-reminder>
Memory store: L:/repo/.agents/memory
Index: L:/repo/.agents/memory/MEMORY.md

Persistent memory for this project is a directory of plain markdown notes. The index
below is a table of contents: one line per note, pointing at a file in the same
directory. It is loaded into every session; the notes are not. Open a note when its
line looks relevant, and treat what you recall as background that may be out of date.

The store directory already exists. Write into it directly; do not create it or check
that it is there.

## Write

Save a fact only when all three hold: it will still be true in a future session, the
repo does not already record it (code, git history, `AGENTS.md`), and it is not a
secret value — record where a secret lives, never the value itself.

Do not save code structure or conventions (readable from the repo), git history or
who changed what (`git log` is authoritative), debugging recipes (the fix is in the
code), anything `AGENTS.md` already states, or state that only matters to this
conversation. These hold even when the user asks directly: if asked to save one of
them, ask what was non-obvious about it and save that answer instead.

…（frontmatter 模板、四类型各自的保存时机、索引行规范与 [[name]] 关联）

## Use

Open a note when its index line looks relevant, when the user refers to earlier work,
or whenever the user asks you to check, recall, or remember. When the user says to
ignore memory, do not apply, cite, compare against, or mention what you remembered.

What you recall is a snapshot of when it was written. Before acting on it, check that
what it names still exists: a path — read the file; a function, flag, or command —
grep for it; anything the user is about to act on — verify first. "The note says X
exists" is not "X exists now". When what you observe contradicts the note, trust the
observation and fix the note.

Memory is for facts that outlive the conversation. Work in progress belongs in the
todo list, and an approach you are still aligning with the user belongs in the plan.

## The index is capped

The index is loaded into every session, so it is capped at
200 lines / 25600 bytes / 3000 tokens overall / 40 tokens per line. This host refuses a write that would grow it past a size cap or leave any line over the line cap.
Compact rather than append: move detail into notes, merge duplicates, archive cold
notes, and keep each line to one short hook (30 tokens) plus its link. A whole-file
rewrite that shrinks the index passes the size caps even while it is over them, so compact step by step — but a long line has to be shortened in the write that leaves it.

## Index (2 lines)

- [Deploy target](deploy-target.md) — ships to L:/srv on Fridays
- [Preferred test runner](test-runner.md) — node:test, not vitest

</system-reminder>
````

## 体检脚本

`scripts/lint-memory.mjs` 不需要模型、不需要 tokenizer，只报告文件系统能回答的事：索引行指向不存在的笔记、笔记没进索引、索引行不是 `- [标题](文件.md) — 钩子` 的形状、frontmatter 缺字段或类型不在四种之内、`name` 与文件名不一致、笔记里断言的绝对路径已不存在、两个库持有同名但内容不同的笔记、以及长时间没更新的条目。

```sh
node scripts/lint-memory.mjs                                    # <cwd>/.agents/memory
node scripts/lint-memory.mjs --roots a/.agents/memory,b/.agents/memory
node scripts/lint-memory.mjs --days 90 --json
```

它回答不了「这条现在还成立吗」——那要去看笔记背后的证据，仍然是一次判断，也是下面 dream 类维护任务唯一不能省的部分。

## 已知边界

**只覆盖 dsh 自己的文件工具。** 护栏认 `write` / `edit` / `str_replace_editor`；用 shell 重定向、`python -c`、MCP 文件工具或外部编辑器写索引都绕过它。这是同类护栏的通病，不是这里的缺陷——兜底是注入块里的纪律。

**token 闸只判能重建结果的写入。** `write`、带 `old_string` 的 `edit` / `str_replace`、以及 `insert`（`insert_line` + `new_str`，与 `str_replace_editor` 同样按行拼接）都会按写入后的全文判定；参数残缺、`insert_line` 越界这类结果重建不出来的调用放行，交给行 / 字节闸。两者都不拦非文件工具，结论与上一条相同。

**单写者假设。** 同一项目开两个会话同时改索引，没有锁，可能丢更新。串行使用没问题。

**只有项目层，没有全局层。** 跨仓库的用户偏好这类事实没有落脚点，这是有意的取舍。要加的话是一个新目录加一段 `dir` 配置，不是重写。

**`.agents/memory` 在仓库里，但默认不进 git。** 因为 `.gitignore` 写的是 `*`。想让记忆随仓库共享，删掉那个文件即可。

**子会话默认不注入。** 子会话为一个任务、一个范围工作，父会话的记忆不是它的上下文；`injectSubagents: true` 可改。

**压缩后可能漏一步。** 压缩把旧块带走后，要等到下一个 `pre-step` 才会补回；那一步的请求不带索引。

## 卸载与回滚

从 profile 的 `package.json` 删掉 `dependencies` 与 `dsh.profile.bundles` 里的两项，`pnpm install`，重启。**库不会被删**：笔记是这里唯一无法再生的东西，删不删由你决定。

## 协议文本的来源

第 2 版协议是照着 Claude Code 2.1.318 实际发给模型的 `# Memory` 段重写的（拆解记录里含上游二进制内容，不随本仓库分发）。

拿过来的三块：

- **拒绝清单**。它把「不该存」写成五条可判断的条目，并补一句「即使用户明确要求也适用；如果被要求存这类东西，先问清楚哪里非显然，存那个」。我们原来是「repo 已记录的不要存」一句，覆盖不到「用户让你记 commit 历史」这类。
- **保存时机**。四种类型原来只有一句话定义，现在每种给出「什么时候该存」。`feedback` 那条尤其关键：确认和纠正一样重要，只记纠正会让模型避开旧错误、但也偏离用户已经认可的做法。
- **使用侧**。原来是「回忆内容可能过期，行动前先复核」。现在换成三条可执行判据（路径就读文件、符号就 grep、用户要动手就先验证），并补上「用户说别用记忆时，不许引用、对比、提及」。

没拿的两块，连带理由：

- **记忆不可变（删旧建新）**。Claude Code 用权限回调禁掉了 `Edit`，代价是改一个错字也要重写整篇。我们的护栏是 `tools.guard()`，只能拒绝、不能改参数，照搬会变成「每次修正都触发一次护栏」，所以保留就地编辑。
- **专用 `memory_*` 工具族**。它在 2.1.318 里存在但在我们抓到的请求里没启用（仍只有 26 个工具）。记忆仍然是 markdown 目录 + 通用文件工具，多一层专用工具换来的是每个请求常驻的 schema 成本，和把检索模型、并发语义提前锁死。

## 与上游 engramory 的关系

[dsh-engramory](https://github.com/tinqiao-oss/engramory) 是这个插件的主要参照：注入方式（消息而非 runtime context）、去重思路、护栏决议表都来自它。区别在于路径——它的库固定在 `.engramory-memory`，这里放在 `.agents/memory`，并且只保留三件必需品，没有侧边栏 UI、角色模式和压缩提醒。协议词汇（四类型、`- [Title](file.md) — hook` 索引行、200 行窗口）两边一致。

## 测试

```sh
node test/all.mjs
```

97 条（Node ≥ 20，不需要 dsh 源码树；找不到 vendored Cordis 时其中 2 条集成测试自动跳过，其余 95 条照跑）：配置兜底（含 token 配置与「0 = 关闭」）、锚点选择、项目根发现、路径身份、截断边界（含「正好 200 行且以换行结尾不算截断」）、护栏决议表（含 `insert` 逐行判定）、token 闸的逐行拒绝 / 整段总量单调 / fail-open 决议表、生效上限与一次真实计数的验证、探测期间取消不留事件、注入去重、索引变化时就地替换、工具续跑步的刷新、多块会话的退休且保留对话、压缩后补发，以及两条在 dsh 自带 Cordis 里真实挂载的集成测试：`agent/pre-step` 提交 waterfall 与 `tools/pre-execute` token 闸 waterfall（找不到 vendor 里的 Cordis 时会跳过）。

## 许可

MIT，见 [LICENSE](LICENSE)。
