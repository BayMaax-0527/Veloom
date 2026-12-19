<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/desktop/assets/icons/veloom-icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="apps/desktop/assets/icons/veloom-icon-light.svg" />
  <img alt="Veloom" src="apps/desktop/assets/icons/veloom-icon-light.svg" width="84" />
</picture>

# Veloom

**`Vela`（借风）+ `Loom`（编织）—— 以「脉络」为核心的开源本地优先桌面 Agent 工作台**

**简体中文** · [English](README_EN.md)

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/BayMaax-0527/Veloom?style=flat&logo=github)](https://github.com/BayMaax-0527/Veloom/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/BayMaax-0527/Veloom?style=flat)](https://github.com/BayMaax-0527/Veloom/issues)
![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0-339933.svg)
![TypeScript 100%](https://img.shields.io/badge/TypeScript-100%25%20ESM-3178C6.svg)
![Protocols](https://img.shields.io/badge/Protocols-ACP%20%C2%B7%20MCP%20%C2%B7%20Skills%20%C2%B7%20Computer%20Use-555555.svg)

</div>

---

模型厂商竞争底层推理能力，**Veloom** 做属于你自己的开源中立本地工作台。

Veloom 将 **主动助理 Loomi（轻量脉络）**、**多引擎深度对话（ACP + 直连 API）**、**安全可控的 Computer Use 桌面自动操控**、**多格式文件空间与画布**、**统一插件工作台**与 **项目级 Cron 定时自动化** 整合在同一个本地 Electron 桌面应用中。所有工作记忆与上下文保存在本机 SQLite 数据库；所有外部写入、发信与桌面操控均遵循 **默认只读、人工审阅、明示授权后执行、随时一键急停** 的工程底线。

### 为什么是 Veloom？

| 维度 | Veloom 的设计选择 |
| :--- | :--- |
| **中立多引擎** | 平等接入本机官方 CLI（ACP：Antigravity / Codex / Claude Code / Qwen Code / Kimi Code / Copilot CLI / OpenCode）与直连 API（DeepSeek / OpenAI 兼容 / Anthropic / Gemini），不绑架厂商、不反代、不偷读凭证 |
| **脉络优先（Context Loom）** | 主动助理 **Loomi** 持续只读沉淀跨源上下文，围绕「一件事」收敛复合工作卡并直连右栏审查；与常规对话共享全套工具、技能与无固定截断材料读取 |
| **可视化安全 Computer Use** | 主包 **0 MB 增量**的独立可安装插件，免装第三方桌面端即可后台无障碍树操控本地应用；配备实时画中画浮窗、模拟指针与点击波纹、协议层逐应用审批及 `⌘⇧Esc` 全局急停 |
| **本地优先与安全克制** | 零云端账号托管、系统钥匙串加密、`local_only` 隐私栅栏、外发一次性 `permit()` 签发、以及 AST 强制的「仅系统废纸篓、零永久删除」铁则 |

---

## 界面预览

以下截图均采集自真实 Electron 桌面端运行构建（使用隔离演示工作区数据）：

### 1. Loomi 主动助理与「一事一主卡」右栏审查（浅色主题）
Loomi 持续只读地梳理已授权的工作动态，只在出现值得关注的进展时简短汇报，并围绕「一件事」收敛出一张复合主卡。点开即可在右侧工作台同屏核对决策选项、已独立核验的表格/文件改动预览、外发邮件草稿与原始证据链，确认无误后再签发执行。

![Loomi 主动助理与右栏复合工作卡审查工作台](docs/assets/screenshots/01-loomi-workbench-light.png)

### 2. 多引擎项目对话 + 右栏文档工作台（深色主题）
平等接入原生官方 CLI（ACP）与直连模型 API。对话中默认以单行滚动条收纳多步思考与工具调用（按需展开）、支持一键开关 Loomi 脉络引用，并在右侧工作台同屏浏览与编辑本地项目文件。

![多引擎项目对话与右栏 Markdown 工作台（深色主题）](docs/assets/screenshots/02-chat-workspace-dark.png)

### 3. 空间与多格式画布：交互式思维导图与办公预览（浅色主题）
「空间」以本地项目目录为单一真源，集中管理 Markdown、交互式思维导图（`.vmap`，支持彩虹分支、多种布局与「在此询问 / 以此创作」AI 联动）、代码、PDF 以及 `.docx` / `.xlsx` / `.pptx` 原地无损编辑与可选 LibreOffice 原版式预览。

![空间交互式思维导图画布](docs/assets/screenshots/03-space-mindmap-light.png)

### 4. Computer Use 桌面自动操控：实时画中画监控与逐应用授权（深色主题）
基于开源 MIT 协议的独立 `@deepseek-ai/dsh` 插件（无需安装 DSH 桌面端），默认通过后台无障碍树静默操作已授权桌面窗口、避免打断当前工作。右下角常驻紧凑实时画中画浮窗（多窗口切换、模拟指针与双环波纹、快捷键提示、可展开步骤抽屉、一键放到台前与停止），对话流内联呈现协议层逐应用授权卡片，随时可撤销或 `⌘⇧Esc` 全局急停。

![Computer Use 实时画中画监控与协议层逐应用授权卡片（深色主题）](docs/assets/screenshots/06-computer-use-live-monitor-dark.png)

### 5. 统一插件工作台与「精品推荐」生态市场（浅色主题）
顶部置顶「精品推荐」精选常用增强能力（本地离线语音输入 SenseVoice、Computer Use、LibreOffice 版式引擎、钉钉、飞书、企业微信），同时在一个界面内统一管理标准 Agent Skills（兼容 `~/.agents`、`~/.claude`、`~/.codex`、`~/.gemini` 与项目级目录）、本地/远程 MCP（内置 PKCE OAuth 授权窗）与开放生态市场。

![统一插件工作台与精品推荐插件市场](docs/assets/screenshots/04-plugins-workbench-light.png)

### 6. 项目级 Cron 定时任务（深色主题）
按严格 Cron 时间表运行无人值守巡检、周报汇总或文档归档任务，同时支持 ACP 与直连 API 双通道、细粒度权限授权、全局并发槽位限流、预算熔断与运行记录追溯（定时任务硬禁止调用桌面自动操控）。

![项目级 Cron 定时任务与运行状态（深色主题）](docs/assets/screenshots/05-schedules-dark.png)

---

## 核心闭环

```mermaid
flowchart LR
  SENSE["1. 多源只读采集<br/>工作区 · Office/PDF · 邮箱 · 日历<br/>对话 · Loomi 记录 · CLI/Skill · MCP"]
  SYNTH["2. 脉络归纳与记忆<br/>增量原件 → SQLite + FTS5 证据化记忆<br/>按时间、来源与三层权限召回"]
  PREP["3. 判断与预制成果<br/>区分记忆、进展、提醒与准备<br/>按需产出建议、文件 Diff 或回复草稿"]
  DELIVER["4. 审阅签发与受控交付<br/>核对正文、版本与敏感范围<br/>明示授权后经原通道执行并回收回执"]

  SENSE --> SYNTH --> PREP --> DELIVER
  DELIVER -.->|"回执与人工修订反哺"| SYNTH
```

---

## 核心特性

### 1. Loomi 主动助理与轻量脉络（Loom Lite v2）
- **独立连续对话 + 全局悬浮小窗**：主界面提供独立的 Loomi 连续对话流，支持全局快捷键（`⌥Space`）唤出轻量小窗随时记录、拖入文件或交办任务；支持自定义云灵形象、自定义称呼（标题胶囊原地改名）及关闭主窗后后台驻留。
- **一事一主卡，直连右栏工作台**：后台只汇报高信噪比变化，每项工作聚合为一张复合主卡；点开即可在右栏同屏核对决策依据、原文出处、文件修订 Diff、多对象回复草稿与版本演化，一句话联动重算与修改。
- **与常规对话能力全互通，输出强分野**：Loomi 前台交办与项目对话共享同一执行内核、工作区/右栏活跃画布感知、`@` 文件引用、`/` 技能补全、热保活 ACP 会话池与按需分段材料读取（取消应用层超长文档与 > 8 张图片固定截断），同时保留 Loomi 精炼汇报与卡片收纳的交互体验；所有权限确认以卡片内联在对话流或小窗内完成，不打断全局焦点。
- **透明可纠偏的本地记忆**：基于本地 `SQLite (WAL + trigram FTS5)` 锚定原始切片，随时可在对话中追问依据或口头/手动纠偏。

### 2. 多引擎平等对话（ACP + 直连 API）
- **原生官方 CLI（ACP 协议）**：自动探测并接入本机官方 CLI，支持 **Antigravity、Codex、Claude Code、Qwen Code、Kimi Code、GitHub Copilot CLI、OpenCode** 等引擎；进程组隔离管理，严禁反代、抓包或偷读厂商认证凭证。
- **直连模型 API**：平等支持 **DeepSeek（含 `deepseek-flash` 视觉模型）、OpenAI 兼容、Anthropic、Gemini** 多端点配置，内置流式输出、默认单行折叠的多步思考/工具执行条、热复用 MCP 池、指数退避与端点熔断、会话分支 Fork、自动命名、按需引用脉络与多币种用量/预算熔断。

### 3. 安全可控的 Computer Use（桌面自动操控）
- **独立插件化，免装第三方桌面端，主包 0 MB 增量**：作为独立可安装插件（`veloom.tool.computer-use`）提供；自动复用本机已有 `dsh` 或托管安装开源 MIT 协议的独立 `@deepseek-ai/dsh`（内含 `@deepseek-ai/dsh-cua-mcp` 与预签名 macOS/Windows 原生 Helper）到隔离目录，**无需安装 DeepSeek Harness 桌面客户端**；协议审批桥与底层引擎解耦，预留未来多后端扩展位。
- **后台无障碍树优先，不抢焦点**：默认在后台通过系统无障碍树（Accessibility / UIA）读取与操控目标窗口，优先不将目标应用拉到台前打断用户当前工作，仅在需要视觉确认时截取单窗口画面。
- **实时可视化监控与一键接管**：内置 `312 px` 紧凑实时画中画浮窗（多窗口切换、模拟鼠标指针与双环点击波纹、快捷键徽章、可展开操作步骤抽屉、拖拽/缩放与完成自动收起）；点击「放到台前」时目标窗口呈现钴蓝发光外框，屏幕顶部常驻不抢焦点的运行授权（支持随时撤销）与急停条。
- **四道安全护栏 + 原生 CUA 自动退让**：协议层 MCP `elicitation/create` 逐应用不可绕过审批（`仅允许本次` / `本会话记住` / `拒绝`）、防自我审批硬隔离（严禁操控 Veloom 自身）、密码管理器与 Apple 密码硬拦截、系统设置等高敏应用强制单次确认、`⌘⇧Esc` / `Ctrl+Shift+Esc` 全局急停、定时任务硬禁止，以及面向 ACP CLI 的四重原生 CUA 自动嗅探退让机制。

### 4. 本地空间与办公画布（Space & Canvas）
- **多格式预览与原地编辑**：内置项目文件树、全格式正文检索、Markdown 双态编辑与交互式思维导图（`.vmap`）、代码编辑器（CodeMirror 6）、PDF 预览，以及 `.docx` / `.xlsx` / `.pptx` 预览、定点 Diff 修订与原地无损编辑（内置 Zip Bomb 防护）。
- **可选 LibreOffice 原版式引擎**：支持通过插件一键接入用户本机安装的官方 **LibreOffice（`soffice`）** 作为独立子进程版式引擎，为 `.pptx` / `.docx` 提供像素级原版式 PDF 预览与格式转换（Veloom 不内嵌或分发 LibreOffice 二进制）。

### 5. 统一插件工作台（Agent Skills · MCP · 官方 CLI）
- **「精品推荐」置顶精选**：在插件市场首页集中提供高频桌面增强能力——**本地离线语音输入（SenseVoice）**、**桌面自动操控（Computer Use）**、**LibreOffice 版式引擎**、**钉钉（`dws`）**、**飞书（`@larksuite/cli`）** 与 **企业微信（`@wecom/cli`）**，按需一键安装，保持主包精简。
- **标准 Agent Skills**：统一发现与管理 `SKILL.md` 技能目录，原生兼容 `~/.agents`、`~/.claude`、`~/.codex`、`~/.gemini`、项目级目录与软链接。
- **本地 / 远程 MCP 与内置连接器**：同时支持本地 stdio MCP、远程 HTTP/SSE MCP（内置独立 PKCE OAuth 授权窗）、内置本地工作区 MCP Server，以及内置邮箱（IMAP/SMTP）与系统日历只读连接器；所有采集默认关闭，需在视野设置中显式勾选授权。

### 6. 定时任务与桌面基础设施
- **Cron 定时任务（Schedules）**：项目级周期任务，支持 ACP 与直连 API 双通道、全局并发限流、完整权限策略校验与预算计费，按需检索脉络最新增量素材。
- **离线/云端语音输入与脱敏备份**：所有输入框常驻麦克风入口，未装依赖时轻量引导至「设置 → 语音输入」或插件市场一键安装开源 SenseVoice 本地离线运行时（强制 HTTPS、哈希校验与防软链接逃逸解压，零音频上传）；提供极简明暗双主题、全局代理配置与自动剥离密钥/账密的本地备份恢复。

---

## 安全边界与工程克制

- **本地优先，拒绝云端绑架**：不做云端账号托管、不做闭源应用商店、不上传未授权私有数据；本地密钥使用 Electron `safeStorage` 操作系统钥匙串加密，敏感来源支持 `local_only` 隐私栅栏，阻止外部云模型读取。
- **外发零静默**：所有对外发送邮件/消息、写入外部系统或敏感落盘操作必须经过用户审阅、确认与一次性 `permit()` 签发。
- **Computer Use 最小权限与随时急停**：逐应用协议层审批不可绕过，硬隔离 Veloom 自身及密码管理器/Apple 密码，系统安全与支付场景仅限单次确认，支持 `⌘⇧Esc` / `Ctrl+Shift+Esc` 随时中止全部桌面操控，且定时任务硬禁止调用。
- **系统废纸篓铁则（零永久删除）**：所有面向用户文件与目录的清理均调用系统废纸篓（`SafeTrash` / `shell.trashItem` / `/usr/bin/trash`），并由仓库 AST 守卫强制禁止永久删除调用。
- **纵深沙箱防御**：项目路径越界与 `O_NOFOLLOW` 防护、受保护文件规则拦截、Shell 注入防御、`web_fetch` SSRF 首跳钉扎、强类型 Zod IPC 契约网关（`IpcContract.ts` + `SecureIpc.ts`）。

---

## 技术架构与目录结构

全仓采用 **100% TypeScript（ESM）**，主包零原生 C++ 编译依赖：

- **桌面运行时**：Electron + Node.js 24（原生 `node:sqlite`）
- **前端界面**：React 19 + Vite 8 + Radix UI + CodeMirror 6 + `@xyflow/react` + Lucide
- **工程质量门禁**：Biome 2.6 + Vitest + 深度 Electron E2E + 视觉几何基线 + 离线供应链审计

```text
Veloom/
├── apps/
│   └── desktop/                  # Electron 主进程、Preload、SecureIpc、Loomi 宿主、Computer Use 监控/审批桥、调度器与办公工具
├── packages/
│   ├── acp-gateway/              # 统一引擎网关（ACP CLI 进程池 + DeepSeek/OpenAI/Anthropic/Gemini 直连 API）
│   ├── config-store/             # 原子串行配置、系统钥匙串加密、插件/Skill/MCP 注册表
│   ├── context-loom/             # 轻量脉络内核（SQLite WAL + FTS5、综合理解、准备与交付状态）
│   ├── shared/                   # 跨包契约、IpcContract、ComputerUseTypes、SafeTrash、LLM 韧性、脱敏日志与 I18n
│   ├── ui/                       # React 19 前端界面、Computer Use 实时画中画浮窗与三层视觉 Token 设计系统
│   └── workspace-mcp/            # 内置本地工作区 MCP Server（画布草稿与受控 Office 工具）
├── plugins/
│   ├── connectors/               # 内置邮箱（mail）与日历（calendar）只读连接器
│   └── templates/                # Computer Use / 钉钉 / 飞书 / 企业微信 / 火山引擎 / LibreOffice 官方插件模板
├── scripts/                      # 构建、打包、架构/视觉/铁则/供应链门禁、E2E、压测与全量回归套件
└── docs/                         # 架构总纲、Loomi 与 Computer Use 设计、前端约定、回放规范与路线清单
```

---

## 快速开始

### 环境要求

- **Node.js `>= 24.0.0`**（需要内置 `node:sqlite`）与 `npm`
- **操作系统**：macOS（当前主力开发与本地验证平台）、Windows、Linux（均已接入 CI 校验）
- 至少一项可用推理后端：本机官方 CLI（如 `codex`、`claude`、`agy`、`opencode` 等）或任意 DeepSeek / OpenAI 兼容 / Anthropic / Gemini API Key

### 本地运行

```bash
# 1. 克隆仓库
git clone https://github.com/BayMaax-0527/Veloom.git
cd Veloom

# 2. 安装依赖
npm install

# 3. （推荐）激活本地 pre-commit 门禁钩子
npm run prepare

# 4. 构建后端与前端并启动桌面端
npm start
```

> **按需启用推荐增强能力**：启动后进入左侧 **插件 → 精品推荐**，即可按需一键安装 **本地离线语音输入（SenseVoice）**、**桌面自动操控（Computer Use）**、**LibreOffice 版式引擎** 以及 **钉钉 / 飞书 / 企业微信** 官方连接器。其中 Computer Use 无需预装 DSH 桌面端，安装后按引导完成系统辅助功能权限配置即可使用。

### 常用开发与验证命令

```bash
npm run build              # 完整构建主进程、Worker、Preload 与前端 UI
npm run dev:ui             # 启动前端 Vite 开发服务器
npm run check:rules        # 工程铁则 + 视觉 Token/WCAG + 架构边界 + 正则燃尽 + 文档真源校验
npm run check:supply-chain # 离线锁文件完整性、第三方许可合规与 GitHub Actions 最小权限校验
npm run format:check       # Biome 代码格式检查
npm run lint               # Biome 静态分析（零 error）
npm run typecheck          # 全量及多环境隔离 tsconfig 类型检查
npm run test:ui            # 前端组件 Vitest + Testing Library 测试
npm run test:e2e           # 真实构建产物无头 Electron E2E（IPC / SQLite / 沙箱 / 0 CSP 违规）
npm run visual:baseline    # 亮/暗双主题 18 场景真实组件溢出与 BoundingBox 几何基线校验
npm run test:loom-eval     # 脉络离线录制与历史回放评测
npm run test:audit         # 全量自动化回归测试套件
npm run bench:scale        # 万级消息与脉络记录 SQLite P95 延迟与内存基准压测
npm run check:bundle       # 主进程/前端产物包体积预算检查
```

---

## 项目状态

Veloom 现已以 **`AGPL-3.0-only`** 协议公开开源，当前版本为 **`0.1.0-alpha.1`**。

核心脉络闭环、Loomi 与常规对话能力全互通、独立 Computer Use 插件与实时画中画监控、全套安全审计加固及自动化工程门禁均已落地。正式封包发布前的重点里程碑包括：
- 面向正式签名封包版本的 **15 fps 原生窗口实时视频流**（ScreenCaptureKit / WGC，仅安装 Computer Use 插件时引导录屏授权）
- 连续 30 天真实历史留出回放验证
- 跨平台签名、公证与安装包分发

完整进展与待办详见 [开发待办与路线清单](docs/TODO.md)。

---

## 深入文档

- [AGENTS.md](AGENTS.md) — 工程铁则（单文件 ≤ 950 行 / PascalCase 无 `-` 命名 / 仅废纸篓清理）与提交门禁
- [docs/architecture.md](docs/architecture.md) — 系统架构、模块边界与安全纵深防御总纲
- [docs/LoomProactiveArchitecture.md](docs/LoomProactiveArchitecture.md) — 主动式轻量脉络（Loom Lite v2）架构与存储设计
- [docs/LoomiAgentArchitecture.md](docs/LoomiAgentArchitecture.md) — Loomi 与常规对话共享执行与无截断材料读取方案
- [docs/LoomiParityAndComputerUse.md](docs/LoomiParityAndComputerUse.md) — Loomi 能力全互通、独立 Computer Use 插件与实时可视化监控架构方案
- [docs/FrontendConventions.md](docs/FrontendConventions.md) — 三层视觉 Token、对比度与组件样式规范
- [docs/LoomReplay.md](docs/LoomReplay.md) — 脉络连续历史回放评测规范
- [docs/LoomDesign.md](docs/LoomDesign.md) — 脉络历史设计演进与迁移记录
- [docs/TODO.md](docs/TODO.md) — 当前待办事项与正式放行路线

---

## 参与贡献

项目已正式开源，欢迎通过 [GitHub Issues](https://github.com/BayMaax-0527/Veloom/issues) 反馈缺陷、建议新插件或分享真实工作流场景，也欢迎提交 Pull Request 参与共建：

1. 请先阅读 [AGENTS.md](AGENTS.md) 了解代码铁则（单文件 ≤ 950 行、PascalCase 无连字符命名、仅使用系统废纸篓清理）与架构守卫。
2. 基于最新 `main` 分支创建特性分支，并在提交 PR 前确保 `check:rules`、`check:supply-chain`、`format:check`、`lint`、`typecheck`、`build` 及相关回归测试全部通过。
3. 第三方依赖须保持宽松开源协议（由 `npm run check:supply-chain` 自动校验），不引入强传染或受限第三方库。

---

## 开源协议与版权

Copyright © 2026 [BayMaax-0527](https://github.com/BayMaax-0527)

本项目源码采用 **[GNU Affero General Public License v3.0 (`AGPL-3.0-only`)](LICENSE)** 协议开源：

- **自由使用与独立插件**：个人与企业均可免费下载使用 Veloom；通过标准开放协议（ACP / MCP / CLI / Agent Skills）独立运行的外部工具与插件（包括按需独立安装的 `@deepseek-ai/dsh`、`soffice` 等）不构成对本项目的派生作品。
- **修改与网络服务开源义务**：如果你修改了本项目源码并向外分发，或基于修改后的代码通过网络向第三方提供服务，须按照 AGPL-3.0 协议公开相应源代码。
- **商业双许可与品牌声明**：如需在闭源商业产品或企业私有定制中获得免除 AGPL-3.0 开源义务的商业授权，或需使用 `Veloom` / `Loomi` 品牌名称与图标资产，请通过 GitHub 联系版权方 [@BayMaax-0527](https://github.com/BayMaax-0527)。
