# Veloom 开发待办与路线清单（TODO）

> **更新日期**：2026-12-22 · **当前基线**：`Loomi & Loom Lite v2 + Veloom Surface (LoomSurface) + 桌面体验一/二/三/四阶段升级（找回/追问/导出/模板 + 联网检索/换模型分支重答 + 邮箱 OAuth 2.0/多群采集/macOS 日历与 .ics + 邮件显式抄送附件/飞书企微执行/macOS 日历写入）+ Computer Use Live Monitor + 全量审计闭环`
> **权威文档**：[架构与安全总纲](architecture.md) · [桌面体验升级路线图](DesktopExperienceRoadmap.md) · [本机实机补充验证清单](LocalVerificationHandoff.md) · [Loomi 互通与桌面操控方案](LoomiParityAndComputerUse.md) · [主动式轻量脉络 v2](LoomProactiveArchitecture.md) · [脉络历史设计与迁移](LoomDesign.md) · [连续历史回放规范](LoomReplay.md) · [前端工程约定](FrontendConventions.md) · [四轮用户旅程双盲审计总报告](UserJourneyAudit.md) · [工程铁则](../AGENTS.md)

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

## 一、正式封包与跨平台发布前置（P0）

- [ ] **VEL-CUA-STREAM-15FPS · 正式封包前补齐 Computer Use 画中画 15 fps 实时视频流**（正式发布封包前置项）。
  - **背景**：当前开发验证期为规避重复折腾未签名构建的 macOS 录屏权限，画中画一期采用复用 `DSH Computer Use.app` 授权的「操作后瞬时刷新 + ~2 fps 轮询 + 60 fps 虚拟光标/波纹叠层」方案。
  - **目标**：在正式提供签名封包版本前，将 [ComputerUseMonitorHub.ts](../apps/desktop/src/ComputerUseMonitorHub.ts) 的可插拔帧源升级为原生 **15 fps 实时窗口视频流**（macOS `ScreenCaptureKit` / Windows WGC），补齐画中画流畅度短板。
  - **权限边界（强制）**：Veloom 自身平时**不触发、不申请**系统屏幕录制权限；仅当用户主动安装 `veloom.tool.computer-use` 插件时，在插件安装与配置引导流程中一并引导完成 Veloom 的录屏授权；未授权时自动降级回现有 DSH Helper 截图通道，不影响核心桌面操控。
- [ ] **多平台安装包签名与分发验证**：
  - macOS Apple Silicon `.dmg` 正式签名（已补齐 `apps/desktop/build/entitlements.mac.plist` 与由内向外签名/公证脚本）、Apple 公证、图标及开机自启打包态验证；
  - Windows（`.cmd` CLI/MCP runner、进程树 `taskkill`、凭据存储、Authenticode 签名）与 Linux 打包（GPG 校验签名）及端到端回归实测（按需补齐非 macOS 本机离线系统 OCR 及无 `pdftoppm` 时的扫描 PDF 转图）。

---

## 二、脉络正式放行实证（F 阶段）

当前自动化工程回归（`test:audit` + `test:loom-eval` + `test:ui` + `test:e2e` + `visual:baseline` + `bench:scale`）已全绿，但仍处于开发验证态（`formalRelease: false`），正式放行前需补齐以下实地证据（完整可操作步骤详见 [LocalVerificationHandoff.md](LocalVerificationHandoff.md)）：

