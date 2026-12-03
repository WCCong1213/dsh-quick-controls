# dsh-quick-controls（快速刷新 / 快速重启）

侧边栏底部常驻两个按钮，解决"改完插件或服务端代码，按刷新没反应、得手动重启"的麻烦。

- **快速刷新（↻）**：纯前端 `location.reload()`，只重载页面、不动服务。客户端代码（如 `lib/client.js`）改动刷新即生效。
- **快速重启（⟳）**：POST `/quick-controls/restart`，由 detached 助手（**系统 node** 执行，不用 Electron exe 跑脚本）结束 Electron 主进程，等旧 PID 消失并**额外等待单实例锁释放**，再用桌面快捷方式同款的 VBS 包装重新拉起（保留 `WORKBUDDY_BODY_REPORT=1`）。拉起后**验证新主进程真的存在**，失败自动重试最多 3 次；每一步写入 `~/.dsh/quick-controls/relaunch.log`。

## 为什么不用市场上现成的

- 官方可选插件无此项；社区同类是小众项目且不适配本机。
- 本机 `dshmarket` 虽有 `/dsh-market/restart`，但在桌面版被 supervisor 检测默认禁用（`self-restart is disabled for this host`），无法依赖。
- 上次个性化卡片生成的 `quick-restart` 插件 Host 端漏写 `inject: ['webServer']`，激活失败；且其助手用 `taskkill /T /F` 杀 host 子进程，会触发桌面版崩溃恢复弹窗。本插件修正了这两点。

## 路由

- `GET  /quick-controls/status` — 诊断：版本、端口、helper/VBS 是否就位、客户端心跳。
- `POST /quick-controls/alive` — 客户端挂载心跳。
- `POST /quick-controls/restart` — 触发重启；仅接受环回 + `dsh-app://app` 来源。

## 安全边界

- 重启助手只结束 Electron **主进程**（不用 `/T`），不会连带杀死工具子进程或当前会话。
- 信任校验拒绝 `sec-fetch-site: cross-site` 和非环回/非 `dsh-app` 来源。
- GUI 端口随机，助手用当前监听端口等待释放，不写死端口。

## 注意

- 重启期间当前对话会中断，建议在空闲时点击。
- 若重启后 90 秒仍未就绪，按钮会显示错误状态，可手动从桌面快捷方式启动。
