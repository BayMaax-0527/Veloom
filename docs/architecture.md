# Veloom 架构与产品边界总纲

> **更新日期**：2026-12-30 · 已完成 LDCE 去 Prompt 化改造、旧版 v1 记忆内核与 `CoreWorker` 彻底退役及三库解耦收口（详见 §3.0 完整架构图）
> **关联文档**：[主动式轻量脉络 v2](LoomProactiveArchitecture.md) · [脉络记忆升级方案（已落地）](LoomMemoryPlan.md) · [桌面体验升级路线图](DesktopExperienceRoadmap.md) · [脉络历史设计与迁移](LoomDesign.md) · [脉络连续历史回放规范](LoomReplay.md) · [前端工程与设计系统约定](FrontendConventions.md) · [开发待办与路线清单](TODO.md) · [工程铁则](../AGENTS.md)

> **Veloom**（`Vela` 借风 + `Loom` 编织）：以「脉络」为核心的本地优先个人工作代理台。
> **核心理念**：模型厂商竞争底层推理能力，Veloom 做属于用户自己的中立本地工作台——通过持续、只读地梳理多来源工作动态，在「脉络」中沉淀可见可编辑的证据化记忆，将繁杂变化提炼为清晰的待办、判断与可审阅预览，经用户核对并明示授权后通过原通道安全交付。

---

## 1. 产品核心边界（北极星）

### 1.1 唯一核心主闭环

Veloom 的全部架构与功能决策均围绕以下闭环展开：

```mermaid
flowchart LR
  SENSE["1. 多源只读采集（Sense）<br/>工作区 · Office/PDF · 邮箱 · 日历<br/>对话 · Loomi 记录 · CLI/Skill · MCP"]
  SYNTH["2. 脉络归纳与记忆（Synthesize）<br/>增量原件 → 分域理解与事实更新<br/>按适用时间、来源与权限召回"]
  PREP["3. 责任判断与预制（Reason & Prepare）<br/>分别决定工作进度、通知与准备<br/>按需生成建议、文件预览或回信"]
  DELIVER["4. 审阅签发与受控交付（Review & Deliver）<br/>用户核对正文、版本与披露风险<br/>明示授权后经原通道执行并回收回执"]

  SENSE --> SYNTH --> PREP --> DELIVER
  DELIVER -.->|"回执、人工编辑与纠正反哺"| SYNTH
```

### 1.2 核心模块职责边界

