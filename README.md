<p align="center">
  <img src="design/app-icon.png" width="96" height="96" alt="TriFlow Studio Icon" />
</p>

# TriFlow Studio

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
