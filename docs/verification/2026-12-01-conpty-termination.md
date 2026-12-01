# Windows ConPTY 终止与关闭验证（2026-12-01）

本记录验证智能体窗口在 Windows ConPTY 上的结束路径：终止请求、确认 `exited`、读取退出码，再删除窗口。

node-pty 的类型契约规定 Windows 调用 `kill(signal)` 会抛错，因此服务在 `win32` 上只能调用无参数的 `pty.kill()`，也不能向 POSIX 进程组发送信号。单元测试 `Windows PTY termination never sends a POSIX signal to node-pty` 直接锁定该契约。自定义 `SIGKILL` 兜底在 Windows 同样以无参数调用，实际是否终止由 ConPTY 处理。

## 真实 Windows 运行

环境：Windows Node 24.21.0、ConPTY、Windows PowerShell；仓库通过 `\\wsl.localhost` 访问。命令为：

```powershell
Set-Location C:\
& "C:\Users\han\software\node\node.exe" \
  "\\wsl.localhost\Ubuntu-22.04\home\han\project\Selbstlauf\scripts\verify\agent-windows-conpty.mjs" \
  "--tool="
```

仅运行 shell 路径（`--tool=` 跳过 Claude/OpenCode/Codex）。输出：

```text
ok    the service runs natively on Windows (ConPTY host)
ok    the catalog endpoint answers
ok    a shell window started on ConPTY
ok    typed text reached the process and its output came back (2 occurrences)
ok    ConPTY shell accepted the end request (200: {"ok":true})
ok    ConPTY shell confirms a real ConPTY exit (exited/-1073741510)
ok    ConPTY shell closes its exited window (200)

windows ConPTY verification: PASS
```

`-1073741510` 是 `0xC000013A`，即 Windows 的 `STATUS_CONTROL_C_EXIT`。验证不要求退出码为 0，只要求终止后窗口列表报告 `exited` 且退出码为整数。

## 同轮回归

- CLI：560 项，545 通过、15 项平台专用跳过、0 失败。
- Web 组件：433 项通过。
- 移动端：47 项通过。
- 桌面端：177 项通过。
- 真实 Linux PTY 浏览器：38 项通过。
