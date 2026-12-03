# Codex 非 GPT 模型压缩（一键安装）

Codex 默认只为 OpenAI 后端准备压缩。用第三方网关跑 Gemini、Claude、DeepSeek 时，
上下文到顶后不会压缩，或者压缩直接报错。这个安装脚本把压缩切回 Codex 自己的
**本地摘要**路径。该路径只要求模型能按普通对话完成摘要，不依赖 OpenAI 专有的 remote
compaction 协议。已实测范围是 WSL 内 codex-cli 0.172.0 搭配 Gemini 类第三方网关；Claude、
DeepSeek 等模型走同一路径，但未逐一单独验证，也不覆盖所有模型或网关。

- Windows 一键安装：`install-codex-compact-windows.ps1`
- Linux 一键安装：`install-codex-compact-root.sh`
- 唯一实现：`scripts/install/codex_compact_config.py`（纯标准库 Python）

## 症状

会话变长后，出现下面任意一种情况：

```text
remote compaction v2 expected exactly one compaction output item, got 0 from 1 output items
```

```text
POST /v1/responses/compact  ->  404 Not Found
```

或者 `/compact` 没有任何效果，上下文到顶时本次会话直接结束。

## 根因

Codex 按 **provider 名称**判断压缩策略。自定义 provider 的 `name` 写成 `"OpenAI"`
时，Codex 认为对端是 OpenAI 官方后端，于是走 OpenAI 专有的 remote compaction v2：

1. 请求里带上 `compaction_trigger` 这类 OpenAI 专有字段；
2. 期望响应里有且只有一个不透明的 `compaction` 输出项。

第三方网关只是代理普通对话模型，会返回普通的 `message` 输出项，于是 Codex 判定
"0 个 compaction 输出项" 并中止本轮。压缩因此永远不生效。

## 修复

在同一个 `config.toml` 里改两处。

### 1. 声明该 provider 使用本地压缩

```toml
[model_providers.OpenAI.capabilities]
remote_compaction = "unsupported"
```

`unsupported` 让 Codex 放弃远程压缩，回到内置的本地摘要实现。它依赖的是模型能否按普通
对话完成摘要，而不是 OpenAI 专有压缩协议。已实测范围是 WSL 内 codex-cli 0.172.0 搭配
Gemini 类第三方网关；Claude、DeepSeek 等模型走同一路径，但未逐一单独验证，也不覆盖所有
模型或网关。

### 2. 让自动压缩阈值真的可达

```toml
model_context_window = 256000
model_auto_compact_token_limit = 230400   # 窗口 × 0.9
```

阈值等于窗口时，Codex 会先撞到硬上限，永远不会提前触发自动压缩。脚本只在
"阈值 >= 窗口"（也就是不可达）时才下调，默认比例 0.9，可用 `--limit-ratio` / `-LimitRatio`
调整，或 `--no-auto-limit` / `-NoAutoLimit` 完全不动这一项。

## 安装

### Windows

```powershell
irm https://raw.githubusercontent.com/dieWehmut/Selbstlauf/main/install-codex-compact-windows.ps1 | iex
```

下载到的入口实现会以 base64 通过 stdin 交给一个子 PowerShell 进程（`-Command -`），既不写出
临时 `.ps1`，也不按路径加载脚本，因此不受 PowerShell 执行策略影响。远端分支仍会把共享的 Python
核心临时写到 `%TEMP%\codex-compact-core-*.py`；正常结束或捕获到异常时会在 `finally` 中尝试删除，
强制终止、写入中途失败或删除失败时可能残留。默认的非 dry-run `apply` 还会写配置、备份和状态，
并尝试安装可选插件；`-SkipPlugin` 可跳过，插件安装失败不会回滚配置。`revert` 不安装插件。

已经 clone 了仓库时，也可以直接以文件方式运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-codex-compact-windows.ps1 -DryRun
```

#### PowerShell 报"因为在此系统上禁止运行脚本"

执行策略（Windows 客户端默认 `Restricted`）只约束**按路径加载并执行 `.ps1` 文件**的情形，
例如 `& .\install-codex-compact-windows.ps1` 或双击运行。

上面的 `irm ... | iex` 一键命令不写临时 `.ps1`，也不按路径加载入口脚本，所以不会触发这个拦截。

如果确实需要以文件方式运行，显式绕过执行策略：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-codex-compact-windows.ps1
```

若企业组策略（`MachinePolicy` / `UserPolicy`）或 AppLocker 直接禁用了 `powershell.exe`
本身，`-ExecutionPolicy Bypass` 也不会生效；此时需要由管理员放行，或在允许的环境中执行。

