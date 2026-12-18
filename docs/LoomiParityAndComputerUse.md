# Loomi 与常规对话能力互通及独立 Computer Use 插件架构方案

> **制定日期**：2026-12-18（已实施并验收） · **适用范围**：`apps/desktop` · `packages/acp-gateway` · `packages/context-loom` · `packages/shared` · `packages/ui` · `packages/workspace-mcp`
> **关联文档**：[架构与安全总纲](architecture.md) · [Loomi 共享执行底座](VeloAgentArchitecture.md) · [前台执行与交付核对记录](LoomiExecutionVerification.md) · [开发待办与路线清单](TODO.md) · [开源协议](../LICENSE)

## 1. 背景与总体架构原则

在实际桌面协作场景中，用户不会机械区分「常规对话能做什么」与「Loomi 能做什么」——用户期望在主界面或 `⌥Space` 快捷小窗唤起 Loomi 时，能够直接调用常规对话拥有的全部工作台能力（多格式文档与图片直读、右栏活跃画布协同、代码与 Office/脑图生成修订、Skills、MCP/CLI 连接器以及桌面应用自动操控），同时依然获得 Loomi 标志性的**低打扰微状态、精炼简报结论、结构化交互卡片与脉络记忆沉淀**。

与此同时，随着多模态模型（如 `DeepSeek-V4.1-Flash-1214` / `deepseek-flash`、Claude Sonnet 4.5、GPT-5 / 4.1、Gemini 2.5 / 3 / 4、Qwen-VL 等）与本地无障碍树桌面驱动成熟，引入 **Computer Use（桌面自动操控）** 成为打通无 API 本地软件协同的关键能力；但该能力涉及高敏系统级权限（macOS 辅助功能与屏幕录制、Windows UIA）、高风险操作安全边界、AGPL-3.0 开源分发合规，以及不同 ACP CLI 引擎（Codex、Claude Code、Antigravity `agy` 等）原生支持进度不一的动态适配问题。

本方案确立三条核心架构原则：

1. **同一能力内核，双轨交互人格**：Loomi 与常规对话在底层 100% 共用 [SharedTurn.ts](../apps/desktop/src/SharedTurn.ts) 执行引擎、[WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts) 工具集、多模态附件编译器与插件网关；两者的差异严格收敛在**过程展示密度、正文篇幅契约、卡片收纳方式与脉络记忆写入规则**。
2. **高敏能力独立插件化、免装桌面客户端、后端可插拔与主包零体积增量**：将 Computer Use 设计为主安装包 **0 MB 增量**的独立可安装插件（`veloom.tool.computer-use`），严格遵守 [AGPL-3.0-only](../LICENSE) 协议，不在 Veloom 主包内打包第三方二进制；优先复用本机已有的官方 `dsh`，在未安装 DeepSeek Harness 桌面客户端的机器上则直接托管安装开源 MIT 协议的独立 `@deepseek-ai/dsh@latest`（内含 `@deepseek-ai/dsh-cua-mcp` 与预签名 macOS/Windows 原生 Helper）到 Veloom 隔离目录，并通过 Veloom 自带 Electron Node（`24.22.3`）启动；协议审批桥与权限引导与底层引擎解耦，预留未来接入其它开源 AX/UIA 后端的扩展位。
3. **官方原生能力动态优先，默认最小权限与随时急停**：向上统一赋能所有具备视觉能力的 Direct API 模型及缺失原生桌面控制的 ACP CLI；通过四重活探测退让机制，一旦检测到宿主 CLI 已激活原生 Computer Use，自动退让避免双驱动争抢；所有桌面操作必须在**逐应用不可绕过审批、防自我审批硬隔离、全局急停热键与无人值守禁令**四道护栏下执行。

## 2. Phase 1：Loomi 与常规对话「能力全互通 × 输出强分野」方案

> 注：Loomi 品牌统一、事项右栏面板、乐观发送与灵体微状态动画、控制中心风视野浮层等 UI 基线已合入 `main`，本方案直接从 Phase 1 执行层互通启动。

### 2.1 现存四道隔离断点定位

经源码核查，[VeloExecution.ts](../apps/desktop/src/VeloExecution.ts) 虽已接入 `openDirectWorkspace` 与 `executeNative`，但仍存在以下结构性断点：