| 模块 | 角色 | 职责边界 |
| :--- | :--- | :--- |
| **Loomi（主动助理）** | 持续对话与受控交付 | 一个入口承接主动汇报、手动记录、静默工作和跟进（含自定义云灵形象与快捷小窗）。支持 `⌘F` / `⌘K` 全文检索与历史定位、划词引用追问、零 LLM 离线多格式成果导出，右栏核对建议、依据、文件修订与草稿，每一项交付独立核验和签发。 |
| **Veloom Surface（LoomSurface）** | 内嵌交互面板与离线沙箱 | 常规对话与 Loomi 共用声明式交互面板（`veloom-ui`，基于 `@json-render/core` 薄适配层 + Zod 4 目录，含 7 类 Loomi 建议卡与参数联动图表）及严格离线 CSP 沙箱应用（`veloom-app://sandbox/`）；状态落盘 SQLite（`surface_states`）、右栏双向同步，所有参数引用与离线应用追问均在发送/填入前 fail-closed 复核 `canShare` 与草稿域边界。 |
| **脉络内核** | 原件、记忆与工作 | [Lite v2](LoomProactiveArchitecture.md) 按授权来源增量读取，六表和两份全文索引保存历史。项目对话和定时任务共用检索权限。定时任务不能登记关注。 |
| **对话（Chat & Quick Chat）** | 多引擎深度协作入口 | 平等支持原生官方 CLI（ACP：Antigravity / Codex / Qwen Code / Kimi Code / OpenCode 等）与直连 API（OpenAI 兼容 / Gemini）；代码层全面封禁 Claude CLI 与 Anthropic/Claude 模型；支持快捷输入条、内联语音转文字、按需引用脉络（实例钉扎与原地重发）、历史分支 Fork 与会话自动命名。 |
| **空间（Space & Canvas）** | 本地资产与编辑落地点 | 项目文件树、高保真预览（Markdown 双态编辑 / 思维导图 / PDF / Word / Excel / PPT / 代码 / 媒体）、定点 Diff 修订、Office 成品生成与原地编辑（防 Zip Bomb 限额）、全格式正文检索。 |
| **插件工作台（Skill + MCP + CLI）** | 感官与手脚 | 统一管理标准 Agent Skills（兼容 `~/.agents`、`~/.codex`、`~/.gemini`、项目级及软链接目录，不读取 `~/.claude`）、远程/本地 MCP（含 PKCE OAuth 授权窗口）与本机 CLI 连接器（内置邮箱/日历，模板支持钉钉/飞书/企微/火山，并自动发现本机 `dws` + 技能）。 |
| **定时任务（Schedules）** | 无人值守自动化 | 基于严格 Cron 的项目级定时任务（支持 ACP 与直连 API 双通道），具备全局并发槽位限流（默认 2）、完整 `PermissionPolicy` 与美元预算计费接入、非侵入桌面通知引导与崩溃恢复。 |
| **Loomi 对话与记录** | 连续对话和本机记录 | 全局快捷键唤出轻量对话小窗，主窗口保留原页面。通过「记一条」保存文字、图片与文件，按授权范围整理，复制到项目需要明确选择。 |
| **媒体入口 / 语音输入 / 设置与预算** | 轻量基础设施 | 原生挂载官方图片/视频入口并自动归档；按需从官方源下载且经哈希校验的离线/云端语音转文字；纯本地明暗双主题设置、自动继承系统网络代理、安全权限策略与多币种用量预算熔断。 |

### 1.3 不可逾越的红线与非目标

1. **安全与授权红线**：
   - 所有外部写/发/改动作必须经用户核对、原生确认窗审批与一次性 `permit()` 签发，严禁后台静默外发。
   - 任何本地文件清理均须移入系统废纸篓（`SafeTrash` / `shell.trashItem` / `/usr/bin/trash`），严禁永久删除用户数据。
   - 本地读写严格限制在已授权项目内（`resolveProjectPath` + `O_NOFOLLOW` + `protectedFilePatterns`），拒绝软链接逃逸、命令注入与未经确认的盲覆写。
2. **官方合规与引擎排除红线**：
   - 仅调用官方未修改 CLI（标准 ACP 与公开子命令）或用户自有官方 API Key；严禁反代、抓包、偷读 CLI 认证凭证或访问非官方配额接口。
   - 全链路禁用 Claude CLI、Anthropic 协议、Anthropic 域名与任何 `claude` / `anthropic/` 模型调用（含中转/聚合平台），并停止读取 `~/.claude` 目录与 `claude-plugins-official` 市场（单一策略真源见 `packages/shared/src/BlockedProviders.ts`）。
3. **明确不做（保持克制）**：
   - 不做云端账号托管、闭源商店或社交体系；
   - 不做 Obsidian Vault 文件格式或语法生态兼容（`.obsidian/` / `[[wikilinks]]`），脉络记忆只保存在数据库内；
   - 不做重型手动 Office 套件、重型 BI 仪表盘或低代码编排器。

---

## 2. 技术选型（100% TypeScript 全栈）

