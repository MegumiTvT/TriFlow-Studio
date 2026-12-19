<p align="center">
  <img src="design/app-icon.png" width="96" height="96" alt="TriFlow Studio Icon" />
</p>

# TriFlow Studio v2.2

## 成员开关、上下文监控与并行协作

- **三方成员隐身开关**：可在「设置 → 模型组与中转站」随时关闭任意成员（反重力 / Codex / DeepSeek）；关闭后该成员在左侧栏、输入框 `@` 胶囊与弹窗中完全隐藏，不参与 `@所有人` 与自动接力，同时向在线成员同步已关闭名单（禁止继续向其派活）。
- **三方真实上下文占用**：左侧每个开启成员卡片底部实时展示已用 Token / 上下文窗口进度条（Codex 同步显示轮次进度）。
- **Codex 桌面端工作文件夹归类与自动解锁**：新建桌面端会话时自动匹配对应工作文件夹（`project/list` → `projectId`），不再落入「最近」；每轮完成或绑定后自动 `thread/unsubscribe` 释放桌面端占锁。
- **Windows 实干免沙盒兼容**：可在「设置 → 常规与工作目录」按需勾选（默认关闭，仅在「协同实干」写模式生效；只读模式始终锁定只读），用于规避 Windows 下 Codex `workspaceWrite` 的 `setup refresh had errors`。

## 并行协作与停止

一次点名多位成员时，成员同时执行，先完成的回复先显示。自动接力按批次去重，每四次成员调用后等待确认。发送旁的「⏹ 停止」取消本频道在执行和排队的任务。仅其他频道忙时，点击后可确认全局停止。已经写入的文件不会自动回滚。

在「设置 → 常规与工作目录」中填写外部项目路径，点击「三方共享同一项目目录」，核对三行后保存全部目录。实干模式下，重叠工作区会附加分工约束。黄色卡片提示多位成员回传同一文件或文件在不同完成时点重复变化。每次最多检查 3,000 个目录条目，跳过链接与构建、依赖目录。提醒可能漏报或误报，请自行核对差异。

单次任务默认 1,200 秒，可设 60–3,600 秒。轻量探活为 15 秒，切换模型短句重测为 25 秒。团队共享工作习惯默认留空，填写后会随任务发送给选中的模型。设置保存在本机 data/local-prefs.json，请勿填写敏感信息。

## 工作权限与附件

每个频道默认「只读讨论」。选择「协同实干」后，本机反重力负责拆解、设计和总审查，Codex 负责架构与复杂开发，DeepSeek 负责小型任务。三方默认使用独立目录，也可共享外部项目目录，切换权限对后续调用生效。自定义 HTTP 模型只接收消息和附件，没有直接写本机文件的工具。

点击「📎 附件」、拖入文件或粘贴截图，每个文件不超过 10 MiB，每条消息最多 20 个。点击卡片查看大图或原文。HTML 和 Markdown 按纯文本显示。实干模式下，成员可用 `[[FILE: 文件路径]]` 回传最多五个成果快照。移除待发卡片只取消发送，已上传文件仍保存在本机频道附件箱。可在「设置 → 常规与工作目录」查看本地附件占用、自定义自动保留天数（默认 14 天）与总量上限（默认 500 MB），或一键清理过期/全部附件（聊天文字记录照常保留）。

发送后，本轮及未读共享附件会随接力传给对应模型，含本机路径、文本摘录（合计最多 32,000 字节）和支持的图片。图片不受上游支持时，DeepSeek 尝试一次纯文本请求。请只发送允许分享的内容。「仅讨论」保存在本频道，不调用模型。agy 在只读讨论使用 `plan`、在协同实干使用 `auto`，并通过 `--add-dir` 接收本轮只读副本。引擎权限和只读属性无法替代系统级隔离。

## Codex 桌面端对话