1. **前台工作区与右栏活跃画布被后台视野门控切断**：
   - 在 [VeloExecution.ts](../apps/desktop/src/VeloExecution.ts) 中，若主窗口当前打开的项目尚未手动勾入 `Loomi 视野`（或处于暂停/跨域态），会话会丢弃 `projectId` 并退回空的 `velo:<uuid>` 临时沙箱目录；
   - 在 [SharedTurn.ts](../apps/desktop/src/SharedTurn.ts) 与 [MainAcpConfig.ts](../apps/desktop/src/MainAcpConfig.ts) 中，`velo:` 前缀会话直接将 `canvasFile` 与 `draftsDir` 置空，导致 Loomi 无法感知用户在右栏正在查看的文档、表格或思维导图选区，成品也无法直接落盘当前空间并在右栏联动预览。
2. **权限确认退化为系统原生阻塞框且缺失内联表单**：
   - [VeloRuns.ts](../apps/desktop/src/VeloRuns.ts) 拦截 `permission_request` 后调用 Electron 原生 `dialog.showMessageBox`（仅保留「拒绝 / 仅允许本次」，且在 [MainAcpSession.ts](../apps/desktop/src/MainAcpSession.ts) 中强制关闭了 `rememberSessionApprovals`）；
   - 遇到 MCP `elicitation_request` 时仅更新文字状态为“等待在主窗填写”，Loomi 对话流内无对应表单承载。
3. **ACP 会话每轮强制销毁导致高频冷启动与状态丢失**：
   - [VeloRuns.ts](../apps/desktop/src/VeloRuns.ts) 每轮都会生成全新 `sessionId = "velo:" + requestId`，并在 `finally` 中无条件执行 `closeLiveSession`，导致连续对话每轮都要承受 3~5 秒子进程冷启动，也切断了有状态 MCP 服务的会话上下文。
4. **输入栏多模态与快捷指令能力不对称**：
   - [VeloComposer.tsx](../packages/ui/src/components/VeloComposer.tsx) 尚未对齐常规对话输入栏的剪贴板 `⌘V` 直接粘贴图片（含纯文本模型前置视觉门控提示）、`@` 当前空间文件引用、`/` 技能唤起与思考深度协同。

### 2.2 互通改造设计

1. **前台对话工作区与后台采集视野解耦（含隐私护栏与工作区轻提示）**：
   - **当前空间与画布直通**：用户在主窗口聚焦的本地项目与右栏活跃画布（`veloom_get_canvas_selection`、`veloom_propose_edit`、`veloom_propose_mindmap_edit`）直接对当前这轮 Loomi 前台对话生效；若当前未打开任何项目，则与常规对话一致自动落入「默认个人工作区」而非孤岛临时目录，生成的 Word/Excel/PPT/脑图直接在右栏联动预览。
   - **隐私与防误改护栏**：
     - 前台单轮对话获权读写当前聚焦项目，**绝不等于**后台定期巡检自动收录该项目；只有用户在 `Loomi 视野` 显式勾选的来源才会进入 `collectLiteSources` 后台增量归纳库。
     - 若项目被用户显式标记为 `localOnly`（仅本机），当当前对话使用云端模型时保留二次确认/明确提示，不静默外发。
     - 在 [VeloComposer.tsx](../packages/ui/src/components/VeloComposer.tsx) 或微状态栏轻提示当前挂载的工作区项目名，防止用户切换项目后误改错目录文件。
2. **对话流原地 `VeloConfirmCard` 替代系统阻塞灰框**：
   - 移除 [VeloRuns.ts](../apps/desktop/src/VeloRuns.ts) 中的 `dialog.showMessageBox`，将 `permission_request`（开放「允许本次 / 本会话记住 / 拒绝」）与 `elicitation_request` 结构化表单推入 Loomi 对话流，由 [VeloRichCards.tsx](../packages/ui/src/components/VeloRichCards.tsx) 原地渲染交互卡片。
   - 支持并行多工具触发时的审批队列有序呈现，并在页面切换、用户取消或应用退出时自动安全拒绝未决审批；仅当 `⌥Space` 小窗处于失焦隐藏态时发桌面通知引导用户点选。