| 层面 | 选型 | 说明 |
| :--- | :--- | :--- |
| **编程语言** | **100% TypeScript（ESM）** | 主进程、Worker、Preload、ACP 网关、本地 MCP、UI 与测试脚本统一 `.ts`/`.tsx`，零主包原生 C++ 编译依赖 |
| **桌面运行时** | **Electron + Node 24** | 使用 Node 24 原生 `node:sqlite`、Electron `safeStorage` 钥匙串加密与 `net.fetch`（自动继承操作系统网络代理） |
| **前端界面** | **React 19 + Vite 8 + Radix UI + Lucide** | 极简素雅明暗双主题（中性微蓝灰阶、极细描边、悬浮胶囊滑动动效、全局统一光学悬停提示与毛玻璃弹层） |
| **开放协议栈** | **ACP + MCP + Agent Skills (`SKILL.md`) + `plugin.json`** | 全面基于行业开放协议，支持原生 CLI 与直连模型 API 平等并行 |
| **文档与媒体** | `@xyflow/react` + 自研多布局引擎（导图）、`pdfjs-dist`（含 `cmaps`/`standard_fonts`）、`exceljs`/`jszip`（受限字节流 Office）、按需官方源离线/云端语音识别 | 离线语音引擎与模型均不随主包分发，下载强制 HTTPS + 哈希校验 + 防软链接逃逸解压 |

---

## 3. 总体架构与安全纵深防御

### 3.0 记忆系统与 LDCE 使用框架完整架构图

![Veloom 记忆系统与 LDCE 使用框架完整架构图](assets/VeloomMemoryFrameworkArchitecture.svg)

> 高清矢量源文件：[VeloomMemoryFrameworkArchitecture.svg](assets/VeloomMemoryFrameworkArchitecture.svg)（自适应明暗双主题）。完整覆盖 L1 交互入口、L2 主进程总控与多源只读采集、L3 LDCE 前台双通道（Direct API ⇄ ACP）与后台 17 签名执行平面、L4 Loom Lite 记忆与零向量检索内核、L5 CaMeL/隐私/受控外发纵深安全防线，以及 L6 三库解耦存储（`loom-lite.sqlite` / `state.sqlite` / `actions.sqlite`）与跨版本备份恢复。

```mermaid
flowchart TB
  UI["表现层 (packages/ui)<br/>React 19 + Radix UI<br/>对话 · Loomi · 空间 · 定时任务 · 插件 · 设置"]
  DESKTOP["Electron 主进程 (apps/desktop)<br/>IPC 帧校验 · 安全工具集 · 连接器与受控交付 · 调度与预算熔断"]
  STATE["LiteStateHost (进程内)<br/>维护 loom-core/state.sqlite (meta 单表)<br/>范围授权 · 事件调度 · 导出防重"]
  LITE["LiteAssistant · ActionDelivery<br/>loom-lite.sqlite · actions.sqlite"]
  OFFICE["独立子进程 Worker<br/>CoreOfficeWorker · SpeechWorker"]
  DESKTOP <--> LITE
  DESKTOP <--> STATE
  DESKTOP <-->|"结构化短消息（零密钥穿透）"| OFFICE
  ACP["统一引擎网关 (packages/acp-gateway)<br/>进程组隔离 ACP (agy/codex/opencode 等) + 直连 API (OpenAI 兼容/Gemini)"]
  MCP["内置工作区 MCP (packages/workspace-mcp)<br/>画布选区 · 版本草稿 · 受保护规则拦截的 Office 工具"]
  STORE["配置与插件层 (packages/config-store + plugins/)<br/>原子串行落盘 · 钥匙串加密 · Skills/MCP/CLI 注册表 · PKCE OAuth"]

  UI <-->|"Preload IPC + ownsLoomFrame"| DESKTOP
  DESKTOP <-->|"流式事件 · 权限与 Elicitation"| ACP
  DESKTOP <-->|"只读采集 & 审批外发"| STORE
  ACP <-->|"标准 ACP (stdio 进程组)"| CLI["官方 CLI 进程"]
  CLI <-->|"标准 MCP"| MCP
  MCP <--> DESKTOP
```

### 3.1 全项目安全纵深边界（已审计加固）

