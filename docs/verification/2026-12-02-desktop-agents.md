# 桌面智能体窗口验证（2026-12-02）

本记录复核 Electron 应用的 checkout 版和 Linux 解包版：主窗口、preload 桥、真实 PTY、Unicode/多行输入、独立子窗口，以及 Claude Code、OpenCode、Codex 三个预设的真实终端界面。

## 环境

| 项目 | 版本 |
| --- | --- |
| 宿主 | WSL2，Linux 6.18.33.2，x86_64 |
| Node | 22.18.0 |
| Electron | 44.4.1 |
| Claude Code | 2.1.322 |
| OpenCode | 1.19.5 |
| Codex CLI | 0.172.0 |

## 结果

| 检查 | 结果 |
| --- | --- |
| 桌面单元测试 | 177/177 通过 |
| checkout Electron PTY | 通过：主窗口、Unicode/多行输入、输出和独立子窗口 |
| 真实智能体窗口 | 通过：Claude Code、OpenCode、Codex 均启动真实进程并画出各自界面 |
| Linux `package:dir` | 通过 |
| 打包后的 Electron PTY | 通过：从解包应用复制出的隔离安装目录启动并通过完整 PTY 往返 |

真实智能体验证输出了三个各自的版本或欢迎界面，命令为：

```bash
export PATH=/home/han/.nvm/versions/node/v22.18.0/bin:$PATH
node apps/desktop/scripts/verify-agents-live.mjs
```

脚本最后输出 `desktop live verification: PASS`。它默认不请求模型，只有传入 `--model` 时才执行 Codex 的模型往返；本次验证的是窗口、进程和 PTY 链路。

## 先前失败的解释

早先的失败日志分成两类，均不是桌面壳自身的回归：

- 一次运行把预设解析到 Windows interop 可执行文件（`/mnt/c/Users/.../claude`）。该宿主返回 `UtilAcceptVsock: accept4 failed 110` 后退出。保留正常 Linux CLI 路径后，三个预设均通过。
- 高压并发运行时，Electron 已在启动，但 Playwright 的 30 秒窗口等待先到期。现在两个脚本把冷启动和窗口等待放宽到 60 秒，把表单触发到启动响应的等待放宽到 120 秒，并用 `Promise.all` 同时等待动作与响应，避免动作失败后遗留一个未被处理的超时 Promise。

## 回归范围

验证使用提交 `22ef7f2` 的隔离工作树，基于当时的 `main`。桌面单元测试、checkout 集成、真实 CLI 界面和 Linux 解包应用均通过。此记录验证的是 Linux Electron 与环境中的 Linux CLI；Windows 安装包和 Windows ConPTY 由独立验证覆盖。