> 脚本被 `iex` 执行（`$PSScriptRoot` 为空）且失败时，只输出 `Write-Warning` 并设置
> `$LASTEXITCODE`，不会 `exit` 关掉你的 PowerShell 窗口。

### Linux

```bash
curl -fsSL https://raw.githubusercontent.com/dieWehmut/Selbstlauf/main/install-codex-compact-root.sh | sh
```

Linux 脚本改的是**运行它的那个用户**的 `~/.codex/config.toml`，所以普通用户直接 `sh` 即可，
不需要 `sudo`。

如果你习惯 `curl ... | sudo sh`：脚本会自动识别 `$SUDO_USER`，**以原用户的身份重新运行自己**，
改的仍然是原用户的 `~/.codex/config.toml`，不会碰 `/root`。但有两个前提：

- 必须通过根入口 `install-codex-compact-root.sh`（它会把下载内容落盘，才能被重新执行）；
  **不要**把 `scripts/install/linux/install-codex-compact-root.sh` 直接管道给 `sudo bash`，
  那种方式脚本无法重新执行自己，会直接报错并给出正确命令。
- 如果你显式传了 `--config PATH`，或用 `sudo env CODEX_HOME=... ` 传了 `CODEX_HOME`，
  脚本就按你指定的来，不再自动切换用户。


### 网络受限时从本地仓库安装

有些环境（例如 WSL、公司内网）能通 `github.com`、却连不上 `raw.githubusercontent.com`，
`curl | bash` 会在下载核心脚本时失败。这时先克隆仓库，再直接跑仓库里的脚本：

```bash
git clone https://github.com/dieWehmut/Selbstlauf.git
cd Selbstlauf
bash scripts/install/linux/install-codex-compact-root.sh
```

脚本优先使用同仓库的 `scripts/install/codex_compact_config.py`，只有找不到它时才回退到
下载 `raw.githubusercontent.com` 上的副本，所以本地运行不依赖外网。
### 参数

| Windows | Linux | 说明 |
|---|---|---|
| `-DryRun` | `--dry-run` | 只打印 diff，不创建备份，也不改配置/状态/插件；远端入口仍会短暂写删入口或 Python 核心 |
| `-Revert` | `--revert` | 精确撤销上次写入的行 |
| `-LimitRatio 0.75` | `--limit-ratio 0.75` | 阈值改为窗口的 75%（允许 0.5–1.0） |
| `-NoAutoLimit` | `--no-auto-limit` | 只加 capability，不动阈值 |
| `-Config PATH` | `--config PATH` | 指定其它 `config.toml` |
| `-SkipPlugin` | `--skip-plugin` | 不安装 `codex-context-handoff` 插件 |
| `-SkipValidation` | `--skip-validation` | 跳过写前和写后校验；TOML 解析器和 Codex 自检都不可用时校验也会被跳过 |

不带参数的重复执行是幂等的：第二次会打印 `nothing to change`，也不会产生新的备份。

## 它到底改了什么

改动前后（`#` 注释、键顺序、引号风格都会原样保留）：

```diff
 model = "gemini-4-hydrogen"
 model_provider = "OpenAI"
 model_context_window = 256000
-model_auto_compact_token_limit = 256000   # 与窗口相同
+model_auto_compact_token_limit = 230400   # 与窗口相同

 [model_providers.OpenAI]
 name = "OpenAI"
 base_url = "https://gateway.example/v1"
 wire_api = "responses"

+[model_providers.OpenAI.capabilities]
+remote_compaction = "unsupported"
```

具体做法：

1. 从顶层 `model_provider` 读出真正在用的 provider，再定位
   `[model_providers.<provider>]`；没有这个表时只补一个 `capabilities` 子表，
   不凭空造 provider。
2. 逐行编辑，不做 TOML 反序列化重写，所以注释、空行、CRLF、UTF-8 BOM、
   末尾有无换行都不变。
3. `apply` 先校验原文件（除非指定 `-SkipValidation`）。原文件被明确判定无效时，会在创建备份和
   写入前直接拒绝；校验器不可用则继续。备份和写入后，只有原文件通过且改后文件失败时，校验失败
   本身才会触发恢复。配置或状态提交抛出可捕获异常时也会尝试恢复；恢复复制失败时备份仍保留，
   供人工处理。TOML 解析器和 Codex 自检都不可用时，没有校验结果可用来阻止写入。

## 备份、状态与回滚

| 文件 | 作用 |
|---|---|
| `config.toml.bak-compact-<UTC 时间>` | `apply` 改动前的逐字节备份 |
| `.codex-compact-state.json` | 记录本次插入了哪几行，`revert` 靠它精确还原 |

