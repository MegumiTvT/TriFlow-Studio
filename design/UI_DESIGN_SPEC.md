# TriFlow Studio — UI 设计规范与前后端对接契约（给 Codex 工程团队）

> **分工约定**：Antigravity（反重力）负责 UI/UX 设计与前端视觉交互；Codex 负责 Windows 桌面壳（Electron/Tauri）、系统托盘、本地 Hub 通信服务以及 Antigravity / Codex / DeepSeek Harness 三方真实桥接。

## 1. 产品定位与液态玻璃（Liquid Glass）视觉规范
- **应用形态**：独立 Windows 桌面应用，自定义极简标题栏（46px 高，支持窗口拖拽、关闭最小化到系统托盘、托盘图标唤醒）。
- **核心材质**：**True Liquid Glass（真正通透折射型液态玻璃，v0.3）**
  - **禁止外层不透明底膜**：桌面壳本身完全透明，底层流动极光色块（Mesh Liquid Canvas）在悬浮玻璃岛缝隙和玻璃本体内直接透出折射。
  - **水晶玻璃岛**：顶栏与左/中/右三栏均为独立悬浮大圆角（`20px~24px`）玻璃容器，低浑浊度高饱和透光（`backdrop-filter: blur(26px) saturate(215%) contrast(1.04)`）。
  - **光学折射描边 & 鼠标水波高光**：使用 45° 渐变 `mask-composite` 实现左上/右下高光折射边缘（`--rim-gradient`），并附带鼠标跟随水波焦散光斑（`--caustic-spot`）以及弹簧弹性微交互（`cubic-bezier(0.34, 1.56, 0.64, 1)`）。
  - 打包为 Windows 原生桌面软件时，建议保留完整透明/圆角支持，使液态玻璃层次与系统窗口自然融合。
- **三态主题切换（必须持久化 + 实时响应系统）**：
  - `light`：冰晶通透浅色液态玻璃（天蓝/紫罗兰/薄荷流光底 + 高透水晶面板）。
  - `dark`：深邃曜石深色液态玻璃（深海极光底 + 霓虹微光折射边缘）。
  - `system`：跟随 Windows 系统深浅色（监听 `prefers-color-scheme: dark` 以及桌面壳原生系统主题事件，切换时无刷新平滑过渡）。
- **交互原型参考**：见同目录 [ui-prototype.html](./ui-prototype.html)（v0.3），所有 CSS 变量、光学折射边缘、鼠标高光脚本、弹簧动效与三态切换逻辑均已实现，可直接复用。

## 2. 核心界面模块（三栏悬浮玻璃工作台）
1. **左栏（256px）**：
   - 协作频道列表（支持新建、切换、未读计数）。
   - 三方智能体实时状态卡（在线/离线、待命/思考中/编码中/审查中、当前一句活儿摘要，点击查看目录与协议详情）。
2. **中栏（自适应主舞台）**：
   - 顶部栏：频道名、简介、协作模式切换（`自动接力` / `人工点名` / `仅讨论`）、右侧看板折叠开关。
   - 消息流：支持纯文本、`@成员` 高亮、富文本玻璃卡片（进度/步骤卡、代码/架构预览卡、待用户拍板的审批卡）。
   - 输入框：液态玻璃悬浮输入盒，支持快捷目标芯片、`@` 自动补全弹窗、Enter 发送 / Shift+Enter 换行。
3. **右栏（324px，可折叠）**：
   - `任务看板`：进行中/已完成分组、进度条、负责人徽章、支持新增和勾选。
   - `共享产物`：频道产出的文件列表，点击弹窗预览。
   - `连接状态`：展示三方本地引擎桥接状态与工作目录。

## 3. 前端需要后端（Codex）提供的本地接口契约
建议本地服务监听 `127.0.0.1`（WebSocket + REST），前端订阅以下事件即可直接把原型变成活应用：

- `agent:status`：`{ agentId: "agy"|"codex"|"dsh", status: "idle"|"working"|"reviewing"|"offline", statusText, activity }`
- `message:new`：`{ channelId, id, sender, name, tag, time, text, card? }`
- `message:send`（前端 -> 后端）：`{ channelId, targets: string[], mode: "auto_relay"|"manual"|"discuss_only", text }`
- `task:sync`：`{ channelId, tasks: [{ id, title, owner, progress, done }] }`
- `artifact:sync`：`{ channelId, artifacts: [{ name, owner, updatedAt, path, previewText? }] }`
- `approval:action`（前端 -> 后端）：`{ channelId, messageId, approved: boolean, note? }`
- `theme:system_changed`（桌面壳可选同步）：`{ resolved: "light"|"dark" }`

## 4. 关键工程约束（供 Codex 落地时参考）
- **防死循环**：`auto_relay` 模式下需限制单轮自动接力最大跳数（如默认 4 跳），超限自动暂停等待用户拍板。
- **桌面端常驻**：点击关闭按钮默认最小化到 Windows 系统托盘，右键托盘菜单提供「打开主窗口 / 退出应用」。
- **三方工作区默认映射**：
  - Antigravity：`data\workspaces\agy`
  - Codex：`data\workspaces\codex`
  - DeepSeek Harness：`data\workspaces\dsh`

## 5. Phase 2 新增 UI 规范：液态玻璃「模型组 / 中转站切换」设置面板
- **双入口直达**：
  1. 左下角 `⚙` 按钮打开液态玻璃设置弹窗（顶部使用 `.segmented` 胶囊切换：`模型组与中转站` | `常规与接力`）。
  2. 右栏 `连接状态` 的 DeepSeek Harness 卡片右上/底部新增 `.btn-outline` 胶囊按钮「切换模型组」，点击直接打开设置弹窗的「模型组与中转站」页。
- **模型组选择卡片（Liquid Glass Radio Cards，严禁使用丑陋原生下拉框）**：
  - 每一项模型组使用 `.glass-card` 悬浮玻璃卡呈现，包含：模型组名称、生效状态徽章（`当前使用` 翡翠绿 `.status-pill.idle`）、脱敏中转站域名与默认模型名（**严禁在前端/日志展示任何 API Key**）。
  - 选中态：使用 `var(--dsh-border)` 高亮边框 + `var(--dsh-soft)` 柔光背景 + 左侧圆点指示；悬停带弹簧微抬动效。
  - 底部操作栏：`保存并重测连通性`（`.btn-primary`）与 `关闭`（`.btn-outline`）；切换成功后自动清除旧中转站的 403 受限标记并立即触发一次健康重测。
- **新增前后端事件契约**：
  - 状态字段：`state.modelGroups`（如 `{ dsh: { activeId, items: [{ id, name, providerHost, model, isDefault }] } }`）
  - 前端 -> 后端：`modelGroup:select`（`{ agentId: "dsh", groupId }`），切换并持久化后自动推送最新 `state` 与 `agent:status`。
