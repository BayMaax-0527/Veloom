# Veloom 开发待办与路线清单（TODO）

> **更新日期**：2026-12-19 · **当前基线**：`Loomi & Loom Lite v2 + Computer Use Live Monitor`
> **权威文档**：[架构与安全总纲](architecture.md) · [Loomi 互通与桌面操控方案](LoomiParityAndComputerUse.md) · [主动式轻量脉络 v2](LoomProactiveArchitecture.md) · [脉络历史设计与迁移](LoomDesign.md) · [连续历史回放规范](LoomReplay.md) · [前端工程约定](FrontendConventions.md) · [四轮用户旅程双盲审计总报告](UserJourneyAudit.md) · [工程铁则](../AGENTS.md)

---

## 0. 开发守则（每次接续必读）

1. **核心优先**：所有新增能力均须服务于「多源只读采集 → 脉络文档沉淀与跨源推演 → 高信噪比待办与预制 → 人工审阅授权交付」主闭环，保持产品克制，不向重型套件/泛商店膨胀。
2. **安全与合规底线**：
   - 仅调用官方未修改 CLI（标准 ACP 与公开子命令）或用户自有官方 API Key；
   - 外部写/发/改动作必须 100% 经过用户审阅、原生确认窗与一次性 `permit()` 签发；
   - 任何文件与目录清理必须移入系统废纸篓（`SafeTrash` / `shell.trashItem` / `/usr/bin/trash`），严禁永久删除。
3. **代码与测试红线**：严格遵守 [AGENTS.md](../AGENTS.md) 三大铁则（单文件 ≤ 950 行、PascalCase 无 `-` 命名、禁止永久删除）；所有开发基于最新 `main` 新建特性分支，合并前必须全量通过：
   ```bash
   npm run check:rules && npm run check:supply-chain && npm run format:check && npm run lint && npm run typecheck && npm run build && npm run check:bundle && npm run bench:scale && npm run test:ui && npm run test:e2e && npm run visual:baseline && npm run test:loom-eval && npm run test:audit
   ```

---

## 共享读取与 Loomi 前台