- [ ] **连续 30 天真实历史留出回放**：在隔离副本上按 [LoomReplay.md](LoomReplay.md) 锁定授权档案、固定时钟与留出时段，分别完成 `ordinary`（普通模型）、`mixed`（轻重分工）与 `high`（高智力模型）三组独立封存回放，确认普通组独立达标。
- [ ] **线上真实多引擎并发与跨天交付实测**：按[实施核对记录](LoomiExecutionVerification.md)在真实账号环境下联合验证 Antigravity + Codex + 直连 API（含视觉模型）并发 S1 提取、S2–S4 统一汇总、跨天复合交付、预算熔断与进程池稳定回收。
- [ ] **真实企业连接与外部投递实地验收**：在授权测试群/测试邮箱环境下，端到端实测本机 `dws` / `lark-cli` / `wecom-cli` 自主采集与确认外发、真实 Gmail / Microsoft 365 OAuth 2.0 登录、macOS EventKit 日历读写与 `.ics` 导入、真实邮件含抄送/附件收发与核对、系统级桌面通知与签名安装包独立后台服务驻留。
- [ ] **二阶段联网搜索真密钥实网抽检（B1 实机项）**：按 [LocalVerificationHandoff.md](LocalVerificationHandoff.md) 与 [DesktopExperienceRoadmap.md](DesktopExperienceRoadmap.md) §8.2，使用用户自有 API Key 在实网环境下逐一抽检 OpenAI Responses / Chat Search、Gemini `googleSearch`（含 Google Search Suggestions 展示）、Perplexity `sonar`（关闭态 `disable_search: true`）、Brave / Tavily / Exa / SearXNG / DuckDuckGo 免密钥通道及连接测试与费用记账。

---

## 三、已完成里程碑归档