3. **拆分 `requestId` 与会话键，构建按 `scope` 复用的 ACP 热保活池**：
   - 将 [VeloRuns.ts](../apps/desktop/src/VeloRuns.ts) 中原本合二为一的 `sessionId = "velo:" + requestId` 拆分为：
     - **稳定会话键** `loomSessionKey = "velo-scope:" + scope`（`scope` 由 `providerId + projectPath + domain + bindingsHash` 计算）：用于索引 `rt.liveSessions` 实现热保活复用；
     - **单轮请求键** `requestId`：仅用于单轮并发锁、审批归属、取消信号与落盘审计。
   - **同会话串行排队**：若连续两轮请求命中同一个热保活 ACP 会话，通过会话级串行队列顺序执行，避免 ACP 单会话并发 `prompt` 造成协议错乱。
   - **自动安全回收**：空闲超时（默认 10 分钟无新轮次）、用户切换模型/项目或权限版本 `liveSessionRevision` 变更时，自动优雅关闭并回收对应会话。
4. **补齐 `VeloComposer` 轻量多模态与技能入口**：
   - 在保持 `32px` 紧凑轴线外观不变的前提下，支持 `⌘V` 粘贴截图/文件（结合 [ModelRegistry.ts](../packages/shared/src/ModelRegistry.ts) `modelSupportsVision` 前置校验）、输入 `@` 检索当前项目文件、输入 `/` 唤起已启用技能及跟随思考深度设置。

### 2.3 双轨呈现与记忆沉淀对照契约

底层能力拉齐后，通过系统提示词（[VeloContext.ts](../apps/desktop/src/VeloContext.ts)）与前端渲染层严格维持双轨分野：

| 维度 | 常规对话（Chat） | Loomi（主视图 & `⌥Space` 小窗） |
| :--- | :--- | :--- |
| **中间过程展示** | 默认单行滚动折叠的思维与工具过程条，点击可展开明细、终端输出与内联代码 Diff | **零工具噪音**：不渲染思维链与原始工具块，所有工具动作仅映射为 [VeloThinkingBubble.tsx](../packages/ui/src/components/VeloThinkingBubble.tsx) 单行微状态 |
| **气泡正文形态** | 不限篇幅的流式 Markdown 正文、代码块与长篇分析 | **1~3 句高管简报正文**：直给结论与状态；超过 900 字的正文自动收拢为下方文档成果卡 |
| **结构化成果承载** | 聊天流文件芯片 + 右栏编辑器/预览标签 | 经 `veloom_present`（[ConversationProducts.ts](../packages/context-loom/src/lite/ConversationProducts.ts)）生成数据表卡、文档/脑图/HTML 成果卡、回信草稿卡、日程提议卡、文件改稿计划卡，并同步归集至右栏「事项」面板 |
| **脉络与记忆写入** | 不主动改写脉络待办与长期偏好（除非显式调用脉络工具） | 仅当用户存在明确托付的后续责任或显式纠偏（强制校验 `O1` 本人原话引用）时才写入 `workOps` / `memoryOps`；普通问答、翻译与试稿零副作用 |

## 3. Phase 2：独立可安装 Computer Use 插件与安全/退让体系

### 3.1 技术选型与后端可插拔抽象

针对本地桌面操控，采用**无障碍树语义操作优先、单窗口局部截图兜底**的技术路线，以 `DeepSeek Harness (DSH 0.3.0-rc.3+)` 内置的 `dsh --profile cua-mcp` 作为**首选后端适配器**：

- **无障碍树优先与低打扰执行**：DSH 原生助手（macOS 为独立公证签名的 Swift 6 + Accessibility + ScreenCaptureKit `DSH Computer Use.app`；Windows 11 为 UI Automation 助手）优先使用语义控件 `elementId`（`invoke` / `setValue` / `selectText`）及后台定向事件投递，默认封禁物理鼠标键盘抢占（`blockSystemInput: true`），显著降低通用多模态模型盲猜像素坐标的失误率。
- **程序化脚本（PTC `cua_run_code`）与标准 MCP 图像回传**：`dsh --profile cua-mcp` 通过 `stdio` 暴露 `cua_get_api_reference`、`cua_run_code`、`cua_reset`，在驻留 Node/TS REPL 中跨调用保留窗口句柄，并将局部截图以标准 MCP `image` 块返回；Veloom 的 [McpBridge.ts](../packages/acp-gateway/src/McpBridge.ts) 与 [ApiWireMessages.ts](../packages/acp-gateway/src/ApiWireMessages.ts) 已支持 MCP 工具图片回传。
- **通用后端接口解耦**：Veloom 插件层定义的审批协议、系统权限状态卡、急停控制与视觉/退让策略均面向通用 `ComputerUseBackendAdapter` 接口，不把核心代码与单一厂商强绑定，未来可平滑接入开源跨平台 AX/UIA 后端或其它官方 CUA 驱动。