- [x] **VEL-ATT-01 · 附件固定截断与续读提前结束**。移除首轮 16,000 字符、8 张文档图等应用层固定截断，修复独立图片载荷丢失、Excel 源行列不可达和分页误报结束。由模型根据任务自主分段，直连 API、原生 CLI、普通对话与 Loomi 共用读取和覆盖校验。见[实测与修复设计](LoomiAgentArchitecture.md#2-先修共享附件读取缺陷)及[验收 R01–R06](LoomiAgentArchitecture.md#9-验收矩阵)。
- [ ] 按[实施核对记录](LoomiExecutionVerification.md)继续验证真实原生 CLI、视觉模型和跨天复合交付，保留各渠道的独立验收结论。
- [x] **VEL-LOOMI-CUA · Loomi 与常规对话能力全互通及独立 Computer Use 插件**。已按 [LoomiParityAndComputerUse.md](LoomiParityAndComputerUse.md) 完成三阶段全部落地与回归覆盖（[LoomiParityAndComputerUseRegression.test.ts](../scripts/LoomiParityAndComputerUseRegression.test.ts)、[ComputerUseLiveMonitorRegression.test.ts](../scripts/ComputerUseLiveMonitorRegression.test.ts)、[LoomiParityAndCua.test.tsx](../packages/ui/src/components/LoomiParityAndCua.test.tsx)）：Phase 1 完成前台空间/右栏画布与后台采集视野解耦（含 `localOnly` 云端确认护栏与当前工作区轻提示）、对话流与 `⌥Space` 小窗内联 `LoomiPermissionCard` / `ElicitationCard` 审批队列（移除 `dialog.showMessageBox`）、`loomi-scope:<scope>` ACP 热保活池（串行排队 + 10 分钟空闲回收）以及 `LoomiComposer` `@` 文件引用、`/` 技能补全与剪贴板贴图视觉校验；Phase 2 完成 `deepseek-flash` 模型注册、Direct API 懒启动热复用 MCP 池（[SessionMcpPool.ts](../apps/desktop/src/SessionMcpPool.ts)）、分级超时、动态 CUA 轮次预算与最近 3 帧截图滑动窗口、主包 0 MB 增量的独立 `veloom.tool.computer-use` 插件与 `ComputerUseBackendAdapter` 可插拔后端、协议层 MCP `elicitation/create` 审批代理桥（`cua-proxy.js` + 鉴权 Socket/Named Pipe）、防自我审批与高敏应用护栏、`⌘⇧Esc` 全局急停与不抢焦点悬浮停机条、定时任务硬禁止、四重原生 CUA 活探测退让及双端视觉门控；Phase 2.5 完成零侵入 Cordis 观察插件（`cua-observer.mjs`）、应用内 `312 px` 紧凑实时画中画浮窗、放到台前时的钴蓝发光外框/模拟鼠标指针/双环波纹、顶部运行授权（可展开撤销）与急停条、常规对话与 Loomi 实时单步流及双轨授权卡。
- [ ] **VEL-CUA-STREAM-15FPS · 正式封包前补齐 Computer Use 画中画 15 fps 实时视频流**（正式发布封包前置项）。
  - **背景**：当前开发验证期为规避重复折腾未签名构建的 macOS 录屏权限，画中画一期采用复用 `DSH Computer Use.app` 授权的「操作后瞬时刷新 + ~2 fps 轮询 + 60 fps 虚拟光标/波纹叠层」方案。
  - **目标**：在正式提供签名封包版本前，将 [ComputerUseMonitorHub.ts](../apps/desktop/src/ComputerUseMonitorHub.ts) 的可插拔帧源升级为原生 **15 fps 实时窗口视频流**（macOS `ScreenCaptureKit` / Windows WGC），补齐画中画流畅度短板。
  - **权限边界（强制）**：Veloom 自身平时**不触发、不申请**系统屏幕录制权限；仅当用户主动安装 `veloom.tool.computer-use` 插件时，在插件安装与配置引导流程中一并引导完成 Veloom 的录屏授权；未授权时自动降级回现有 DSH Helper 截图通道，不影响核心桌面操控。

---

## Loomi 后台判断与事件触发

- [ ] **VEL-LOOMI-01 · 到点检查会绕过模型的静默决定**。程序只负责唤醒模型和执行必要约束。是否满足业务条件、是否提醒以及提醒内容均由模型决定。复查 [`checkDue`](../packages/context-loom/src/lite/LoomSchedule.ts#L269) 将检查时间转为通知时间的逻辑，以及 [`notify.when` 的写入](../packages/context-loom/src/lite/LoomDecisions.ts#L301)。
  - **复现**（`857e3ec`，内存 SQLite、模拟模型，观察会话内主动消息）。模型给出 `notify.when = never` 后，等待报价确认到检查时间、提交报价到截止时间两例均在零次新推理下各发布一条提醒。完成回复已入队但推理失败时仍发布“提交报价已到期”。对照组中新审批推理失败，原件保持 `pending`，未发布消息。
  - **待核对**。[架构总纲 §1.2](LoomProactiveArchitecture.md#L27) 与 [§3.1 过滤及条件检查](LoomProactiveArchitecture.md#L270)、[§3.2 准备失败时的提醒](LoomProactiveArchitecture.md#L310)、[§6.1 宿主排时示例](LoomProactiveArchitecture.md#L513) 的职责边界需统一。区分已获决定的投递和新业务判断。另查 [营销标记跳过处理](../packages/context-loom/src/lite/LoomLiteDb.ts#L219) 的适用路径，当前未证实桌面采集会设置该标记。
  - **验收**。复核[到点收件测试](../scripts/LiteAgentRegression.test.ts#L153)中把零推理与条件结论绑定的断言。覆盖上述四例、缺页、恢复后重查与防重。检查时间只能触发复核，模型不可用时保留进度，恢复后依最新证据判断。保留用户已明确指定的定时投递和无变化时零调用的保障。

- [ ] **VEL-LOOMI-02 · 合并唤醒时漏掉已采集的中间版本**。按第 46 题决定，在授权范围内保留尚未交给模型理解的变化过程，当前有效版本与历史证据分开标识。
  - **复现**（`857e3ec`，内存 SQLite、模拟模型）。同一收款资料每分钟入库一个版本，账户依次为 A → B → A。第 5 分钟运行 `runLoom`，三版都在库中，前两版仍为 `pending`，模型只收到最后的 A。[入库时旧版失效](../packages/context-loom/src/lite/LoomLiteDb.ts#L212)，[待处理查询只选有效版本](../packages/context-loom/src/lite/LoomUnderstand.ts#L256)。
  - **验收**。合并唤醒后模型仍能核对三次记录的顺序和内容，明确当前账户为 A。大文件可先给出版本和可核验差异，按需读取。失败后可续查，旧版本不得恢复执行资格。由模型判断记忆价值，按现有权限和保留规则清退。来源只返回变更信号时标明缺失版本，禁止推测中间内容。

---

## 一、P0 — 脉络正式放行实证（F 阶段）

当前自动化工程回归（`test:audit` 1,690+ 项 + `test:loom-eval` 24 项 + `test:ui` + `test:e2e` + `visual:baseline` + `bench:scale`）已全绿，但仍处于开发验证态（`formalRelease: false`），正式放行前需补齐以下实地证据：

- [ ] **连续 30 天真实历史留出回放**：在隔离副本上按 [LoomReplay.md](LoomReplay.md) 锁定授权档案、固定时钟与留出时段，分别完成 `ordinary`（普通模型）、`mixed`（轻重分工）与 `high`（高智力模型）三组独立封存回放，确认普通组独立达标。
- [ ] **线上真实多引擎并发实测**：在真实账号环境下联合验证 Antigravity + Codex + 直连 API 三方并发 S1 提取、S2–S4 统一汇总、预算熔断与进程池稳定回收。
- [ ] **真实企业连接与外部投递实地验收**：在授权测试群/测试邮箱环境下，端到端实测本机 `dws` 自主采集、真实远程 OAuth MCP、真实邮件收发/核对、系统级桌面通知与签名安装包独立后台服务驻留。

---

## 二、P1 — 交付交互补全与连接器体验深化

- [ ] **多通道外发的前台触发与审阅交互完善**：后端 `CoreDelivery` / `CoreDeliveryPlugin` / `submitStandaloneMail` 已实接线；进一步完善 S3 对 CLI 动作（如钉钉群通知/建待办）、MCP 写工具与独立发信提案的自动绑定，以及前台 `CoreProposalCard` / `CoreConfirm` 对应通道的专属预览与回执核销体验。
- [ ] **邮箱 OAuth（`XOAUTH2`）前台登录闭环**：补齐 Gmail / Outlook / Office 365 账户在设置面板中的 OAuth 交互授权、刷新令牌持久存储与状态展示（后端 IMAP/SMTP `XOAUTH2` 传输通道已就绪）。
- [ ] **脉络配置易用性优化**：
  - 将按来源分派引擎（`selection.readers`）从「来源管理」折叠项提升为更直观的一步配置入口；
  - 连接器工具列表直接显示中文友好名称，而非原始 `account · tool` 标识；
  - 针对尚未在对话中探活的 ACP 引擎，在模型选择器中按需异步拉取真实模型列表。

---

## 三、P2 — 认知管线减负、跨平台兼容与打包分发

- [ ] **继续削减脉络内核中剩余的业务正则门控**：在不放松出处核验、权限边界与反幻觉守卫的前提下，分批审视并精简 `LibrarySummary`、`LibraryMeaning`、`LibrarySignals`、`MemoryRecall` 等模块中过于依赖中文固定句式的启发式正则，提升中英混排与自然表达覆盖率。
- [ ] **工作区扫描 PDF 与非 macOS 识图补齐**：为工作区纯扫描 PDF 增加可选本机 OCR / 识图回退；为 Windows / Linux 的 QuickInbox 截图与扫描 PDF 提供统一转码与识图支持。
- [ ] **多平台安装包签名与分发验证**：
  - macOS Apple Silicon `.dmg` 正式签名、Apple 公证、图标及开机自启打包态验证；
  - Windows（`.cmd` CLI/MCP runner、进程树 `taskkill`、凭据存储）与 Linux 打包及端到端回归实测；
  - 正式封包放行前同步完成 **VEL-CUA-STREAM-15FPS**（画中画 15 fps 实时流及仅随 Computer Use 插件配置触发的 Veloom 录屏授权引导）。

---

## 四、已完成里程碑归档

- [x] **M0–M6.5**：ACP + 直连 API 统一网关、空间多格式预览与 Diff 修订、Cron 定时任务、官方图片/视频入口、极简双主题视觉、多币种用量账本与前两轮审计加固。
- [x] **M8–M9**：统一插件市场（含 19 项国内官方插件与原地 OAuth 登录闭环）、真 Office 生成与原地编辑、全局快捷速记、全格式正文检索、按需官方源离线/云端语音转文字（含内联声波胶囊与静音自动停录）、CLI 厂商工具与截图隔离。
- [x] **脉络核心重写（50 项讨论 + 三项补充定稿）**：退役旧 CoALA 与目录落盘内核；落地独立 Worker SQLite v3、文档先于推演的段落记忆与星图联动、本人手写承诺、收集箱附件/识图、主动恢复备份、批量审阅与离线 30 天历史回放框架。
- [x] **四阶段真实可用重构 + 二次/全局深度审计闭环**：清理全部历史死代码与废弃 worktree；落地铁则 #3 静态守卫；打通全 API/ACP 引擎平等并发与进程池、本机 `dws` 与 Skill 自主只读采集及身份自动发现、多通道受控交付实接线；闭环定时任务安全策略/计费、PDF/Webview/Zip/Tar 沙箱、`web_fetch` SSRF 防御及全跨模块通知同步。
- [x] **Wave 1–6 全栈工程规范与基础设施深化（除正式签名公证封包外全量闭环）**：完成 Biome 格式与错误门禁、`node --import tsx` 沙箱执行对齐、100% 实名 Zod IPC Schema + `IpcContract` 编译期契约 + `SecureIpcPush` 节流背压、`CoreModel` 统一韧性与 `ModelRegistry` 接入、双 SQLite 库迁移前热备份、`CoreOffice`/`SpeechService` 子进程监督、跨包脱敏 `StructuredLogger`、桌面端 0 运行时循环依赖、`@veloom/shared` 别名与 `I18n` 双语底座、AST 级永久删除拦截、包体积预算、离线供应链门禁、万级消息 P95 基准压测及深度 Electron E2E + 几何视觉基线。
- [x] **四轮双盲全链路用户旅程审计与 51 项全量修复闭环（main @ 2ce2e79 / 45ca540）**：融合 Gemini 两轮静态源码与跨子系统契约走查 + ChatGPT 两轮 Playwright GUI 与逆向生命周期深审，分 6 个高内聚原子批次完成全部 51 项有效断点（12 P0 + 26 P1 + 13 P2，详见 [UserJourneyAudit.md](UserJourneyAudit.md)）修复，新增 Batch 1–6 全链路专项回归套件并纳入跨平台 CI 矩阵，同时完成 Ad-hoc 零写盘封包预演加固与核心单向棘轮安全余量收紧。
- [x] **Loomi 主动助理 + Loom Lite v2 全栈重构与审计加固（2026-12-17）**：上线独立 Loomi 连续对话入口、Loomi 全局对话小窗、可定制海玻璃云灵形象家族（8 物种 × 4 配色 × 3 口型 × 3 图标）、进程内 `LiteStateHost` + `loom-lite.sqlite` 六表内核与 `actions.sqlite` 受控交付；完成全量安全与稳定性三批次审计修复（修复窗口控件层级、`LoomiDialog` 麦克风/失焦/CSP、`QuickInbox` 软链接与敏感路径隔离、`file://` 导航白名单、数据库缺失守卫、备份合并去重与旧版兼容、`pruneLite` 历史防误删、选项切换与偏好学习状态机、按来源 `S1` 初筛路由、上下文预算压缩与毒丸隔离、每日汇总按自然日冷却、`CoreModel` 非流式超时与 Anthropic 思考降级、前端 WCAG AA 对比度/快捷键/Popover 与旧星图包体解耦）。