存在改动时，`apply` 先校验原配置（除非指定 `--skip-validation`），再按“创建备份、原子替换配置、
可选的改后校验、原子替换状态”的顺序持久化。备份创建后，配置写入、改后校验或状态提交出现可
捕获异常时，会尝试把备份复制回配置；恢复复制失败或恢复期间进程终止时不保证恢复完整。`revert`
的顺序是原子替换配置、删除状态；它不创建新备份、不校验结果，也不在失败后自动回滚，状态删除
失败会留下“配置已撤销、旧状态仍在”的组合。单次替换是原子的，但 `apply` 和 `revert` 都不是
跨配置和状态的抗崩溃事务；强制终止可能分别留下“配置已改、状态未提交”或“配置已撤销、状态未删除”。

```powershell
# Windows
irm https://raw.githubusercontent.com/dieWehmut/Selbstlauf/main/install-codex-compact-windows.ps1 | iex
# 需要带 -Revert / -DryRun 等参数时用脚本块形式（不写临时 .ps1，也不受执行策略影响）：
& ([scriptblock]::Create((irm 'https://raw.githubusercontent.com/dieWehmut/Selbstlauf/main/install-codex-compact-windows.ps1'))) -Revert
```

```bash
# Linux
curl -fsSL https://raw.githubusercontent.com/dieWehmut/Selbstlauf/main/install-codex-compact-root.sh | sh -s -- --revert
```

`revert` 只撤销自己写过的那几行：如果某行你后来手工改过，它会被跳过并提示，
而不是盖上你的修改。没有状态文件时 `revert` 会明确报错，不会误删配置。`revert` 不创建新备份，
也不校验结果或回滚失败；它先替换配置、再删除状态，删除失败时配置已撤销而旧状态仍可能留下。
已有备份文件与插件注册的 `[marketplaces.*]` 不属于这次补丁，`revert` 不会动它们。

## 顺带安装的插件（可选）