- **定时任务安全与预算闭环**：`MainScheduledRuns.ts` 对直连 API（`buildApiWorkspaceToolset`）与 ACP（`scheduledAcpPermission`）双通道统一注入 `PermissionPolicy`（强制校验 `protectedFilePatterns` 与 `shellDenyPatterns`），并完整记录流式费用（`costAmount`/`costCurrency`）接入美元预算熔断；`TaskScheduler` 限制全局最大并发为 2 且后台授权不强抢窗口焦点。
- **Shell 与网络工具防御**：`SecurityRules.ts` 抵御 zsh `=(cmd)` 进程替换、花括号分组 `{ ...; }`、子 Shell `( ... )`、`env -u` 前缀、引号/转义拆分命令名与任意深度嵌套 `$((...))` 替换，并按最小环境变量集以非登录态 `-c` 执行；`WorkspaceToolsExtra.ts` 的 `web_fetch` 在直连模式下逐跳固定已检查的公网 IP 防 DNS Rebinding SSRF，透明代理按[网页与搜索的隧道路由规则](DialogExecutionPlan.md#api-权限与网络复验)固定目标和本地源地址，显式代理模式下支持代理侧解析并禁止内网字面量。
- **Electron 窗口与渲染沙箱**：`MainIpcWorkspace.ts` 与 `IsolatedPdfPrint.ts` 的 HTML→PDF 导出运行于独立临时分区、`data:text/html` + 严格 CSP（`default-src 'none'`）并拦截一切外联与跳转；`SurfaceSandbox.ts` 通过不透明源协议 `veloom-app://sandbox/`、严格离线 CSP、`Permissions-Policy` 全禁及 `will-frame-navigate` 拦截隔离离线应用，宿主二次确认并经 `SurfaceStorage.ts` fail-closed 校验后才填入草稿；`MainWindow.ts` 为 `<webview>` 分区 `persist:veloom-browser` 注册默认全拒权限处理器并同步拦截 `will-redirect`；内置工作区 MCP 强制执行 `protectedFilePatterns` 校验。
- **进程树与供应链安全**：`AcpGatewaySession` 启用进程组隔离（`detached: true`，关闭时清理整个进程组/Windows `taskkill /T /F`）；`SafeArchiveExtract.ts` 为语音与 CLI 安装器提供 HTTPS 强检、强制完整性校验（SHA-512/SHA-256/SHA-1）、`tar -tvzf` / `unzip -Z -l` 零软硬链接逃逸校验与废纸篓原子替换；`SafeOfficeZip.ts` 为主进程 Office 预览与原地编辑强制施加归档体积、条目数、单 XML 与累计解压字节上限防 Zip Bomb。
- **备份脱敏与跨模块同步**：`BackupConfig.ts` / `BackupArchive.ts` / `BackupDatabase.ts` 导出覆盖配置、`plugins.state.json`、`config/plugins/`、`config/skills/`、工作区/会话库表与脉络快照，自动剥离代理 URL 账密、`runtimeEnv.customVars` 及消息 `tool_calls_json`/`blocks_json` 敏感凭据，恢复时收紧 `PermissionPolicy` 并重建 FTS5；所有设置、插件、MCP OAuth、CLI 代理与会话状态变更统一通知 `rt.loomCore` 刷新授权快照。
- **全栈工程与契约基础设施（Wave 1–6）**：
  - **编译期 + 运行时双重 IPC 单一真源**：`IpcContract.ts` 从 `BridgeTypes.ts`（`VeloomApi`）自动推导全部 Invoke/Push 通道契约，`SecureIpc.ts` + `IpcSchemas.ts`（100% 实名 Zod Schema，0 空壳 `z.looseObject({})`）统一拦截未授权帧与原型链污染，`SecureIpcPush.ts` 提供窗口销毁守卫与高频事件节流背压；
  - **跨层韧性、可观测性与进程监督**：`LlmResilience.ts` + `ModelRegistry.ts` 同时支撑 `acp-gateway` 与脉络 `CoreModel.ts` 的指数退避重试、端点熔断与结构化 JSON 提取；`StructuredLogger.ts`（零 `node:*` 跨包脱敏日志门面）对接主进程 `VeloomLogger.ts` JSONL 轮转落盘；`WorkerSupervisor.ts` 统一托管 Office 解析与离线语音子进程重启退避；
  - **数据库迁移前热备份与无损隔离清理**：主库 `DatabaseMigrations.ts` 在 Schema 升级前执行 `VACUUM INTO` 热备份；脉络状态库 `packages/context-loom/src/core/Database.ts` 保持唯一 `meta` 单表结构并在发现旧结构或结构不一致时经系统废纸篓无损隔离重建；`SafeTrash.ts` 在跨平台桌面、无头 Linux CI 与自动化测试沙箱中统一提供零永久删除与零系统弹窗的隔离回收站回退；`I18n.ts` 提供跨包零依赖中英双语类型安全词典。

---

## 4. 当前工程目录结构

```text
Veloom/
├── AGENTS.md                                    # 强制工程铁则（单文件 ≤950 行 / PascalCase / 仅废纸篓清理）
├── README.md                                    # 仓库总览与文档入口
├── docs/
│   ├── architecture.md                          # 本架构与安全边界总纲（唯一架构真源）
│   ├── assets/VeloomMemoryFrameworkArchitecture.svg # 记忆系统与 LDCE 使用框架完整矢量架构图
│   ├── LoomProactiveArchitecture.md             # 主动式轻量脉络定稿
│   ├── LoomMemoryPlan.md                        # Loomi 记忆可靠性、工作衔接、轻量检索与个人技能升级方案（已落地）
│   ├── DesktopExperienceRoadmap.md              # 桌面体验升级路线图（历史检索、划词追问、离线导出与模板）
│   ├── LoomDesign.md                            # 迁移说明与历史设计
│   ├── LoomReplay.md                            # 脉络连续历史回放评测规范与 CLI 用法
│   ├── TODO.md                                  # 当前开发待办与正式放行路线清单
│   └── archive/                                 # 已落地或被后续设计替代的历史提案归档（如 IntelligentUiArchitecture.md）
├── apps/desktop/
│   ├── build/entitlements.mac.plist             # macOS Hardened Runtime 正式签名授权清单
│   └── src/
│       ├── Main.ts / MainRuntime.ts / MainWindow.ts # Electron 主进程生命周期、窗口/Webview 沙箱与托盘
│       ├── MainIpcCore.ts / CoreLoomIpc.ts / MainIpcPlugins.ts / MainIpcPluginAuth.ts / MainIpcWorkspace.ts / MainIpcCliAgents.ts / SettingsSystemIpc.ts
│       ├── Preload.ts                           # 安全上下文桥接 API
│       ├── Database.ts / DatabaseSchema.ts / DatabaseMessages.ts / DatabaseUsage.ts # 主 SQLite 库（项目/会话/消息 FTS/定时任务/多币种账本）
│       ├── DesktopLoom.ts / DesktopLoomScopeOps.ts / LiteStateHost.ts / LiteAssistant.ts / CoreContinuity.ts # 脉络宿主协调、Lite v2 进程内内核与后台连续性
│       ├── CoreAccess.ts / CoreProvider.ts / CoreRoutes.ts / CoreModel.ts / CoreAcpModel.ts / CoreEngineEndpoint.ts
│       ├── CoreConnectors.ts / CoreConnectorCli.ts / CoreConnectorMcp.ts / CoreAutonomousSensor.ts / CoreConnectorProcess.ts
│       ├── CoreSources.ts / CoreOfficeWorker.ts / CoreMail.ts / CoreCalendar.ts / CoreCaptures.ts / CoreCaptureVision.ts
│       ├── CoreDelivery.ts / CoreDeliveryFile.ts / CoreDeliveryMail.ts / CoreDeliveryPlugin.ts / CoreConfirm.ts
│       ├── MainAcpSession.ts / MainAcpPrompts.ts / MainTurnExecution.ts / AcpProviderLaunchRegistry.ts / ScheduledAcpRelay.ts
│       ├── Scheduler.ts / Cron.ts / MainScheduledRuns.ts / TaskPermissions.ts / SecurityRules.ts
│       ├── WorkspaceTools.ts / WorkspaceToolsCommand.ts / WorkspaceToolsExtra.ts / SafeOfficeZip.ts / OfficeInPlaceEditor.ts / Spreadsheet.ts
│       ├── PluginOAuth.ts / PluginAuthWindow.ts / PluginBrowserAuthHelpers.ts / PluginMarketplace*.ts
│       ├── ComputerUseApprovalBridge.ts / ComputerUseMonitorHub.ts / ComputerUseMonitorCapture.ts / ComputerUseKillSwitch.ts
│       ├── SpeechInstaller.ts / SpeechIpc.ts / CliAgentInstaller.ts / SafeArchiveExtract.ts
│       ├── SurfaceSandbox.ts / SurfaceStorage.ts / LoomiBriefExport.ts / LoomiBriefContent.ts / LoomiBriefExportRender.ts / IsolatedPdfPrint.ts
│       └── QuickInbox.ts / CliToolMediaStore.ts / BackupArchive.ts / BackupConfig.ts / BackupDatabase.ts
├── packages/
│   ├── context-loom/src/lite/                   # 检索、综合理解、时钟、准备与动作日志
│   ├── context-loom/src/core/                   # 脉络共享原语、契约、预算、交付护栏与 state.sqlite meta 状态库
│   ├── loomer/                                  # `@loomer/core` 独立上下文与隐私脱敏核心包
│   ├── acp-gateway/src/                         # ACP Client（进程组清理）、官方 CLI 探测、直连 API 流式与外部 MCP 桥
│   ├── config-store/src/                        # 原子串行配置、钥匙串加密、偏好设置与统一插件/技能/MCP 存储（含 StorePlugins/StorePluginFs）
│   ├── shared/src/                              # 共享契约类型、安全路径、目录锁、SafeTrash、SurfaceProtocol/Catalog/Chart、CompactTables、MindmapCore/Diff、时间线与脉络引用协议
│   ├── workspace-mcp/src/                       # 内置本地工作区 MCP Server/Relay（画布草稿与受控 Office 工具）
│   └── ui/src/                                  # React 19 前端组件（含 surface/ 交互面板与离线应用宿主）与 Theme.css 设计系统
├── plugins/
│   ├── connectors/{mail,calendar}/              # 随包内置的邮箱与日历连接器
│   ├── intelligent-ui/                          # Veloom Surface（LoomSurface）内置交互面板与离线沙箱技能规范
│   └── templates/{charts,computeruse,dingtalk,feishu,libreoffice,volcengine,wecom}/ # 经核验的官方 CLI/图表/桌面操控连接器模板
└── scripts/
    ├── Build.ts / PackageDesktop.ts / PackageRelease.ts / VerifyReleaseEnv.ts # 构建、发布预检与多平台封包脚本
    ├── CheckIronRules.ts / CheckArchRules.ts / CheckVisualRules.ts / CheckRegexBaseline.ts / CheckBiomeWarnings.ts
    ├── CheckDocsSync.ts / CheckBundleBudget.ts / CheckSupplyChain.ts / BenchScalePerf.ts # 文档真源、体积预算、供应链与万级消息压测门禁
    ├── ElectronE2eSmoke.ts / CaptureVisualBaseline.ts # 深度 IPC/CSP 无头 E2E 与 34 场景 × 亮/暗双主题 = 68 张截图 BoundingBox 几何视觉基线
    ├── *Regression.test.ts                      # `npm run test:audit` 全量自动化回归套件
    └── loom-eval/                               # `npm run test:loom-eval` 录制回放、30 天历史回放与桌面验收脚本
```

---

## 5. 演进里程碑摘要

| 阶段 | 状态 | 核心交付 |
| :--- | :---: | :--- |
| **M0–M6.5：底座、画布、视觉与早期审计** | ✅ | ACP + 直连 API 双通道、多格式空间预览与 Diff 修订、Cron 调度、媒体官方入口、极简双主题视觉、多币种用量账本与前两轮集成审计加固。 |
| **M8–M9：插件市场、办公交付与语音输入** | ✅ | 左侧插件工作台（统一市场 + 19 项国内官方插件 + 原地登录闭环）、真 Office 生成/原地编辑与多文档对比、全局快捷速记、全格式检索、全套按需官方源语音转文字（含内联声波胶囊与静音自动停录）、CLI 厂商工具隔离与截图隔离。 |
| **脉络核心重写（50 项讨论 + 三项补充定稿）** | ✅ | 彻底退役旧 CoALA / 落盘 Markdown 内核；落地独立 Worker SQLite v3、文档先于推演的段落记忆、星图联动、本人手写承诺、收集箱附件/识图、主动恢复备份、批量审阅与离线 30 天历史回放基座。 |
| **四阶段真实可用重构** | ✅ | 清理历史死代码与废弃 worktree；引入铁则 #3 静态守卫；打通 OpenAI/Anthropic（后续已按项目政策全面封禁）/Gemini/ACP 全引擎平等并发、Skill 驱动自主只读采集与身份自动发现、多通道受控交付，削减核心中文业务正则。 |
| **二次脉络 + 全局安全深度审计闭环** | ✅ | 闭环 18 项脉络真实链路 P0 与 6 项全局安全 P0 + 跨模块衔接断链（ACP 进程池与型号核验、Skill 分节提取与防注入、MCP/邮件/日历/文件补丁容错、定时任务权限与计费、PDF/Webview/Zip/Tar 沙箱与 `web_fetch` SSRF 防御）。 |
| **Wave 1–6 全仓工程与基础设施深化** | ✅ | 落地三层视觉 Token + WCAG AA 门禁、单向架构依赖矩阵（桌面端 0 运行时循环依赖）、100% 强类型 Zod IPC 网关与 `IpcContract.ts` 编译期契约、跨包 `StructuredLogger.ts` / `LlmResilience.ts` / `WorkerSupervisor.ts` / `I18n.ts`、双 SQLite 库迁移前 `VACUUM INTO` 热备、AST 级永久删除拦截、包体积预算、离线供应链审计、万级数据 P95 压测与深度 Electron E2E。 |
| **全项目深度审计与 6 波次全量修复优化闭环（2026-12-20）** | ✅ | 全面清零 6 项 P0、25 项 P1、22 项 P2 缺陷、21 项断链与 22 项逻辑问题（封堵 CUA 审批绕过 / Windows PowerShell 弯引号注入 / `inspectLocalPaths` 越权 / 备份密钥与外键/FTS5 漏洞 / 18 类图表 XLSX 对齐与校验 / Loom Lite 调度与交付竞态 / 前端深链与流式渲染竞态），补齐 macOS Hardened Runtime entitlements、PDF.js cmaps/standard_fonts 与跨平台图标封包、强化供应链/铁则/体积/LoomLite 基准守卫、`package-lock.json` 回归官方源，并按领域拆分 11 个超长模块确保全仓生产代码 ≤ 900 行。 |
| **Veloom Surface（LoomSurface）与桌面体验一阶段升级（2026-12-22）** | ✅ | 落地对话与 Loomi 共用的声明式交互面板（`veloom-ui`）、严格离线 CSP 沙箱应用（`veloom-app://sandbox/`）、SQLite 状态持久化、右栏双向同步、参数引用与 fail-closed `canShare` 复核；同步交付 [桌面体验路线图](DesktopExperienceRoadmap.md) 第一阶段（B4-01 FTS5 历史检索与精确定位、B3-02 划词引用追问与核验转存、B4-02 零 LLM 离线 Markdown/Word/PDF 导出含面板静态快照、B3-04 个人提示词模板 `/tpl`），完成视觉三区卡片对齐、导出弹层重构、离线沙箱零权重默认样式与实测修复闭环。 |