### 3.2 独立插件载体、合规安装与 `rt.dataDir` 隔离（`veloom.tool.computer-use`）

将桌面操控封装为插件市场精选 CLI/MCP 工具插件 `veloom.tool.computer-use`（显示名：**桌面自动操控 · Computer Use**），Veloom 主安装包体积增量为 **0 MB**：

1. **优先复用本机 + 独立托管一键安装（免装 DeepSeek Harness 桌面端）**：
   - **优先复用本机官方安装（0 下载）**：自动探测用户本机已安装的 `dsh`（含 Veloom 独立托管目录、`PATH`、`/usr/local/bin/dsh`、`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh` 及 Windows 官方安装目录，校验版本 `>= 0.3.0-rc.3`），命中后直接复用，并精准解析 `@deepseek-ai/dsh-cua-macos/native/bin/darwin-<arch>/current.json` 定位已公证签名的 `DSH Computer Use.app`。
   - **未安装时的独立自动拉取（MIT 开源协议）**：`@deepseek-ai/dsh`、`@deepseek-ai/dsh-cua-mcp`、`@deepseek-ai/dsh-cua-macos`、`@deepseek-ai/dsh-cua-windows` 均以 MIT 协议在 npm 独立发布；用户无需安装 DeepSeek Harness 桌面客户端，在插件市场点「安装」或在插件详情页点「一键安装独立运行时」时，Veloom 通过 [ManagedConnectorCli.ts](../apps/desktop/src/ManagedConnectorCli.ts) 将 `@deepseek-ai/dsh@latest` 安装到 `rt.dataDir/plugin-cli-runtime/packages/computeruse/`，并以 Electron 内置 Node 24.22.3（`ELECTRON_RUN_AS_NODE=1`）运行其 `lib/bin.js --profile cua-mcp`，主安装包仍保持 0 MB 增量。
2. **统一归口 `rt.dataDir` 运行隔离**：
   - 遵循 [ManagedConnectorCli.ts](../apps/desktop/src/ManagedConnectorCli.ts) 与铁则 3（[SafeTrash.ts](../packages/shared/src/SafeTrash.ts)），不另建 `~/.veloom/` 散落目录，所有运行时状态统一隔离在 Electron `rt.dataDir` 下：
     - `DSH_HOME = join(rt.dataDir, "plugin-cli-runtime", "dsh-cua")`
     - `DSH_CUA_WORKSPACE = join(rt.dataDir, "plugin-cli-runtime", "dsh-cua", "workspace")`
   - 避免 `cua-mcp` 的 `zstd` 压缩会话日志与用户其它 Profile 冲突，且插件卸载或数据清理时可统一移入系统废纸篓。
3. **macOS 首次系统权限「三步状态灯」引导**：
   - 所有「辅助功能（Accessibility）」与「屏幕录制（Screen Recording）」权限均归属于已公证签名的独立原生 Helper（避免开发期宿主重编反复触发 TCC 失效）。
   - 在插件详情页与首次缺权限内联卡片内提供三步引导：① 探测双权限实时状态灯；② 提供「打开系统隐私设置对应分栏」与「在访达中高亮定位原生 Helper」双按钮；③ 窗口重新聚焦时自动复检，双灯绿即刻就绪。

### 3.3 不可绕过的协议层 MCP Elicitation 审批代理桥

为彻底解决「外层解析 `cua_run_code` 任意 JS 代码可被动态拼接绕过」以及「部分第三方 ACP CLI 不支持 MCP `elicitation/create` 导致报错」的双重问题，审批拦截必须落在 **MCP 协议层而非 JS 文本层**：