- [x] **桌面体验四阶段升级（B2-02 邮件显式抄送与已授权空间附件、B2-03 飞书/企微群发与飞书任务受控执行、B2-04 macOS EventKit 日历直接写入与回读核验，2026-12-22）**：扩展 [ActionMaterial.ts](../packages/context-loom/src/lite/ActionMaterial.ts)、[ActionScope.ts](../packages/context-loom/src/lite/ActionScope.ts)、[LoomConversation.ts](../packages/context-loom/src/lite/LoomConversation.ts) 与 [CoreDeliveryMail.ts](../apps/desktop/src/CoreDeliveryMail.ts) 支持线程回复与独立邮件的显式 `Cc`（最多 10 人、禁密送、禁重复、逐一复核 `ownerProhibitsMail`、单人 `RCPT TO` 拒收在 `DATA`/`permit()` 前整封中止、不改变历史无抄送哈希）及主进程核验空间附件（[CoreDeliveryAttachables.ts](../apps/desktop/src/CoreDeliveryAttachables.ts) 经 `lstat`/`realpath` 防软链接逃逸、最多 4 文件且 ≤ 512 KiB、SHA-256 体积展示与发送前字节篡改熔断）；补齐飞书/企微 `dispatchActions` 模板声明与 [StorePlugins.ts](../packages/config-store/src/StorePlugins.ts) 旧装回填、多路径回执解析（无回读止于 `accepted`、`permit()` 后超时/缺回执标 `unknown`）及飞书任务专项确认文案（[CoreConfirmFormat.ts](../apps/desktop/src/CoreConfirmFormat.ts)）；新增 [CoreCalendarWriteMac.ts](../apps/desktop/src/CoreCalendarWriteMac.ts) 接入 macOS EventKit 按 `calendarIdentifier` 直接创建个人日程（零参会人/不发邀请、只读/拒权前置拦截、`[veloom-op:<ticket>]` 防重、回读升级 `verified` 与非 macOS 引导 `.ics`）及 `NSCalendarsWriteOnlyAccessUsageDescription` 打包声明；前端新增 [MailDraftExtras.tsx](../packages/ui/src/components/MailDraftExtras.tsx) 并接入回信编辑、审阅确认与日程详情，补齐 [Phase4DeliveryRegression.test.ts](../scripts/Phase4DeliveryRegression.test.ts) 与 [Phase4DeliveryUi.test.tsx](../packages/ui/src/components/Phase4DeliveryUi.test.tsx) 自动化回归（实机核对已同步至 [LocalVerificationHandoff.md](LocalVerificationHandoff.md)）。
- [x] **桌面体验三阶段升级（B2-01 Gmail/Microsoft 365 OAuth 2.0 + PKCE、B2-03 钉钉/飞书/企微多群发现与独立采集、B2-04 macOS 日历读取绑定与 RFC 5545 `.ics` 导出，2026-12-22）**：落地主进程 [MailOAuth.ts](../apps/desktop/src/MailOAuth.ts)（S256 PKCE + 一次性 `state` + `127.0.0.1:0` 回环回调 + `MailOAuthCredentialManager` 120s 单飞刷新与令牌轮换持久化 + 永久失效/临时故障分类 + Exchange Online `SMTP AUTH` 受限自动只读降级 + 备份脱敏与新机 `oauthNeedsReauth`）、[PluginOptionProbe.ts](../apps/desktop/src/PluginOptionProbe.ts)（主机可信 `optionProbe` 执行、探测前后账号核验、同名群组织/短 ID 消歧）与 [CoreConnectorCli.ts](../apps/desktop/src/CoreConnectorCli.ts) 多群展开（10 群上限、按群独立授权/游标/清除范围、兼容单群配置及旧装模板回填）、[CoreCalendarMac.ts](../apps/desktop/src/CoreCalendarMac.ts) 只读分组列出与 `calendarIdentifier` 抗重命名绑定、[CalendarIcsBuilder.ts](../packages/shared/src/CalendarIcsBuilder.ts)（RFC 5545 CRLF、UTF-8 ≤75 字节安全折行、时区/跨天全天日程、显式校验参会人邮箱）及防回流导出登记；拆分 [MailConnectorSettings.tsx](../packages/ui/src/components/MailConnectorSettings.tsx)、[CalendarConnectorSettings.tsx](../packages/ui/src/components/CalendarConnectorSettings.tsx) 与 [PluginGroupPicker.tsx](../packages/ui/src/components/PluginGroupPicker.tsx)，在日程卡与右栏详情接入「导出 .ics」并补齐 [Phase3ConnectorsRegression.test.ts](../scripts/Phase3ConnectorsRegression.test.ts) 与 [Phase3ConnectorsUi.test.tsx](../packages/ui/src/components/Phase3ConnectorsUi.test.tsx) 自动化回归（真账号/macOS 实机核对已归档至 [LocalVerificationHandoff.md](LocalVerificationHandoff.md)）。
- [x] **桌面体验二阶段升级（B1-01 ~ B1-05 联网检索与原生搜索协议 + B3-03 换模型分支重答，2026-12-22）**：按 [DesktopExperienceRoadmap.md](DesktopExperienceRoadmap.md) 落地直连 API 原生搜索协议（OpenAI Responses `/responses` + Chat Search `url_citation` 偏移、Gemini `googleSearch` + 服务条款内存态不落盘与搜索建议渲染、Perplexity `sonar` 显式 `disable_search: true` 关闭语义、仅确认 400/404/422 兼容错误触发单次受控降级并透出降级说明）、宿主 `web_search` 工具（Brave / Tavily / Exa / SearXNG / 免密钥 DuckDuckGo 含验证码识别 / 历史 Google CSE `2027-01-01` 下线提示，`SecretCodec` 加密与备份脱敏、直连/代理 SSRF 与 DNS/IP 固定/跨主机重定向密钥拦截、关闭搜索防绕过守卫）、搜索 MCP 去重与禁用静默改投、常规对话/Loomi 主窗/小窗「本轮允许搜索」控件与引用视图、设置「数据与环境 → 网络与环境」搜索服务管理、定时任务 `webSearch` 默认关闭权限；同步完成 B3-03 换模型重答（保留单点 `<RotateCcw />`、就绪非封禁模型下拉、默认「在新分支回答（推荐）」含模型/历史/附件/能力/发送方变化确认弹窗、SQLite v4 事务分支分叉与双向跳转条、原位成功后原子替换与防双击去重），并补齐 [DirectApiWebSearchRegression.test.ts](../scripts/DirectApiWebSearchRegression.test.ts)、[ChatApiAcpFaultsRegression.test.ts](../scripts/ChatApiAcpFaultsRegression.test.ts)、[WebSearchControl.test.tsx](../packages/ui/src/components/WebSearchControl.test.tsx) 与 [ModelRetryMenu.test.tsx](../packages/ui/src/components/ModelRetryMenu.test.tsx) 自动化回归（协议回放与组件交互验证已闭环，真密钥实网抽检已单列至节二待实机环境复核）。
- [x] **Veloom Surface（LoomSurface）与桌面体验一阶段升级及实测修复闭环（2026-12-22）**：上线对话与 Loomi 共用的声明式交互面板（`veloom-ui`，含 7 类 `Loomi*` 建议卡、参数联动 18 类图表、SQLite 状态持久化、右栏双向同步与安全参数引用溢出提示）与离线 CSP 沙箱应用（`veloom-app://sandbox/`，含主题令牌同步、零权重默认控件样式及 fail-closed `canShare` 追问填入复核）；按 [DesktopExperienceRoadmap.md](DesktopExperienceRoadmap.md) 落地第一阶段全部 4 项能力（B4-01 FTS5 历史检索与精确定位及防抖竞态/到达计数稳定化、B3-02 划词引用追问与核验转存、B4-02 零 LLM 离线 Markdown/Word/PDF 导出含面板已保存快照与草稿隔离、B3-04 提示词模板 CRUD 与 `/tpl` 展开）；完成 Loomi 三区卡片视觉对齐、导出弹层重构、混合回复气泡/卡片分离、npm 11 Electron 二进制与 Linux `chrome-sandbox` 启动预检，并通过 `test:surface`、`visual:baseline`（20 场景 / 78 几何断言）、`test:ui`（202 项）、`test:e2e` 与 `test:audit` 全量回归。
- [x] **全项目深度审计与 6 波次全量修复优化闭环（2026-12-20）**：针对 6 P0 / 25 P1 / 22 P2 缺陷、21 项断链、22 项逻辑问题及架构性能债分 6 波次全量清零并补充 [FullProjectAuditRemediationRegression.test.ts](../scripts/FullProjectAuditRemediationRegression.test.ts) 与 [AuditRemediationUi.test.tsx](../packages/ui/src/components/AuditRemediationUi.test.tsx) 专项回归；覆盖 CUA 审批绕过、Windows PowerShell 弯引号注入、`inspectLocalPaths` 越权、备份密钥/外键/FTS5 恢复、Zip Bomb 与符号链接逃逸、18 类图表 XLSX 对齐、Loom Lite 调度与交付竞态、前端深链/审批回滚/首屏预加载瘦身、macOS entitlements + PDF.js 资源 + 跨平台图标封包、`package-lock.json` 官方源回归、全套守卫加固及 11 个超长模块领域拆分。
- [x] **插件运行时统一整改、桌面审批中继闭环与 18 类数据图表插件（2026-12-20，main @ d01bdb7）**：全量打通 ACP CLI 与直连 API 外部 MCP 桌面审批中继（消除绕过路径并支持工作区路径/符号链接/权限预检）、引擎作用域隔离（`engineScope`）、本机 MCP/HTTP 探测与托管 CLI 路径解析、Loomi 后台来源与工作区工具隔离及市场安装参数校验；上线 `veloom.tool.charts` 18 类专业统计与业务分析图表插件（支持 GitHub 远端 SHA-256 校验安装、对话内联交互卡片、`.vchart` 空间/右栏画布预览及 Word/PPT 2x 高清图表直出），并重绘离线语音与数据图表无底框透明矢量图标；完成全量 14 项工程回归、GitHub Actions 跨平台 CI（Ubuntu + Windows）及隔离 Electron 真机端到端验收。
- [x] **VEL-LOOMI-01 / VEL-LOOMI-02 · Loomi 事件触发、条件复核与持续委托内核升级**：分离[条件复核](../packages/context-loom/src/lite/LoomReview.ts)与[通知投递](../packages/context-loom/src/lite/LoomSchedule.ts)，保留合并唤醒期间中间版本与事件额度防重（见[LoomProactiveArchitecture.md](LoomProactiveArchitecture.md)、[LoomReassessmentRegression.test.ts](../scripts/LoomReassessmentRegression.test.ts)、[LoomEventQuotaRegression.test.ts](../scripts/LoomEventQuotaRegression.test.ts)）。
- [x] **VEL-ATT-01 & VEL-LOOMI-CUA · 共享附件/扫描 PDF 识别修复、Loomi 全互通与独立 Computer Use 插件**：解除首轮固定截断与图片数量上限，补齐工作区纯扫描 PDF 三级回退（macOS PDFKit/Apple Vision、`pdftoppm`、`sips`/`qlmanage`）与非视觉模型本机 OCR 回退（见[LoomiAgentArchitecture.md](LoomiAgentArchitecture.md)），并按 [LoomiParityAndComputerUse.md](LoomiParityAndComputerUse.md) 完成三阶段落地（前后台解耦、内联审批卡、`loomi-scope` 热池、独立 `veloom.tool.computer-use` 插件与协议层审批代理桥、全局急停、零侵入实时画中画浮窗与台前蓝框/模拟光标）。
- [x] **M0–M6.5**：ACP + 直连 API 统一网关、空间多格式预览与 Diff 修订、Cron 定时任务、官方图片/视频入口、极简双主题视觉、多币种用量账本与前两轮审计加固。
- [x] **M8–M9**：统一插件市场（含 19 项国内官方插件与原地 OAuth 登录闭环）、真 Office 生成与原地编辑、全局快捷速记、全格式正文检索、按需官方源离线/云端语音转文字（含内联声波胶囊与静音自动停录）、CLI 厂商工具与截图隔离。
- [x] **脉络核心重写（50 项讨论 + 三项补充定稿）**：退役旧 CoALA 与目录落盘内核；落地独立 Worker SQLite v3、文档先于推演的段落记忆与星图联动、本人手写承诺、收集箱附件/识图、主动恢复备份、批量审阅与离线 30 天历史回放框架。
- [x] **四阶段真实可用重构 + 二次/全局深度审计闭环**：清理全部历史死代码与废弃 worktree；落地铁则 #3 静态守卫；打通全 API/ACP 引擎平等并发与进程池、本机 `dws` 与 Skill 自主只读采集及身份自动发现、多通道受控交付实接线；闭环定时任务安全策略/计费、PDF/Webview/Zip/Tar 沙箱、`web_fetch` SSRF 防御及全跨模块通知同步。
- [x] **Wave 1–6 全栈工程规范与基础设施深化（除正式签名公证封包外全量闭环）**：完成 Biome 格式与错误门禁、`node --import tsx` 沙箱执行对齐、100% 实名 Zod IPC Schema + `IpcContract` 编译期契约 + `SecureIpcPush` 节流背压、`CoreModel` 统一韧性与 `ModelRegistry` 接入、双 SQLite 库迁移前热备份、`CoreOffice`/`SpeechService` 子进程监督、跨包脱敏 `StructuredLogger`、桌面端 0 运行时循环依赖、`@veloom/shared` 别名与 `I18n` 双语底座、AST 级永久删除拦截、包体积预算、离线供应链门禁、万级消息 P95 基准压测及深度 Electron E2E + 几何视觉基线。
- [x] **四轮双盲全链路用户旅程审计与 51 项全量修复闭环（main @ 2ce2e79 / 45ca540）**：融合 Gemini 两轮静态源码与跨子系统契约走查 + ChatGPT 两轮 Playwright GUI 与逆向生命周期深审，分 6 个高内聚原子批次完成全部 51 项有效断点（12 P0 + 26 P1 + 13 P2，详见 [UserJourneyAudit.md](UserJourneyAudit.md)）修复，新增 Batch 1–6 全链路专项回归套件并纳入跨平台 CI 矩阵，同时完成 Ad-hoc 零写盘封包预演加固与核心单向棘轮安全余量收紧。
- [x] **Loomi 主动助理 + Loom Lite v2 全栈重构与审计加固（2026-12-17）**：上线独立 Loomi 连续对话入口、Loomi 全局对话小窗、可定制海玻璃云灵形象家族（8 物种 × 4 配色 × 3 口型 × 3 图标）、进程内 `LiteStateHost` + `loom-lite.sqlite` 六表内核与 `actions.sqlite` 受控交付；完成全量安全与稳定性三批次审计修复（修复窗口控件层级、`LoomiDialog` 麦克风/失焦/CSP、`QuickInbox` 软链接与敏感路径隔离、`file://` 导航白名单、数据库缺失守卫、备份合并去重与旧版兼容、`pruneLite` 历史防误删、选项切换与偏好学习状态机、按来源 `S1` 初筛路由、上下文预算压缩与毒丸隔离、每日汇总按自然日冷却、`CoreModel` 非流式超时与 Anthropic 思考降级、前端 WCAG AA 对比度/快捷键/Popover 与旧星图包体解耦）。