打开设置中的「常规与工作目录」，选择新建对话，或加载近期对话后绑定。默认本地 CLI 使用 [官方 app-server](https://developers.openai.com/codex/app-server/)，新建持久线程并命名为 TriFlow · 频道名。桌面客户端的显示取决于其版本、工作区和列表筛选。正在写入的对话请等待前台完成。关闭桌面端模式后使用独立的 exec 会话。切换工作目录会解除该成员已有绑定。

自动压缩默认只对 API Key 或自定义 provider 生效，阈值为 85 个成功的 Codex 轮次。可改为始终开启或关闭。仅本机 CLI 支持原生压缩，直连 HTTP API 没有原生线程。成功后显示可选本机尾注。配置存入 `data/local-prefs.json`，不随消息或模型请求发送。

**TriFlow Studio** 是一款面向 Windows 的液态玻璃（Liquid Glass）多智能体桌面协同工作台，将 **Antigravity（反重力）**、**Codex** 与 **DeepSeek Harness / 自定义 API（OpenAI & Gemini 兼容）** 三大主力拉进同一个桌面群聊工作台里实时交流、分工接力与管理任务。

## 核心特性

- **True Liquid Glass 液态玻璃界面**：透明外壳 + 底层流动极光 + 悬浮水晶玻璃岛 + 45° 光学折射描边 + 鼠标跟随水波高光 + 水滴弹性微交互。
- **三态主题无缝切换**：支持 `浅色` / `深色` / `跟随 Windows 系统` 实时自动切换。
- **轻量 Windows 原生桌面端**：WinForms + WebView2 原生窗口，无边框标题栏拖拽，点击关闭自动最小化至系统托盘（右键托盘显示/退出），支持内置便携 `runtime/node.exe` 免装 Node 运行。
- **多智能体真·多轮协作**：
  - 支持 `@反重力`、`@Codex`、`@DeepSeek Harness`（`@DeepSeek`）、`@所有人`；
  - 三种协作模式：`自动接力`（默认最多 4 跳防死循环，超限弹审批卡待用户拍板）、`人工点名`、`仅讨论`；
  - 按「频道 × 成员 × 模型」独立持久化原生会话 ID，增量只补发未读群聊消息，避免上下文爆炸；
  - 自动遮蔽 Markdown 代码块/引用内的 `@` 防误触发，禁止 AI 自动广播 `@所有人`。
- **灵活的模型、思考强度与中转站切换**：
  - 左下角 `⚙` 设置弹窗采用对称三栏设计，自动将 Antigravity 同家族模型的思考强度（`低 / 中 / 高 / 极高`）聚合到同一张卡片内一键切换；
  - Codex 支持本机 CLI 模型切换、CLI 思考强度（`默认 / 低 / 中 / 高 / 极高`）调节，以及自定义中转站 API（自动兼容 Chat Completions 与 Responses 协议）；
  - DeepSeek 栏支持自动发现 DeepSeek Harness 模型组，或直接 **`+ 添加自定义 API`**（自动兼容 OpenAI 协议与 Google Gemini 原生 `generateContent` 协议）；
  - API Key 仅保存在本机 `data/custom-providers.json`，前端界面、状态快照与日志永不回传明文密钥。
- **内置任务看板与共享产物**：支持任务增删改与进度条同步、自动提取回复中的代码块作为共享产物、全局 `Ctrl + K` 快捷搜索。

## 快速开始（Windows 10 / 11）

### 前置条件
- Windows 10/11（系统自带 Microsoft Edge WebView2 Runtime）
- Node.js 20+（或将 `node.exe` 放入程序同级 `runtime\node.exe` 目录实现免装 Node 便携运行）
- **按需接入三大智能体（装哪几个就亮哪几个灯，互不阻塞）**：
  - **Antigravity（反重力）**：安装官方 `agy` CLI（`irm https://antigravity.google/cli/install.ps1 | iex`）并登录，自动解锁全部可用模型并聚合思考强度；
  - **Codex**：安装 `@openai/codex` CLI（`npm i -g @openai/codex`），支持在设置中一键切换 GPT-5.4 / GPT-5.3 Codex / GPT-5.2 Codex / o3 与思考强度，或添加自定义 Codex 中转站 API；
  - **DeepSeek / 自定义 API**：安装 DeepSeek Harness，或直接在设置中点击「+ 添加自定义 API」填入任意 OpenAI 兼容接口（如 `https://api.deepseek.com/v1`）或 Google Gemini 原生 API（`https://generativelanguage.googleapis.com/v1beta`）。

### 启动与构建
1. 安装依赖（仅 `ws`）：
   ```powershell
   npm install
   ```
2. 重新编译桌面端 `TriFlow.exe`（需 WebView2 DLL 在同级目录或通过 `build.ps1` 指定 SDK 路径）：
   ```powershell
   .\build.ps1
   ```
3. 直接双击 **`TriFlow.exe`** 启动应用！

### 运行自动化测试
```powershell
node --test tests.mjs
```

## 隐私与安全说明
- 本地 Hub 仅绑定 `127.0.0.1` 随机端口，采用每次启动随机生成的访问凭据校验 HTTP 与 WebSocket Origin。
- 聊天记录、任务与工作目录保存在本机 `data/studio.json`，自定义 API Key 单独保存在 `data/custom-providers.json`，二者均已加入 `.gitignore`，不会随代码提交到 Git 仓库。