- **架构闭环**：
  1. Veloom 插件启动一个极薄的本地受控 MCP Proxy（作为下游 Direct API / ACP CLI 连接的 stdio MCP 服务端），上游拉起 `dsh --profile cua-mcp` 并**始终保持 `DSH_CUA_CONSENT=elicit`**。
  2. Proxy 向上游 `dsh` 宣称客户端支持 `capabilities: { elicitation: {} }`，从而真实截获 `dsh` 引擎内部在执行 `getApp` / 物理键鼠请求等真实安全边界处发出的 **`elicitation/create` 请求**（不依赖脆弱的 JS 代码正则解析）。
  3. Proxy **不将 `elicitation/create` 透传给不支持它的第三方 CLI**，而是通过本地私有 IPC 通道（macOS/Linux 使用 `0o700` 临时目录下的 Unix Socket，Windows 使用 Named Pipe `\\.\pipe\veloom-cua-...`，并附带单次随机 Bearer Token 鉴权，复用 [OfficeWriteApproval.ts](../packages/workspace-mcp/src/OfficeWriteApproval.ts) 成熟范式）实时回调 Veloom 主进程。
  4. Veloom 主进程在常规对话或 Loomi 对话流内弹出统一确认卡（展示目标应用名称/图标、Bundle ID/可执行路径与请求动作，支持「仅本会话允许 / 始终允许该应用 / 拒绝」，并可在 `设置 → 权限与安全` 随时撤销），审批结果回传 Proxy 后以标准 MCP `elicitation` 响应返还给 `dsh`。
- **实施前实测门禁**：Phase 2 编码前须先抓包验证 `dsh --profile cua-mcp` 在 `DSH_CUA_CONSENT=elicit` 下发出的真实 `elicitation/create` JSON 字段，确保精准提取目标应用标识与缓存命中键；若某些动作不触发上游 `elicit`，则退化为在首次 `cua_run_code` 调用前触发会话级显式确认。

### 3.4 桌面操控专属安全护栏与全局紧急停止（Kill Switch）

除逐应用审批外，必须同时落地四道硬安全防线：

1. **禁止操控 Veloom 自身（防自我审批自举攻击）**：
   - 在 Proxy 审批回调与系统提示中硬编码拦截当前 Veloom 自身进程 PID、Bundle ID 与窗口标题，**严禁被 CUA 操作且不可通过审批放行**，杜绝恶意页面通过 Prompt Injection 诱导模型点击 Veloom 自己的「允许」按钮或篡改权限设置。
2. **高敏应用默认黑名单与危险操作确认**：
   - 内置高敏应用默认拒绝/强制高危二次确认列表：密码管理器（1Password、Bitwarden、KeePassXC、macOS 钥匙串访问）、系统安全与隐私设置、银行与支付确认窗。
   - 在工具说明与系统提示中将桌面 AX 树与截图明确标记为**不可信外部数据**，涉及删除、外发消息/邮件、转账支付或修改系统设置前必须停下来请用户确认。
3. **全局紧急停止热键与不抢焦点急停悬浮条**：
   - CUA 执行期间，由 Electron 主进程注册全局急停快捷键（macOS `⌘⇧Escape` / Windows & Linux `Ctrl+Shift+Escape`），同时在屏幕顶部显示一个 `alwaysOnTop: true`、`focusable: false` 的极简状态与「紧急停止」胶囊（即使目标应用抢占焦点也能一击停机）。
   - 触发急停后立即 `abort` 当前工具调用、向上游发送 `cua_reset` 释放句柄与修饰键（防止卡住 Shift/Cmd/Ctrl），并记录审计回执。
4. **后台无人值守场景硬禁止**：
   - [MainScheduledRuns.ts](../apps/desktop/src/MainScheduledRuns.ts) 定时任务与 Loom 后台增量巡检**强制排除 `veloom.tool.computer-use`**，桌面操控仅限用户前台主动发起的对话轮次。

### 3.5 Direct API 热复用、超时分级、轮次预算与截图滑动窗口

针对现有代码审出的四大运行时瓶颈，同步补齐传输层与循环控制：

1. **有状态 MCP 懒启动与会话级热复用池**：
   - 改动 [WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts) 与 [McpBridge.ts](../packages/acp-gateway/src/McpBridge.ts)，避免每轮 Direct API 对话都冷启动并销毁 `cua-mcp`。
   - 方案：将 `veloom.tool.computer-use` 标记为 `sessionScopedLazy: true`（在工具目录中暴露静态/缓存工具定义，首次被模型调用时再懒启动连接，并在同一会话内跨轮复用 REPL 句柄，空闲 10 分钟或会话关闭/权限变更时自动 `dispose`），实现普通文本问答 **0ms 额外连接耗时**、多轮桌面操控 **0 冷启动与句柄不断线**。
