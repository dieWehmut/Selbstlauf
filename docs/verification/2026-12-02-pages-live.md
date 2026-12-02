# GitHub Pages 生产部署验证（2026-12-02）

本记录确认提交 [`65d138c`](https://github.com/dieWehmut/Selbstlauf/commit/65d138cfcde295760ba38656f5a3ff3fa5397225) 的 WebUI 已部署到 [GitHub Pages 生产地址](https://dieWehmut.github.io/Selbstlauf/)。对应的 [`Deploy WebUI to GitHub Pages` 工作流运行 46795179352](https://github.com/dieWehmut/Selbstlauf/actions/runs/46795179352) 中，`browser`、`build` 和 `deploy` 三项任务均成功。

## 部署结果

| 检查项 | 结果 |
| --- | --- |
| 来源提交 | `65d138cfcde295760ba38656f5a3ff3fa5397225` |
| 工作流状态 | `completed / success` |
| 页面入口 | `https://dieWehmut.github.io/Selbstlauf/` |
| HTTP 状态 | `200` |
| 部署根路径 | `/Selbstlauf/` |
| 页面最后修改时间 | `2026-12-02 02:37:40 UTC` |
| 浏览器复核时间 | `2026-12-02 04:06:12 UTC`（上海时间 12:06:12） |

HTML、JavaScript、CSS、Web App Manifest 和图标都从 `/Selbstlauf/` 子路径返回 `200`。实际页面加载的入口资源为 `/Selbstlauf/assets/index-CgCq9ori.js` 和 `/Selbstlauf/assets/index-NrUoKxrC.css`。

## 响应式视口

| 视口 | 尺寸 | 结果 |
| --- | --- | --- |
| 桌面 | 1440×1000 | `200`，无横向溢出 |
| 平板 | 820×1180 | `200`，无横向溢出 |
| 手机 | 390×844 | `200`，无横向溢出 |

三个视口都加载了标题为 `Selbstlauf Console` 的静态 Pages 演示界面，控制台错误、页面异常、失败请求和 `/api/` 调用均为 0。桌面、平板和手机截图也确认主监控界面可渲染。

## 范围与证据

本次现场检查验证线上 HTML、带哈希的模块与样式资源、部署子路径和三个响应式视口。设置页与主监控面的完整交互已由现有 production-subpath 套件覆盖；本记录不把一次页面加载检查扩展成该完整套件。

证据保存在被忽略的 `tmp/final15/pages-live/` 目录：`workflow.json`、`verification.json`、`index.headers`、`assets.headers`、三张视口截图及覆盖这些文件的 `SHA256SUMS`。后续提交 `529a7eb` 和 `f735644` 只修改测试与文档，没有改变部署中的 WebUI，因此线上部署仍对应 `65d138c`。
