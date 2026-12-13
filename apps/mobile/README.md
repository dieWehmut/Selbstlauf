# Selbstlauf Android 客户端

## Android 1.0.3 配对

在电脑上启动 [Windows 手机服务](https://github.com/dieWehmut/Orchester/tree/main/werkzeug/mobile/lan)，打开 Selbstlauf 的「设置 → 手机配对」或[电脑本机的配对页](http://127.0.0.1:48921/pairing)。选择手机可访问的电脑地址，点击显示二维码。在手机上进入「设置 → 电脑配对 → 扫码配对」，核对地址后确认连接。也可输入地址并点击眼睛图标核对配对码。手机浏览器访问电脑局域网地址的根路径只能查看服务状态。请只在可信网络上使用。

从 [GitHub Releases](https://github.com/dieWehmut/Selbstlauf/releases) 下载 Android 正式版。参照[电脑端配置与配对说明](https://github.com/dieWehmut/Orchester/blob/main/werkzeug/mobile/lan/README.md)启动服务。进入「电脑配对」可发现并选择局域网电脑，通过 Tailscale 子网路由时先填电脑内网 IP 再点「刷新设备」。首次配对后启动时会尝试自动重连。在「检查更新」中下载同签名新版并由系统确认安装。

该应用沿用 Orchester 手机端的 Vue + Capacitor 结构、四栏底部导航、圆角卡片和六套深色主题，并使用 Selbstlauf 桌面端相同的霞鹜文楷。它通过独立的 `/remote/v1` 网关连接电脑，不会直接暴露原有 loopback 管理 API。

## 功能

- 保存多台电脑地址，使用电脑显示的十分钟一次性配对码建立连接。
- Android 原生版本使用 Android Keystore 中的密钥加密 bearer token。普通偏好保存电脑地址、名称、当前目标标识和待核对的输入请求 ID，不保存命令文本、终端输出或配对码。
- “控制台”显示看门狗、发现会话和托管智能体窗口状态，可启动或停止看门狗。
- “会话”按 Windows / WSL 与项目根目录分组，可读取记录、暂停、恢复、聚焦电脑窗口并发送提示。
- “智能体”可在电脑真实目录中启动已安装的预设智能体，用 xterm 显示 ANSI/VT 终端、自动同步尺寸、输入、中断、结束和删除窗口。
- 断线时保留终端输出游标，重连只重试读取。重开应用会核对电脑、会话 ID、进程和启动时间，并从电脑重读可用输出。发现会话还会核对线程 ID。原目标消失或不唯一时需要手动重选。主动返回列表会取消自动恢复。401 会停止重试并要求重新配对。
- 同一次终端输入的请求 ID 在该托管窗口内去重。手机未收到回执时会暂停输入，核对电脑上的输出和当前命令行后再清除手机草稿。清除草稿不会撤销已送达电脑的内容。此能力要求电脑端同步更新，电脑上的托管进程和输出缓冲区随服务进程结束而释放。

## 开发

在仓库根目录运行：

```sh
npm install
npm run test --workspace @ai-cli-bypass/mobile
npm run build --workspace @ai-cli-bypass/mobile
npm run build:android --workspace @ai-cli-bypass/mobile
```

浏览器预览：

```sh
npm run dev --workspace @ai-cli-bypass/mobile
```

浏览器预览只在当前页面内存中保存 token；刷新后需要重新配对。Android 构建使用原生凭据插件。

## 连接

省略端口时客户端默认使用 `48921`。在电脑的“设置 → 手机远控”选择“局域网 / VPN”、设置端口并启用；然后在手机“设置 → 电脑设备”输入电脑 IP、手机名称和一次性配对码。网关使用桌面当前服务，可直接控制桌面创建的托管窗口。电脑端可刷新配对码、撤销手机或关闭远控；关闭远控不结束电脑任务。

仅在模拟器或隧道中使用时，保留默认“仅本机”范围。命令行也可运行 `npm --workspace @ai-cli-bypass/cli start -- --remote --remote-bind 0.0.0.0`（先运行根目录 `npm run build`）。局域网连接时使用电脑可达的 LAN/VPN 地址。明文 HTTP 仅适用于可信局域网或 VPN，不应直接暴露到公网。

本机模拟器测试可通过 `adb reverse tcp:48921 tcp:48921` 连接电脑 loopback 网关，然后在应用中输入 `127.0.0.1:48921`。`adb reverse` 只证明模拟器到本机的链路，不能替代物理手机的 Wi-Fi/VPN 验收。

## 原生验证

需要 Java 21、Android SDK 36 和专用测试模拟器。原生测试使用独立 WebView 配置目录，要求模拟器 API 28 或更高。在仓库根目录运行：

```sh
npm run test:android --workspace @ai-cli-bypass/mobile
```

原生测试验证 APK 内的凭据桥接、Keystore 密文及活动重建、无 CORS 原生 HTTP、主题保存。`pairedAppControlsDesktopSessionsAndRealShell` 需要通过 instrumentation 参数 `gateway` 与 `code` 指定一次性测试服务；不提供参数时该远控测试会跳过，不能用其证明远控验收。

Debug APK 位于 `apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`。它用于本机测试；发布版本需要自行配置签名。

### WSL 启动电脑后端，Windows 单独运行模拟器测试

在 WSL 仓库根目录使用已安装的 Node 22 和工作区依赖。以下命令串行测试和构建手机前端，复制资源到 Android 工程，再用随机回环端口测试电脑端。自测不需要模拟器，不占用固定端口或配对码文件。

```sh
npm run build --workspace @ai-cli-bypass/cli
npm run test --workspace @ai-cli-bypass/mobile -- --maxWorkers=1 --minWorkers=1
npm run sync --workspace @ai-cli-bypass/mobile
node scripts/verify/mobile-android-backend.mjs --self-test
```

Windows 从同一份已同步的 `apps/mobile/android` 工程构建并安装两个 APK。以下 PowerShell 示例的序列号必须对应专用模拟器。

```powershell
$serial = 'emulator-5554'
.\gradlew.bat :app:assembleDebug :app:assembleDebugAndroidTest --max-workers=1
adb -s $serial install -r app/build/outputs/apk/debug/app-debug.apk
adb -s $serial install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
```

临验前在 WSL 仓库根目录启动独立后端，保留前台进程。

```sh
node scripts/verify/mobile-android-backend.mjs
```

看到 `Native QA ready` 后，网关在 `127.0.0.1:18083` 等待配对。一次性配对码只写入 `/tmp/orchester-selbstlauf-android.code`，权限为 `0600`，十分钟内使用。每轮测试或过期后按 Ctrl+C 停止并重新启动，获得全新的临时项目和配对码。正常退出会清理本轮创建的项目、Shell、监听和码文件。

Windows PowerShell 从运行后端的同一 WSL 发行版静默读取配对码。示例使用默认发行版，其他发行版需给 `wsl.exe` 加 `-d <发行版>`。不要开启命令跟踪或输出变量值。

```powershell
$code = (wsl.exe --exec cat /tmp/orchester-selbstlauf-android.code).Trim()
if ($code -notmatch '^[0-9]{6}$') { throw '未读取到一次性配对码' }
adb -s $serial reverse --no-rebind tcp:18083 tcp:18083
if ($LASTEXITCODE -ne 0) { throw '未建立测试端口映射' }
try {
    adb -s $serial shell am instrument -w -r `
        -e class 'de.diewehmut.selbstlauf.NativeBridgeTest#pairedAppControlsDesktopSessionsAndRealShell' `
        -e gateway http://127.0.0.1:18083 -e code $code -e script_timeout_ms 30000 `
        de.diewehmut.selbstlauf.test/androidx.test.runner.AndroidJUnitRunner
} finally {
    Remove-Variable code
    adb -s $serial reverse --remove tcp:18083
}
```

单项测试应有该方法的 `INSTRUMENTATION_STATUS_CODE: 0` 和 `OK (1 test)`。将类名后的 `#方法名` 去掉可运行全部四项。假设跳过（`-4`）、崩溃或失败均不计通过。

测试会暂停和恢复模拟发现会话。实际输入使用临时项目内的两个电脑托管 Bash PTY，禁用用户启动文件和 Shell 历史。手机选第二个窗口 A，双击提交 `./mark`。网关会断开约五秒，期间 Shell 继续工作。重连和 Activity 重建后检查同一窗口的输出，再执行 `./check` 读取电脑上的计数，期望 `QA-A-A1-B0`。随后检查 B 没有命令，手机另行启动、结束并删除第三个 Shell。停止后端时应看到 `PASS computer PTY evidence A=1 and B=0`。该测试不启动真实 Codex，也不验证物理手机、跨网连接或电脑服务进程重启。

## Android Studio 本机测试

先在仓库根目录运行 `npm run sync --workspace @ai-cli-bypass/mobile`，再运行 `npm run android --workspace @ai-cli-bypass/mobile`，或直接在 Android Studio 打开 `apps/mobile/android`。

在 Gradle 设置中选择 Java 21，确认 SDK 路径包含 Android SDK 36。工程同步完成后选择 `app` 和目标模拟器，点击 Run。修改 Vue 页面后需要重新运行 `sync`，再在 Studio 中运行；仅点击 Run 不会重新构建网页。

WSL 工程可用 WSL 内的 Android Studio、Java 和 SDK 直接运行。Windows Studio 的 SDK 与 Java 路径应使用 Windows 安装位置；本机 `local.properties` 和 IDE 设置无需提交。

首次启动显示未连接的控制台和四栏导航。需要验证电脑远控时，使用下面的完整旅程，它会提供测试网关和配对码。

已有 APK 与测试 APK 后，可运行完整本机远控旅程：

```sh
ANDROID_SERIAL=emulator-5554 node scripts/verify/mobile-android-live.mjs
```

`SELBSTLAUF_ADB` 可指定 adb 可执行文件。完整脚本在 Linux 或 WSL 上运行，自动使用随机回环端口和上述临时后端，要求四项测试全部通过且电脑端计数正确。它只接受模拟器序列号，保留现有应用数据，退出时关闭测试网关并移除本次反向映射。

## 应用图标

Android 启动器图标和桌面 ICO 共用 `assets/selbstlauf-icon-source.png`。传统图标使用满幅原图；自适应图标把原图置于 108dp 图层中央的 66dp 区域，并向外延展边缘像素，圆形与圆角启动器不会出现棕色边框。启动图也沿用同一张原图。

生成 Android 启动器图标（Python 3 + Pillow，仅生成工具需要）：

```sh
python -m pip install -r scripts/mobile/requirements-icons.txt
python scripts/mobile/generate-icon-assets.py
```

脚本生成五套密度的普通、圆形、自适应前景图及背景色，重复执行输出一致。修改源图时，需同时运行桌面端 `scripts/desktop/generate-icon-assets.ps1` 并更新启动图。然后重新构建并安装 APK，启动器才会显示新图标。

## 模拟器联调记录

2026-12-13 在 Windows Android SDK 的 API 37 模拟器安装 debug APK 与测试 APK，由 WSL 的 `mobile-android-live.mjs` 调用 Windows ADB。4 项原生测试通过。发现的会话为专用测试数据，两个 Bash PTY 在电脑实际运行。网关断开与恢复、Activity 重建后，电脑侧核对 A 终端只执行一次，B 终端没有执行。另行检查了常规 CLI 在 `127.0.0.1:48921` 的启动和短码生成。本次没有操作个人会话，也没有验证实体手机的 Wi-Fi 连接。
