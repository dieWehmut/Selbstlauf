# Selbstlauf 单会话续跑与远程监控

**目标**是让用户选中一条任务，离开电脑后仍能知道它在等什么、上次完成到哪一步、能否继续，以及如何让它停下。控制台可以列出多个会话，但每条自动化规则只绑定一个明确授权的会话。

[Orchester](https://github.com/dieWehmut/Orchester) 负责多 Agent 分工写作、审阅、合稿和人工远程输入。Selbstlauf 负责单个任务的进度、恢复和告警。两者同时观察同一个会话时，人工接管优先，Selbstlauf 暂停自动发送，直到用户重新授权。以下里程碑给出目标行为。

## 目前能证明什么

基线为 [`e24de4f`](https://github.com/dieWehmut/Selbstlauf/commit/e24de4fa907b0bb0ec30fee6abbd1b0ef5fb5685)。本计划接续[早期 watchdog 设计](superpowers/specs/2026-08-19-continuation-watchdog-design.md)。以对应版本的测试和实测记录判断完成度。

| 范围 | 已有实现或证据 | 尚待验证 |
| --- | --- | --- |
| 续跑 | [watchdog](../apps/cli/src/engine/watchdog.ts) 已有静默判断、暂停、冷却和次数限制。[Codex 适配器](../apps/cli/src/codex/codex-adapter.ts) 会跳过匹配不唯一的线程和已结束目标 | 进程崩溃、回执丢失和人工接管后能否保持单次发送 |
| GitHub Pages | [线上演示](https://diewehmut.github.io/Selbstlauf/) 使用模拟状态。[三种视口验收](verification/2026-12-02-pages-live.md) 记录了部署版本和浏览器检查 | 可重放同一条任务从中断到恢复的全过程 |
| 本地 GUI | WebUI 使用 `127.0.0.1:48920`。已有[按主机和项目归组的发现记录](verification/2026-11-12-project-and-application-detection.md) | 展示选中任务的检查点、剩余预算和下一步判断依据 |
| 桌面 | [Windows ConPTY 终止](verification/2026-12-01-conpty-termination.md) 和 [Linux Electron 真实 PTY](verification/2026-12-02-desktop-agents.md) 分别有实测 | Windows 安装版重启后恢复原任务，并校验真实 Codex 会话 |
| Android | [客户端](../apps/mobile/README.md) 使用独立的配对网关，默认关闭。[历史测试](verification/2026-11-10-mobile-remote.md) 覆盖模拟发现会话和真实 Shell PTY | 自托管中继、跨网真机、真实 WSL Codex 线程和设备撤销联测 |

## P0 · 先证明同一个任务能安全继续

1. **绑定和判断。** 用户在本地选中主机、发行版、项目和线程，明确授权续跑并设置次数、时长和预算。静默只触发检查。正在执行、待审批、人工暂停、已完成、预算耗尽或身份不确定时，记录原因并停止自动发送。只有接口支持且目标确实暂停、策略允许恢复时，才可使用 `/goal resume`。普通任务需使用用户明确配置的非空指令。
2. **断点和去重。** 在发送前持久化任务 ID、线程 ID、步骤序号、请求 ID 和待确认状态。收到对应结果后再推进检查点。后台服务重启时先查询原线程与最新一轮状态。结果已存在则跳过，无法确认是否送达则等待人工核对。禁止按最近活动时间换到另一条线程。
3. **退避和停止。** 对明确可重试的 HTTP 429 遵守 `Retry-After`。缺失时从 30 秒起指数退避并加入抖动，单次最多 15 分钟，同一任务只保留一个计时器。重启沿用下次尝试时间。人工暂停或停止立即取消定时发送。连续无进展达到配置上限时告警并等待处理。

**通过条件**：在同一项目启动 A、B 两个隔离测试会话，仅授权 A。分别在发送前、发送后未收到回执、收到回执后三处强制重启服务。核对宿主端记录，A 的同一步最多执行一次，B 收到零条指令。再模拟限流、人工暂停、身份失效和任务完成，确认计时器不会重复创建，暂停或结束后发送数为零。最后用一条真实 WSL Codex 测试线程复核，保留脱敏时间线、版本、结果和失败原因。

## P1 · 自动化脚本与自托管监控

| 工作项 | 实现约束 | 验收场景 |
| --- | --- | --- |
| 脚本 | 本机允许清单固定脚本 ID、版本摘要、工作目录、参数类型和超时。先支持只读进度检查与测试结果摘要。审计只保存发起设备、任务、时间、退出码和脱敏摘要 | 未登记、内容变更、越界路径或参数错误均拒绝。超时可取消，重放同一请求不重复执行 |
| WSL Codex | [控制器](../apps/cli/src/runtime/watchdog-controller.ts) 当前按所选发行版查找 Node 与 CLI 入口。增加原生 Linux 可执行文件识别，分别校验版本、App Server 握手和线程归属 | 分别覆盖 npm 和原生安装、Windows 同名命令、WSL 离线及 `Wsl/E_ACCESSDENIED`。拒绝时明确报告、停止写入。恢复后先核对原线程，无需修改主机权限 |
| 中继 | 工作站主动连接自有服务器。手机与工作站通过加密通道配对，区分只读和控制权限，支持撤销。仅转发最少的状态、事件序号和受限动作。现有 `48921` 网关保留在本机或可信网络 | 手机切换 Wi-Fi 与蜂窝网络后按游标追赶。心跳超时显示离线和最后更新时间。过期、撤销或重放指令不能改变状态 |
| 远程动作 | 默认只读。显式授权后，允许暂停、恢复已选任务、停止自动化和选择已登记脚本。远端不能提交任意命令、改安装配置或添加新脚本 | 控制动作须由工作站确认，超时显示待确认。关闭中继不终止本地任务。区分停止自动化与终止底层进程 |

## P2 · 四端演示与发布验收

四端从 P0 开始共用同一组脱敏事件样例。P2 用一次“测试任务运行、限流、重启、恢复、人工停止”的旅程串联验收。

| 交付端 | 用户能看到或完成的操作 | 发布证据 |
| --- | --- | --- |
| Pages | 在手机和桌面视口重放上述样例，查看每一次决策 | 标明模拟数据，网络记录中无真实工作站或凭据请求 |
| 本地 GUI | 选定唯一线程、预览策略、检查失败原因、人工接管 | 导出可核对的脱敏事件序列和重复动作计数 |
| Windows 桌面 | 安装后启动，关闭窗口进入托盘，重启服务，核对进度并停止自动化 | 记录安装包版本、Windows 与 WSL 版本、重启前后的同一任务 ID 和实际发送次数 |
| Android | 真机异网配对，观察断线重连，暂停、恢复，再撤销设备 | 记录 APK 构建类型、真机型号、网络切换与工作站回执。分别标注模拟器、调试包和签名发布包 |

## 参考实现与取舍

- [Codex App Server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) 用于核对原线程和新一轮执行的语义。[官方远程连接流程](https://learn.chatgpt.com/docs/remote-connections) 用于对照主机在线、设备授权和撤销体验。自托管中继独立实现，不依赖官方私有服务。
- [Ralph](https://github.com/frankbria/ralph-claude-code) 提供退出判定和无进展停止的参考。[LangGraph 检查点](https://github.com/langchain-ai/langgraph/blob/main/libs/checkpoint/README.md) 用于设计会话与恢复点索引。[Temporal 取消示例](https://github.com/temporalio/samples-python/blob/main/hello/hello_cancellation.py) 用于对照心跳与取消行为。
- [Windmill](https://github.com/windmill-labs/windmill) 用于参考参数化脚本和计划触发。[Healthchecks](https://github.com/healthchecks/healthchecks) 用于设计心跳宽限期。[ntfy Android](https://github.com/binwiederhier/ntfy-android) 用于参考手机告警和通知交互。
- [CC Switch](https://github.com/farion1231/cc-switch) 用于参考配置预设和会话查找。[Magpie 候选项目](https://github.com/yetone/magpie) 用于参考服务健康与用量展示。续跑保留用户选定的运行环境和提供方。