默认会尝试联网安装 [codex-context-handoff](https://github.com/Sunwaycoser/codex-context-handoff)：
在上下文达到阈值时先生成交接文档，再归档旧会话，避免压缩后丢细节。

这个插件默认会在 Windows 弹出一个系统消息框，脚本会把
`~/.codex/codex-handoff.json` 里的 `notify` 写成 `false`：**保留文字提醒，去掉弹窗**，
文件里其余的键原样保留。

`revert` 只撤销压缩配置：它不会卸载插件，也不会还原 `codex-handoff.json` 中的 `notify`。如需恢复弹窗，手工把该键改为 `true`。

装好后需要在 Codex TUI 里执行一次 `/hooks` 信任这些钩子，否则它们不会运行。
不想要插件时加 `-SkipPlugin` / `--skip-plugin`。

## 依赖

- Codex CLI（`@openai/codex`）
- Python 3.8 或更新版本（脚本会依次尝试 `py -3`、`python`、`python3`）

Windows 缺少 Python 时，脚本会提示：

```powershell
winget install --id Python.Python.3.12 -e
```

Linux 缺少 Python 时会给出对应发行版的安装命令（apt / dnf / apk / pacman）。

脚本自身不安装 Python，也不改系统包管理器状态。

## 验证

先看当前状态（不改任何文件）：

```bash
python3 scripts/install/codex_compact_config.py inspect
```

```
config:   ~/.codex/config.toml
provider: OpenAI
  name:    OpenAI
  base_url: https://gateway.example/v1
window:   256000
limit:    230400 (reachable)
compact:  remote_compaction = unsupported
state:    applied 2026-01-01T00:00:00Z by .codex-compact-state.json
```

- `compact:  remote_compaction = unsupported` 表示已切换到本地压缩；
- `limit: ... (reachable)` 表示阈值能在硬上限之前触发；
- 改完 `config.toml` 后要重启 Codex 才生效。

想确认 Codex 真的在读这个键、而不是把未知字段当噪声忽略掉：临时塞一个非法值，Codex
会拒绝启动，并顺带把合法取值列出来。把 `OpenAI` 换成你自己的 provider 名：

```bash
codex app-server --print-startup-config \
  -c 'model_providers.OpenAI.capabilities.remote_compaction="bogus"'
# -> unknown variant `bogus`, expected `unsupported` or `v2`
#     in `model_providers.OpenAI.capabilities.remote_compaction`
```

报错里列出 `unsupported` 与 `v2` 两个合法取值，就说明安装进去的 `unsupported` 是生效的：
Codex 不是忽略未知键，而是真的按这个值决定走本地压缩。

WSL 里的 codex-cli 0.172.0 已按上面这条命令验证过；下面的长会话观察是行为层面的最终确认。

跑一次长会话把上下文填到阈值附近，观察是否出现压缩摘要、会话是否继续，即可确认
Gemini 这类非 GPT 模型也能压缩了。

### 改了配置却还报 remote compaction v2？先重启 app-server daemon

Codex 桌面端与 VS Code 扩展并不直接跑 `codex`，而是连一个长驻进程
`codex app-server --managed-daemon`。它在**启动时**读取 `config.toml`：改动之后只有
MCP 相关配置会热重载（日志里的 `mcp_refresh reasons={UserConfigReloaded}`），
provider 的 `capabilities` 不会重新加载。

所以装好补丁后如果日志里仍然是

```
Error running remote compact task: Fatal error: remote compaction v2 expected
exactly one compaction output item, got 0 from 2 output items
```

说明宿主进程还在用旧配置。重启它即可：

```bash
codex app-server daemon restart      # 旧进程 shutdown，新进程重新读 config.toml
codex app-server daemon version      # 确认 status 是 running
```

判断「到底重启过没有」，直接比进程启动时间和改配置的时间：

```bash
ps -eo pid,lstart,cmd | grep '[m]anaged-daemon'
```

CLI（`codex`、`codex exec`）每次都是新进程，不受这个问题影响 —— 这也是为什么
命令行里试是好的、GUI 里却还在失败。

### 压缩失败怎么定位

诊断信息全在本地，不用猜：

| 位置 | 内容 |
|---|---|
| `~/.codex/logs_2.sqlite` 的 `logs` 表 | `thread_id` / `level` / `target` / `feedback_log_body`，按 `thread_id` 过滤即可还原某次 turn 的完整链路 |
| `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | 会话逐条记录；压缩成功会写入一条 `{"type":"compacted"}` |

典型错误与含义：

- `remote compaction v2 expected exactly one compaction output item` —— 仍在走远程压缩。
  要么补丁没生效（见上一节），要么当前会话绑定的不是打过补丁的 provider。
- `run_auto_compact ... Function call output is missing for call id: ...` —— 历史里有被中断的
  `exec` 调用没有输出（手动中断、子 agent 并发）。`normalize` 会剔除这些悬空调用后继续，
  属于噪音而不是致命错误；压缩成功后它们随旧历史一起被摘要替换。
- `hook: PreCompact Failed` —— `codex-context-handoff` 的钩子要写状态文件，在只读沙箱
  （`-c sandbox_mode="read-only"`）下必然失败，正常会话不会。

判断压缩是否真的发生，看 `rollout` 里 `task_complete` 是否带 `error`，以及最后一条
`token_count` 的 `last_token_usage.total_tokens` 是否从接近窗口值掉下来 ——
CLI 打印的 `context compacted` 只是提示，不足以证明。
## 直接使用核心脚本

安装脚本只是外壳，核心可以单独跑：

```bash
python3 scripts/install/codex_compact_config.py apply  --dry-run
python3 scripts/install/codex_compact_config.py apply
python3 scripts/install/codex_compact_config.py revert --dry-run
python3 scripts/install/codex_compact_config.py revert
```

退出码：`0` 成功，`1` 失败，`2` 参数错误。

## 测试

```bash
python3 tests/test_codex_compact_config.py
```

测试覆盖：注释与格式保留、CRLF/BOM/无末尾换行、幂等、按字节还原、provider 名带空格、
非 UTF-8 配置被拒绝、阈值不可达才下调等。

## 数据安全

- 配置核心只改你自己的 `config.toml`，自身不访问网络、不调用模型，也不改 provider 的 `base_url` 或密钥。
- 默认一键安装器在配置成功后，会调用 `codex plugin marketplace add` / `codex plugin add`
  联网（并经 git）安装第三方 `codex-context-handoff` 插件；加 `-SkipPlugin` / `--skip-plugin`
  可完全跳过。插件安装失败不会回滚已生效的配置。
- `apply` 在有改动且未使用 `--skip-validation` 时会先校验原配置。校验器明确判定原配置无效时，
  会在备份和写入前拒绝；校验不可用时继续。原配置通过而改后失败，或备份后的配置写入、改后校验、
  状态提交出现可捕获异常时，才会尝试从备份恢复。使用 `--skip-validation`、校验器不可用、恢复
  复制失败或进程中断时，不保证自动还原；备份仍会保留供人工检查。
- `revert` 不创建新备份、不校验结果，也不在失败后自动恢复；它先替换配置、再删除状态，状态删除
  失败时配置已经撤销而旧状态仍可能留下。
- `codex_compact_config.py` 只用 Python 标准库，不装第三方包。