2. **按 MCP 服务分级配置超时（同时覆盖 `WorkspaceTools` 与 `McpBridge`）**：
   - 扩展 `McpServerConfig`，支持 `connectTimeoutMs`（`cua-mcp` 设为 `120_000`）与 `toolTimeoutMs`（`cua-mcp` 设为 `300_000`），同步替换 [WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts#L79) 硬编码的 `10_000` 与 [McpBridge.ts](../packages/acp-gateway/src/McpBridge.ts#L548) 硬编码的 `30_000`。
   - 考虑到第三方 ACP CLI 内部通常存在 60s 级单次 MCP 调用超时上限，在系统提示中指导模型将复杂 GUI 流程拆分为单步短脚本（每步 5~20s），不生成耗时数分钟的巨型单体脚本。
3. **动态工具轮次预算**：
   - [SharedTurn.ts](../apps/desktop/src/SharedTurn.ts#L156) 默认 `maxToolRounds ?? 12` 对多步 GUI 交互偏低；当本轮实际触发 CUA 工具调用时，自动启用独立的桌面任务轮次预算（如默认 `36` 轮，可受用户取消/全局急停随时中断）。
4. **CUA 历史截图滑动窗口（防止上下文与 Token 爆炸）**：
   - 在 [ApiMaterials.ts](../packages/acp-gateway/src/ApiMaterials.ts) / [ApiWireMessages.ts](../packages/acp-gateway/src/ApiWireMessages.ts) 中，对来源为 `computer-use` 的实时窗口截图应用滑动窗口策略（例如同轮工具循环仅保留最近 **2~3 张**完整截图，更早的过期界面截图自动降级为 `[早期窗口截图已折叠以节省上下文]`），既控制费用又避免旧画面干扰模型判断当前界面状态。

### 3.6 四重原生 CUA 活探测自动退让与双端视觉门控

在 [AcpProviderLaunchRegistry.ts](../apps/desktop/src/AcpProviderLaunchRegistry.ts) 与 [StdioMcpPathResolver.ts](../apps/desktop/src/StdioMcpPathResolver.ts) 上构建动态决策管线：

#### 第一步：四重原生 CUA 活探测（仅 ACP 模式执行，挂靠磁盘指纹缓存）

1. **第 1 重 · 插件与 MCP 配置精确能力族嗅探（配置态）**
   扩展 [StdioMcpPathResolver.ts](../apps/desktop/src/StdioMcpPathResolver.ts) 中的 `normalizeMcpCanonicalKey`，仅对**精确匹配**规范词集的已启用（`enabled !== false`）宿主插件/MCP 服务映射到 `cap:computer-use`：
   - 精确集合：`computer-use`、`unified-computer-use`、`computer_use`、`cua`、`cua-driver`、`dsh-cua`、`desktop-automation`、`gui-agent`；
   - **显式排除表**：排除 `desktop-commander` / `remote-desktop-commander` 等纯文件/终端 MCP，防止误触发退让。
   一旦 `agy plugin list --json`、`~/.gemini/config/mcp_config.json`、Codex 或 Claude `/mcp` 配置命中 `cap:computer-use`，即自动退让。
2. **第 2 重 · 预热期 ACP 协议握手与斜杠命令嗅探（协议态，不二次重启首条消息）**
   - 在 [MainAcpConfig.ts](../apps/desktop/src/MainAcpConfig.ts) `probeProviderConfig` 预热阶段与 [MainAcpSession.ts](../apps/desktop/src/MainAcpSession.ts) 握手阶段监听三类信号：`agentCapabilities._meta` 原生声明、`configOptions`/`modes` 中的 `computer-use`/`computer_use`、`available_commands_update` 中的 `/computer` / `/computer-use` / `/cua`。
   - 命中后将「具备原生 CUA」写入与二进制指纹绑定的本地缓存，**不在用户已发出首条消息时二次杀进程重建会话**（避免首响延迟翻倍至 6~10s）；预热期命中即从首轮生效，偶发在会话内首次发现则记入缓存并于下次会话生效。
3. **第 3 重 · CLI 二进制指纹变更异步首检（升级态）**
   - 将 CLI 真实路径的 `mtimeNs + size` 纳入 `computeProviderLaunchFingerprint`；仅在检测到用户升级 CLI 二进制后，在后台异步执行一次限时 **`2500ms`** 的帮助/子命令特征检测（覆盖 macOS Gatekeeper 首次校验与 Node/Electron CLI 冷启动耗时，且不阻塞 UI）。
4. **第 4 重 · 平台/启用态核验 + 三态手动路由兜底**
   - 仅当官方原生 CUA 在**当前操作系统受支持且未被用户显式关闭**时才退让；对当前缺失原生 CLI CUA 的平台或引擎自动补位。
   - 在插件设置页提供三态路由策略：`自动嗅探并退让（默认）` / `仅 Direct API 模式启用` / `强制注入统一插件`。

#### 第二步：双端多模态视觉门控（强制协议层保护，不只靠 Prompt）

- **Direct API 模式**：结合 [ModelRegistry.ts](../packages/shared/src/ModelRegistry.ts) `modelSupportsVision(selectedModelId)`。多模态模型启用完整能力（AX 树 + 单窗口截图）；纯文本模型在 Proxy 层强制剥离/禁用截图（避免仅靠 Prompt 约束被模型违背，同时防止 [ApiMaterials.ts](../packages/acp-gateway/src/ApiMaterials.ts) 把主动省略的截图误标为 `unavailable` 导致 Loomi 误判整轮 `partial`），并在返回文本中清晰提示改用无障碍树或切换视觉模型。
- **ACP CLI 模式**：同时校验 ACP 握手 `agentCapabilities.promptCapabilities.image !== false` 与 `currentModelId` 非纯文本模型；不满足视觉条件时同样由 Proxy 层强制降级为 AX-only 模式并剥离图片块，杜绝下游返回 `400 Bad Request`。

### 3.7 模型注册表补齐

- 在 [ModelRegistry.ts](../packages/shared/src/ModelRegistry.ts) 与 [ApiProviderCatalog.ts](../packages/ui/src/components/ApiProviderCatalog.ts) 的 DeepSeek 家族中新增 `deepseek-flash`（别名含 `deepseek-v4.1-flash`、`deepseek-ai/deepseek-v4.1-flash-1214`），开启 `supportsVision: true`、`supportsReasoning: true`、`supportsTools: true` 并配置对应上下文窗口与参考单价，并回归验证 `reasoning_content` 在多轮并行工具调用中的透传兼容性。

## 4. 分阶段实施顺序与验收标准

按**零返工依赖序**分两阶段推进（先打通会话热保活与内联审批底座，再接入有状态的 Computer Use 插件以一次性点亮常规对话、Loomi 主界面与 `⌥Space` 小窗）：

1. **Phase 1 · 落地 Loomi 与常规对话能力全互通**
   - 完成前台对话空间/右栏画布与后台采集视野解耦，保留 `localOnly` 护栏与当前工作区轻提示；
   - 完成 `VeloDialog` / `ProactiveAgentView` 内联 `VeloConfirmCard` 权限队列与 `elicitation` 审批闭环，移除 [VeloRuns.ts](../apps/desktop/src/VeloRuns.ts) 中的 `dialog.showMessageBox`；
   - 完成 `requestId` 与 `velo-scope:<scope>` 会话键拆分、Loomi ACP 热保活池（含同会话串行队列与空闲回收）；
   - 完成 `VeloComposer` 剪贴板贴图、`@` 文件引用、`/` 技能唤起及简报输出契约回归测试。
2. **Phase 2 · 落地独立可安装 Computer Use 插件与安全/退让体系**
   - 先实测验证 `dsh --profile cua-mcp` 的 `DSH_CUA_CONSENT=elicit` 真实 payload 结构；
   - 完成 `deepseek-flash` 模型注册、Direct API 懒启动热复用 MCP 池、分级连接/调用超时、CUA 轮次预算与历史截图滑动窗口；
   - 完成 `veloom.tool.computer-use` 市场卡片、后端可插拔抽象、`rt.dataDir` 隔离、macOS 双权限三步状态灯引导；
   - 完成基于 MCP `elicitation` 拦截 + 本地 Socket/Named Pipe 鉴权桥的逐应用审批、防自我审批与高敏应用黑名单、全局急停热键与悬浮停机条、后台定时任务硬禁止、四重原生 CUA 活探测退让与 Proxy 层强制视觉门控，并补齐单元测试与全量门禁回归（`npm run check:rules`、`npm run typecheck`、`npm run test:ui`、`npm run test:e2e`、`npm run test:audit`、`npm run check:bundle`）。

## 5. 实施与验收记录

- **Phase 1 核心落地**：
  - [VeloSessionPool.ts](../apps/desktop/src/VeloSessionPool.ts)、[VeloExecution.ts](../apps/desktop/src/VeloExecution.ts)、[VeloRuns.ts](../apps/desktop/src/VeloRuns.ts)、[VeloFiles.ts](../apps/desktop/src/VeloFiles.ts)、[VeloPopup.ts](../apps/desktop/src/VeloPopup.ts)：解耦前台工作区/右栏活跃画布与后台采集视野（保留 `localOnly` 云端拦截）、移除原生 `dialog.showMessageBox`、拆分 `requestId` 与 `velo-scope:<scope>` 热保活会话池与同会话 FIFO 串行排队；
  - [VeloPermissionCard.tsx](../packages/ui/src/components/VeloPermissionCard.tsx)、[VeloComposerMenu.tsx](../packages/ui/src/components/VeloComposerMenu.tsx)、[VeloComposer.tsx](../packages/ui/src/components/VeloComposer.tsx)、[ProactiveAgentView.tsx](../packages/ui/src/components/ProactiveAgentView.tsx)、[VeloDialog.tsx](../packages/ui/src/components/VeloDialog.tsx)：主窗与 `⌥Space` 小窗双端内联审批与 `ElicitationCard`、剪贴板贴图（含视觉能力预检）、`@` 文件引用、`/` 技能唤起及当前工作区轻提示。
- **Phase 2 核心落地**：
  - 实测本机 `dsh 0.3.0-rc.3`（`dsh --profile cua-mcp` + `DSH_CUA_CONSENT=elicit`），确认工具清单（`cua_get_api_reference` / `cua_run_code` / `cua_reset`）及真实 `elicitation/create` 表单契约；
  - [ComputerUseRuntime.ts](../apps/desktop/src/ComputerUseRuntime.ts)、[ComputerUseApprovalBridge.ts](../apps/desktop/src/ComputerUseApprovalBridge.ts)、[ComputerUseKillSwitch.ts](../apps/desktop/src/ComputerUseKillSwitch.ts)、[ComputerUseProxyEntry.ts](../apps/desktop/src/ComputerUseProxyEntry.ts)、[MainIpcComputerUse.ts](../apps/desktop/src/MainIpcComputerUse.ts)、[NativeCuaDetector.ts](../apps/desktop/src/NativeCuaDetector.ts)、[SessionMcpPool.ts](../apps/desktop/src/SessionMcpPool.ts)：实现可插拔后端、鉴权 Socket/Named Pipe 审批桥、防自我审批与高敏黑名单、全局 `⌘⇧Esc` / `Ctrl+Shift+Esc` 急停与非聚焦悬浮停机条、Direct API 懒启动热复用 MCP 池、CUA 36 轮预算与最近 3 帧截图滑动窗口、四重原生 CUA 活探测退让与 Proxy 层强制视觉门控；
  - [plugin.json](../plugins/templates/computeruse/plugin.json)、[SKILL.md](../plugins/templates/computeruse/skills/computeruse-cli/SKILL.md)、[ComputerUsePanel.tsx](../packages/ui/src/components/ComputerUsePanel.tsx)、[ModelRegistry.ts](../packages/shared/src/ModelRegistry.ts)：独立零闭源内嵌插件模板与市场条目、`deepseek-flash` 模型注册、插件详情与「设置 → 权限与安全」双入口管理面板。
- **回归与门禁验证**：新增 [LoomiParityAndComputerUseRegression.test.ts](../scripts/LoomiParityAndComputerUseRegression.test.ts) 与 [VeloParityAndCua.test.tsx](../packages/ui/src/components/VeloParityAndCua.test.tsx)，14 项强制门禁全部零违规通过。
