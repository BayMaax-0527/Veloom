# Veloom 开发待办与路线清单（TODO）

> **更新日期**：2026-12-30 · **当前基线**：`Loomi v2 记忆与主动升级 + LDCE 声明式上下文工程 + @loomer/core (Loomer) 独立抽离 + Apache-2.0 开源 + Veloom Surface + Chrome 式多窗口可拆卸工作台 + 解耦本地存储与加密无损备份 + Computer Use Live Monitor + 通用底座 + 全栈发布级工程加固`
> **权威文档**：[架构与安全总纲](architecture.md) · [脉络记忆升级方案（已落地）](LoomMemoryPlan.md) · [核心通用底座能力增强方案](CoreCapabilitiesPlan.md) · [通用办公基础能力补齐方案](OfficeFoundationsPlan.md) · [周期办公复刻模式实施方案](ReplicationModePlan.md) · [桌面体验升级路线图](DesktopExperienceRoadmap.md) · [本机实机补充验证清单](LocalVerificationHandoff.md) · [Loomi 互通与桌面操控方案](LoomiParityAndComputerUse.md) · [主动式轻量脉络 v2](LoomProactiveArchitecture.md) · [脉络历史设计与迁移](LoomDesign.md) · [连续历史回放规范](LoomReplay.md) · [前端工程约定](FrontendConventions.md) · [四轮用户旅程双盲审计总报告](UserJourneyAudit.md) · [工程铁则](../AGENTS.md)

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
- [ ] **独立事项 macOS 实机验收（B3-01 / B3-05 / B4-03）**：按 [LocalVerificationHandoff.md](LocalVerificationHandoff.md) §5 在本地 macOS 核对辅助功能外部划词（剪贴板零污染、密码框与敏感应用跳过、快速切窗竞态）、交互面板排队参数延续，以及英文态菜单栏托盘/原生确认窗与双语窄屏视觉抽检。

---

## 三、下一阶段主闭环纵深增强待办（P1 · 严守薄本体与可控原则）

以下主闭环纵深项与通用办公基础补齐六波次（完整逐波技术规格与行数拆分守卫详见 [通用办公基础能力补齐方案（OfficeFoundationsPlan.md）](OfficeFoundationsPlan.md)）均严守薄本体原则，不膨胀为重型套件、不引入云端账号、零静默外发：

- [x] **VEL-DEEP-01 · 全局与 Loomi 隐私模式开关及隐私信息模型无缝路由**（2026-12-31 已合入）
  - **极简两元素配置（全局配置 + Loomi 继承或单独覆盖）**：
    1. **隐私模式开关（默认打开）**：在「设置 → 对话与模型」提供全局开关，服务必须使用云端模型又需守住最后一道防线的用户；若用户全程使用本机或企业私有可控模型，关闭隐私模式即可全部走常规模型（暂停隐私分流、脱敏与 `local_only` 阻断）；
    2. **隐私信息模型（全局配置，Loomi 默认继承并支持覆盖）**：可选本机（Ollama / LM Studio / MLX）、自建私有服务器或任意云端 API / ACP 模型。
  - **纯本机三层确定性判定（零外网预检、零新增 CJK 正则）**：来源显式标签（`local_only` 源/引文、受保护路径规则）→ `@loomer/core/privacy` 高敏结构化 PII 校验（身份证/银行卡/手机/SSN/API 密钥/个人薪酬，排除普通邮箱与 IP 防误切）→ 对话输入框显式「本轮隐私保护」盾牌切换；命中后隐私模式开启时自动路由至隐私信息模型，发往外部模型叠加 [ReversiblePiiShield.ts](../packages/shared/src/ReversiblePiiShield.ts) 本机可逆脱敏与回包还原，并保持多轮历史防侧漏。
- [x] **VEL-DEEP-02 · 交付闭环反哺深化：外发后自然跟进追踪与《写作/汇报风格卡》**（2026-12-31 已合入）
  - **外发后逾期跟进（零新表）**：将经 [ActionJournal.ts](../packages/context-loom/src/lite/ActionJournal.ts) 签发 `verified` 且含明确对方回复/确认预期的外发事项，自然接入 [LoomWorkWaiting.ts](../packages/context-loom/src/lite/LoomWorkWaiting.ts) 单层前置等待——对方按时回复自动销项，超期未回才温和浮出轻量跟进草稿卡；
  - **《个人口吻与汇报风格卡》**：从用户在右栏对 Loomi 草稿反复人工修订的语气、称呼与结构差异中提炼显式风格条（按对象/场景挂载，支持随时查看、编辑与一键停用），让预制草稿越用越贴合本人表达习惯。
- [x] **VEL-DEEP-03 · 音视频与会议记录显式汇入 Loomi 证据链**（2026-12-31 已合入）
  - **薄接线与开放标准文件边界（不造重型独立会议软件、绝不静默监听系统音频）**：空间内音视频（`.m4a` / `.mp3` / `.wav` / `.mp4` / `.mov` / `.webm` 等）支持一键「转写为文档」或「转写并归入 Loomi」，经本机离线 `sherpa-onnx` 生成同目录伴生标准 `.md`（复用 `<!-- veloom-audio: ... -->` 与 `[MM:SS]` 边录边写格式，方便修正 ASR 错字与复用）；Markdown 边录边写文档支持显式点击「归入 Loomi 脉络」；全局快捷收集箱拖入临时录音直入当日记录不污染项目目录；
  - **原声锚点回跳（等待用户手动点播）**：引文透出文件定位与时间戳，点击引文打开右栏伴生 `.md` 高亮定位对应 `[MM:SS]` 行并就绪音频进度条，等待用户手动点播核实原话，口头拍板与邮件/表格数据自动触发双时态更新与冲突核对。
- [x] **VEL-DEEP-04 · 主动式「Loomi 会前简报 Surface 推送」与极简收口「Loomi 记忆」**（2026-12-31 已合入）
  - **主动会前简报与对话检索双入口（零独立检索弹窗，原生 `veloom-ui` Surface）**：由 [LoomPreMeetingPush.ts](../packages/context-loom/src/lite/LoomPreMeetingPush.ts) 在临近会议前 30 分钟内后台自动触发（持久化 `work_cards` 去重防重推），复用 [LoomEntityAliases.ts](../packages/context-loom/src/lite/LoomEntityAliases.ts) 1-Hop 别名图汇总待办、对方待回、我方承诺、硬红线与近期原件后经 Loomi 模型提炼（异常时确定性回退），以主动消息（`assistant_proactive`）直接推送官方三段式 `veloom-ui` 交互式 Surface 卡片并支持一键在右栏工作台展开联动；同步支持从 `LoomiMattersPanel` 临近会议条 / `⌘K` 手动触发（`op: "publishPreMeetingBrief"`），以及对话工具 `veloom_loom_search` 新增 `mode: "meeting_brief"`（[LoomiToolHandlers.ts](../apps/desktop/src/LoomiToolHandlers.ts)）供自然语言追问会前背景；
  - **极简单列表「Loomi 记忆」（无重型星图/独立抽屉）**：以轻量折叠区块收纳在 [SettingsLoomiSection.tsx](../packages/ui/src/components/SettingsLoomiSection.tsx) 的「Loomi · 概览与行为」内（[LoomiMemoryPanel.tsx](../packages/ui/src/components/LoomiMemoryPanel.tsx)），以单一清晰列表透明呈现约束偏好、已沉淀事实、人物别名归并与已降噪静音项，支持一键修改（触发 Principal 纠偏锁）、撤回、解除误合并别名或取消误静音。
- [x] **VEL-OFFICE-CLIPBOARD（Wave 1）· AI 回复富格式双通道复制与对话表格直贴 Excel / 导出 `.xlsx`**（2026-12-31 已合入，详见 [OfficeFoundationsPlan.md](OfficeFoundationsPlan.md) §3.1）
  - **富格式无缝带出**：在 [MessageTimeline.tsx](../packages/ui/src/components/MessageTimeline.tsx)、[LoomiCards.tsx](../packages/ui/src/components/LoomiCards.tsx) 与 [RightAgentWorkCards.tsx](../packages/ui/src/components/RightAgentWorkCards.tsx) 默认通过 `ClipboardItem` 同时写入带内联排版样式的纯净 `text/html` 与清洗版 `text/plain`（直贴微信/飞书/钉钉/Word/邮件保留层级与表格边框），次级菜单保留「复制原始 Markdown」；
  - **对话表格悬浮操作**：在 [MarkdownView.tsx](../packages/ui/src/components/MarkdownView.tsx) 表格右上角提供一键「复制表格（TSV + HTML 直贴 Excel 零错位）」与「导出 `.xlsx`」（主进程 `exceljs` 自适应列宽 + [CoreExportFiles.ts](../apps/desktop/src/CoreExportFiles.ts) 防覆盖防回流落盘）。
- [x] **VEL-DEEP-05（Wave 2）· 应用内轻量看图缩放批注与发前隐私打码弹层（零外部依赖 · 严守非全局截屏工具边界）**（2026-12-31 已合入，详见 [OfficeFoundationsPlan.md](OfficeFoundationsPlan.md) §3.2）
  - **双模式极简闭环（0 KB 外部 npm 依赖，主对话与 Loomi 共用）**：不触碰系统全局截屏热键与录屏权限；将 [ChatAttachments.tsx](../packages/ui/src/components/ChatAttachments.tsx) 的 `AttachmentImageLightbox` 抽离升级为独立 PascalCase 模块群（联动 [SafeMediaPreview.tsx](../packages/ui/src/components/SafeMediaPreview.tsx) 与 [ImageZoomStage.tsx](../packages/ui/src/components/ImageZoomStage.tsx)）——对话内看图支持无级缩放平移与框选/箭头/`①②③` 序号标点/文字，落笔隐式克隆内存副本并一键「带批注追问」；输入框待发图片额外开放不可逆大颗粒均值马赛克/纯色打码与极简裁剪（发送后即焚内存原图）；
  - **像素烤死与本地磁盘路径强制断联**：离屏 Canvas 按原图物理分辨率压平导出扁平 PNG 并剥离 EXIF/GPS；对本地拖入图片（见 [ChatAttachments.ts](../apps/desktop/src/ChatAttachments.ts)）一旦打码/裁剪/批注，强制清空 `path` / `relativePath` / `documentRef` 并撤销本次拖入新增的临时外部路径授权（绝不覆写磁盘原文件），杜绝本地 ACP CLI 绕过脱敏 `dataBase64` 直读磁盘原图。
- [x] **VEL-OFFICE-SCOPED-REF（Wave 3）· 全预览器「局部区域引用」统一芯片化收口**（2026-12-31 已合入，详见 [OfficeFoundationsPlan.md](OfficeFoundationsPlan.md) §3.3）
  - **消除丢参与输入框文本污染**：扩展 [CoreTypes.ts](../packages/shared/src/CoreTypes.ts) `PromptAttachment.docScope` 对接 [DocumentReader.ts](../packages/shared/src/DocumentReader.ts) 既有页码/行列/段落选择器；修复右栏 [DocumentPreviewStage.tsx](../packages/ui/src/components/DocumentPreviewStage.tsx) 导图选区丢失 `nodeIds`，将表格/PDF/Word/PPT 浮条提问统一收口为结构化局部范围附件芯片（不再往 `textarea` 硬塞大段模板文本）；
  - **左缘胶囊选区感知与多页缩略图选区**：升级 [RightWorkbenchSendToAiPill.tsx](../packages/ui/src/components/RightWorkbenchSendToAiPill.tsx) 优先发送当前活跃局部选区（下拉可切换整文件），并在 [PdfPageThumbRail.tsx](../packages/ui/src/components/PdfPageThumbRail.tsx) 与 [PptSlideThumbRail.tsx](../packages/ui/src/components/PptSlideThumbRail.tsx) 支持 `Shift / ⌘` 多选连续或区间页一键引用追问。
- [x] **VEL-OFFICE-FORMATS（Wave 4）· 四大真实收件盲区格式直通（`.xls` / `.heic` / `.zip` / `.eml`）**（2026-12-31 已合入，详见 [OfficeFoundationsPlan.md](OfficeFoundationsPlan.md) §3.4）
  - **真假 `.xls` 双路解析与 `.heic` 视觉入栈**：先将 [SpaceViewEditorStage.tsx](../packages/ui/src/components/SpaceViewEditorStage.tsx)（~944 行）子分支抽离降行；嗅探伪装成 `.xls` 的 HTML/XML/CSV（含 `gb18030`）纯 TS 直解，真实 OLE2 `.xls` 走轻量 BIFF8 只读提取或无头 `soffice` 回退（同步覆盖旧版 `.ppt`）；主进程将 iPhone `.heic`/`.heif` 隔离转码为标准 JPEG 字节流打通多模态识图与发前打码；
  - **`.zip` 免解压透视与 `.eml` 原件只读预览**：复用 [SafeArchiveExtract.ts](../apps/desktop/src/SafeArchiveExtract.ts) 防炸弹/防穿越守卫实现 `.zip` 树状目录只读透视与一键安全解压；纯 TS 解析 `.eml` 信头、正文与内嵌附件提取，离线沙箱 100% 阻断外链追踪像素。
- [x] **VEL-OFFICE-COMPARE（Wave 5）· 非 Git 任意双文档确定性对比（合同/报价单红线核对）**（2026-12-31 已合入，详见 [OfficeFoundationsPlan.md](OfficeFoundationsPlan.md) §3.5）
  - **零 Token 段落与单元格级精确 Diff**：新建独立面板挂载至 [RightChangesTab.tsx](../packages/ui/src/components/RightChangesTab.tsx) 并列「文档对比」子标签（非 Git 办公文件夹默认选中）及空间文件右键菜单；复用 `DocumentReader.ts` + `diff` 对任意两份 `.docx` / `.pdf` / `.xlsx` / `.csv` / `.md` 执行确定性段落词级或表格单元格级对比，并支持一键将真实差异块送交 AI 评估风险。
- [x] **VEL-OFFICE-BATCH-PACK（Wave 6）· 空间文件树多选零 Token 快捷合件与干净打包**（2026-12-31 已合入，详见 [OfficeFoundationsPlan.md](OfficeFoundationsPlan.md) §3.6）
  - **独立菜单子模块挂载**（不膨胀 ~908 行的 [WorkspaceFileTree.tsx](../packages/ui/src/components/WorkspaceFileTree.tsx)）：多选 PDF + 图片（发票/凭证）调用 `pdf-lib` 按序自适应拼合单份 A4 PDF；多选文件/目录调用 `zip-stream` 流式输出干净 `.zip`（自动过滤 `.DS_Store`、`Thumbs.db`、`.assets` 等系统杂项）。
- [ ] **VEL-DEEP-06（Wave R1–R5）· 周期办公「复刻模式」（Excel / PPT / Word 纯血缘逻辑提炼、拓扑分片接力与全局对账闭环）**（详见 [ReplicationModePlan.md](ReplicationModePlan.md) v1.4）
  - **只通物理管道、零私有配置 DSL 与流程状态机枷锁（Wave R1–R3）**：为 [PortableRuntimeTools.ts](../apps/desktop/src/PortableRuntimeTools.ts) / [PortableRuntimeService.ts](../apps/desktop/src/PortableRuntimeService.ts) 补齐无外网沙盒会话级执行租约、20s 前台等待窗口、外部拖入路径只读穿透与 `VELOOM_SCRATCH_DIR` 隔离草稿黑板（`SafeTrash` 回收）；内置通用复刻技能，按用户当前目标查证偏差、自主适配并纠正生成错误，仅在缺乏依据或业务口径变化尚待用户决定时集中询问。扩展 [StorePersonalSkills.ts](../packages/config-store/src/StorePersonalSkills.ts) / [PersonalSkillTool.ts](../apps/desktop/src/PersonalSkillTool.ts) 按工作保存参数对照表（`kind: "replication"`，核心复刻逻辑 `REFERENCE.md` 优先，参考参数对照表 `shards/parameters.md` 提供可调整的基准，可扩充分片，兼容旧版 `SKILL.md`），与普通技能分开，支持拓扑分片按需读取与 API / ACP CLI 双引擎对等暴露，长期变化原位更新对应事实；为 [GoalDriver.ts](../apps/desktop/src/GoalDriver.ts) 新增 `waiting_user` 一次性答疑停表与回话自动唤醒离合器，并基于离屏窗口补齐零外部 Office 依赖的 `veloom_render_office_snapshot` 页面视觉快照工具；
  - **纯机械 OOXML 原子库、`/replicate` & `/replay` 双斜杠与全局对账终审（Wave R4–R5）**：便携 Python 预置 `veloom_office_kit`（攻克 Excel 合并表头/隐藏行列解剖与 `target_census.json` 普查、动态扩行平移合并格/条件格式、活公式 `<f>` + `<v>` 缓存值双写防预览空白、透视表 ZIP 级无损换底表、图表 `Series` 包边体检，以及 PPT 参考参数提取与 `<p:timing>` 动效注入）；输入框支持文件夹拖入展开、`[源]/[目标]` 胶囊秒切与参数对照表二级选择。`/replicate` 只审阅保存该工作的参数对照表，`/replay`、Loomi 和定时任务直接选表。驱动「Python AST 三级折叠 → 顺拓扑实算记账 → 根因归并一次性提问 → 同一内置方法配合候选对照表净室彩排 `0.00` 误差入库 → `DuckDB` 分段接力 + 四层全局终审与《全局对账回执》」完整闭环。
---

## 四、已落地阶段性里程碑（2026-12-26 – 2026-12-30 收口）

- [x] **VEL-RELEASE-POLISH · Chrome 式多窗口可拆卸工作台、解耦存储与加密备份、可选示例空间与全仓发布级工程加固（2026-12-29 收口）**：
  - 落地主进程 `WorkbenchWindowHub` 与 `#workbench` 多窗口架构，支持单标签/整栏 Chrome 式拖拽拆出与合并、双模式预览（条外缩略图 ↔ 条内极简标签条）、空间文件直达独立窗口与「窗口中」状态徽章、「回到空间 / 移入对话右栏」及定向「发给 AI」会话路由与窗口项目/会话强绑定。
  - 完成用户项目文件夹与应用数据库彻底解耦、外部自动备份目录及标准 `.zip` / AES-256-GCM 加密 `.vbackup` 原子无损还原（含并发写静默互斥与 Zip Bomb 上限守卫）。
  - 完成全仓技术债与启动瘦身棘轮（跨包相对导入 `631 → 0`、裸 `window.veloom` `81 → 0`、A11y 警告 `59 → 0`、16 个超大生产文件领域拆分、首屏抽离 688 KB MDXEditor/Lexical）、可选「体验示例空间」入口、全栈中英人话报错翻译、52 组亮/暗/英文视觉基线、全套开源社区文档（`CONTRIBUTING.md` / `SECURITY.md` / `.github` 模板）及 103 项真实桌面用户流 E2E 回归。

> **完整设计方案与验收矩阵（M01–M19）**：详见 [Loomi 记忆可靠性、轻量检索与工作衔接升级方案（LoomMemoryPlan.md）](LoomMemoryPlan.md)（2026-12-26 精简定稿并完成全部三阶段实现、17 项深度审计加固与自动化回归验收，零额外本地模型/向量库部署）。

- [x] **VEL-LOOM-MEMORY-P1 · 第一阶段：记忆可靠性（P0 必做，M01–M07）** — 适用要求前置选材（修复 `ownerRules.slice(0, 12)` 静默截断，[LoomContextSelection.ts](../packages/context-loom/src/lite/LoomContextSelection.ts) + 硬约束超预算门禁）、引用与实际展示范围严格一致（[LoomEvidenceScope.ts](../packages/context-loom/src/lite/LoomEvidenceScope.ts)）、回答覆盖与盲区诚实声明（[LoomCoverageSummary.ts](../packages/context-loom/src/lite/LoomCoverageSummary.ts)）、偏好学习去重与差异窗口语义归并及「停止采用」（[LoomPreference.ts](../packages/context-loom/src/lite/LoomPreference.ts)）。
- [x] **VEL-LOOM-MEMORY-P2 · 第二阶段：轻量检索修复与按需综述（P0 必做，M08–M12）** — 恢复 [LoomSearch.ts](../packages/context-loom/src/lite/LoomSearch.ts) FTS5 词法 `rank` 顺位、兼容 500 字符的严格受控多词与双时态时间窗查询（[LoomSearchQuery.ts](../packages/context-loom/src/lite/LoomSearchQuery.ts)）、一层有界关联与同轮查询去重、按需实时投影项目综述（[LoomProjectOverview.ts](../packages/context-loom/src/lite/LoomProjectOverview.ts)，无持久综述缓存表）。
- [x] **VEL-LOOM-MEMORY-P3 · 第三阶段：轻量工作衔接与显式技能保存（P1 按需轻做，M13–M19）** — 复用 `next_steps_json` 的单层前置等待（[LoomWorkWaiting.ts](../packages/context-loom/src/lite/LoomWorkWaiting.ts) 抑制普通催办与空转、保留本人闹钟与临近截止风险提醒并接入交付复核与撤回/清除联动）、显式指令触发统一弹窗审阅的个人技能原子落盘/停用/废纸篓移除与备份恢复隔离（[StorePersonalSkills.ts](../packages/config-store/src/StorePersonalSkills.ts)、[PersonalSkillTool.ts](../apps/desktop/src/PersonalSkillTool.ts)、[PersonalSkillEditorModal.tsx](../packages/ui/src/components/PersonalSkillEditorModal.tsx)），以及跨阶段迁移与性能基准回归验收。

---

## 五、已完成清理与视觉打磨（2026-12-25 收口）

- [x] **VEL-CLEANUP-LEGACY-LOOM · 右栏移除「内容索引」（改为 3 格）及全仓旧版脉络彻底清理**（2026-12-25 已完成收口）
  - **保留红线（完整保留）**：Loomi 前端（`ProactiveAgentView`、`LoomiDialog`、全部 `Loomi*`、`LoomiMattersPanel`、`RightAgent*`、`SettingsLoomi*`、`CoreSettings*`、`AgentDelivery`）、Loom Lite 内核（`packages/context-loom/src/lite/*`、`loom-lite.sqlite`、`actions.sqlite`、`LoomTools`）、复用的多源采集/交付底座与 `QuickInbox`；该阶段暂留的旧 `HistoryRunner.ts`、`CoreWorker` 及历史引擎表随后已彻底退役，`packages/context-loom/src/core/` 收敛为精简共享原语与单表 `meta` 状态库。
  - **1. 右栏方案 B（移除「内容索引」与空壳旧标签，改为 3 格）**：
    - [x] 右栏新标签页启动页（[RightWorkbenchGuide.tsx](../packages/ui/src/components/RightWorkbenchGuide.tsx) 与 [RightWorkbenchTabBody.tsx](../packages/ui/src/components/RightWorkbenchTabBody.tsx)）收口为 3 格「本地文件 / 变更 / 终端」；
    - [x] 已移入废纸篓删除 `RightContentCatalog.tsx`（536 行）及 `.rcat-*` 样式（[ThemeRightWorkbench.css](../packages/ui/src/styles/theme/ThemeRightWorkbench.css)），移除 [DocumentPreviewHeader.tsx](../packages/ui/src/components/DocumentPreviewHeader.tsx) / [RightWorkbenchArtifacts.tsx](../packages/ui/src/components/RightWorkbenchArtifacts.tsx) 旧入口，以及 `loom_note` / `loom2_doc` / `loom2_action` 右栏标签、`LoomCatalog.ts`、`LoomRoleLabels.ts`。
  - **2. 前端彻底大扫除（0 运行时调用的旧脉络/旧待办代码）**：
    - [x] 已移入废纸篓清理 60+ 已卸载旧组件与辅助文件（旧 `LoomWorkbenchV2*` / `RightLoomV2Tab.tsx` / 星图 `LoomStar*` / `LoomLibrary*`、旧 `TodoReviewHub*` / `TodoCatalog*` / `TodoManuscripts` / `TodoDeliveriesPanel`、旧 `CoreBriefPanel` / `BriefAsideLine` / `CoreProposalCard` / `CoreReprepare` / `CoreExport` / `CorePanorama*` / `CoreDraftRevisionBar` / `CorePlanReview` / `CoreDocumentConflict` / `CoreDocumentMerge`、`CoreDeliveryImpact` / `CoreEvidenceDialog` / `CorePreviewAccess` / `CoreDocumentAccess` / `CoreLearningMap` / `CoreLearning` / `CoreRecheck` / `MatterCorrection` / `LibrarySuggestion` / `ConversationSidebar` / `UsageStats*` / `SchedulesSidebar`）、10 个未导入死 CSS 文件及活样式表内大段死规则（`ThemeTodoAndSettings.css` `.vl-todo-*`、`ThemeRightDevWorkbenchPart2.css` `.vl-loom2-right-*`、`ThemeRightWorkbench.css` `.rcat-*`）；
    - [x] 已清理 [UseLoomState.ts](../packages/ui/src/app/UseLoomState.ts) / [UseAppNavigation.ts](../packages/ui/src/app/UseAppNavigation.ts) / `PageVisit` / [AppTitlebarBreadcrumbs.ts](../packages/ui/src/app/AppTitlebarBreadcrumbs.ts) 20+ 死状态字段，剪除 1,273 组中英死 i18n 键（同步移入废纸篓退场 34 个旧界面回归测试/fixture 与 8 个旧打包态 v1 测试脚本）。
  - **3. 后端、IPC、共享类型与主包瘦身（不影响 `loom-eval`）**：
    - [x] 将 [ActionJournal.ts](../packages/context-loom/src/lite/ActionJournal.ts) / [ActionMaterial.ts](../packages/context-loom/src/lite/ActionMaterial.ts) 改为直接导入 `DeliveryPrimitives.ts`，将 [LiteStateHost.ts](../apps/desktop/src/LiteStateHost.ts) 的 `retiredDeliveries` 与 `core/Delivery.ts` 解耦，切断 16 个旧 v1 引擎模块拖入桌面主包 `main.js`；
    - [x] 已移入废纸篓删除 0 运行时且 0 `loom-eval` 依赖的死后端文件（`DesktopLoomLegacy.ts`、`CoreExport.ts`、`CorePlanHost/Work/Files/Output.ts`、`ChatLibrary.ts`、`ExtractionOrder.ts`、`SelfCommitments.ts`、`LibraryRecall.ts`），并清理 [DesktopLoom.ts](../apps/desktop/src/DesktopLoom.ts) / [ChatMatterReferences.ts](../apps/desktop/src/ChatMatterReferences.ts) / [LoomGlossaryTerms.ts](../apps/desktop/src/LoomGlossaryTerms.ts) 不可达旧分支（该阶段暂留的 `CoreWorker.ts` 与 `core/Evidence.ts` 已于 2026-12-30 随旧内核一并彻底退役移入废纸篓）；
    - [x] 已清理 [CoreLoomIpc.ts](../apps/desktop/src/CoreLoomIpc.ts) / [Preload.ts](../apps/desktop/src/Preload.ts) / [IpcContract.ts](../packages/shared/src/IpcContract.ts) / [IpcSchemas.ts](../apps/desktop/src/IpcSchemas.ts) 中 11 个死 `veloom:core:*` IPC 通道与 10 个死 `loom2.*` 手工待办包装。
  - **4. 活文案与剩余交互收口（已完成双语文案迁移）**：
    - [x] 已将全仓仍在运行的中文/英文界面文案中的「脉络」/`Loom` 统一改为 `Loomi`；
    - [x] 普通对话与 Markdown 划词中的收集箱入口文案已统一改为「发给 Loomi / 存入 Loomi」（英文 `Send to Loomi` / `Save to Loomi`）。

- [x] **VEL-UI-SETTINGS-TAG-BUTTON-CONTRAST · 修复设置页「Tag 不像 Tag、按钮不像按钮」的视觉混淆**（已落地收口）
  - **现状问题与根因**：
    1. **设置折叠行与状态 Tag 误用纯白控件底色，外观形同无边框幽灵按钮**：[ThemeModalsRefined.css](../packages/ui/src/styles/theme/ThemeModalsRefined.css) 中 `.vl-settings-panel .pill-tag` 使用了专为交互控件设计的纯白底色 `background: var(--vl-modal-control)` + 极浅描边 `--vl-modal-hair`，导致 [SettingsSecuritySection.tsx](../packages/ui/src/components/SettingsSecuritySection.tsx)（`拦截 7 · 放行 8`、`8 条规则`、`0 个目录`）、[SettingsNetworkEnvSection.tsx](../packages/ui/src/components/SettingsNetworkEnvSection.tsx)（`6 / 6 就绪`、`未配置`）、[SettingsChatAgentSection.tsx](../packages/ui/src/components/SettingsChatAgentSection.tsx)（`高级`）与 [SettingsGeneralSection.tsx](../packages/ui/src/components/SettingsGeneralSection.tsx)（`8 项`）右侧全部浮出纯白块，与相邻真实按钮（如 `重新打开`）视觉角色混淆。
    2. **Computer Use 权限列表里只读状态 Tag 与操作按钮视觉完全撞脸**：[ComputerUsePanel.module.css](../packages/ui/src/components/ComputerUsePanel.module.css) 中 `.ruleBadge`（`已允许` 只读标签）与 `.ghostBtn`（`撤销` 操作按钮）采用了**完全相同的** `background: var(--vl-bg)` + 极淡 `border: 1px solid var(--vl-border-l2)` 胶囊样式，导致 `已允许` 没有状态语义色、而右侧 `撤销` 看起来毫无按钮触感与边界感。
  - **统一整改方案**：
    1. **明确「Tag（只读状态/计数）」与「Button（可点操作）」的视觉边界**：
       - 折叠行右侧纯计数/元信息（`8 项`、`8 条规则`、`0 个目录`、`拦截 7 · 放行 8`、`未配置`、`高级`）：去掉纯白浮底，收敛为安静的**凹陷浅灰小胶囊（`--vl-subtle` 无硬白底）或 macOS 风格纯灰辅助文字**，与右侧 `>` 箭头自然贴合；
       - 具明确正向/负向语义的状态 Tag（`已允许`、`6 / 6 就绪`、`已禁止`）：对齐离线语音包 `✓ 已就绪 · 263 MB` 范式，统一使用语义浅底深字胶囊（`--vl-success-soft`/`--vl-success-ink`、`--vl-danger-soft`/`--vl-danger` 等）；
       - 操作按钮（`ComputerUsePanel` 的 `撤销` 及全设置页同类中低频操作按钮）：淘汰组件私有 `.ghostBtn` 弱边白块，统一复用 V3 规范按钮原语（次级实感按钮用 `.vl-modal-pill-btn` 带清晰 `--vl-border-l3` 描边与投影，或破坏性轻操作用对齐 `卸载` 的透明悬停 `.vl-modal-text-btn.is-danger`），同步全量扫描其余设置分区避免同类混淆。

---

## 六、下阶段通用底座规划（「薄本体 + 强插件 + 不限制 AI」原则，2026-12-25 定性）

> **完整设计方案**：详见 [核心通用底座能力增强方案（CoreCapabilitiesPlan.md）](CoreCapabilitiesPlan.md)（按 Wave A → Wave E 分波次实施）。
>
> **防跑偏铁律（吸取 `evercalc` 教训）**：
> 1. **绝不再造替 AI 干活的重型业务引擎**：不做数据清洗工作台、私有公式计算表、指标库、BI 拖拽建页器、DAG 流程编排器等写死规则的界面——模型升级后必成历史包袱；
> 2. **插件/Skill 优先**：第三方平台接入与垂直批处理技能全部交给插件与 Skill 生态按需安装，本体绝不膨胀；
> 3. **本体只建 4 块最基础、最通用、不限制 AI、且强耦合界面/安全边界的薄底座**，交付物始终保持开放标准文件（`.md` / `.html` / `.docx` / `.xlsx` / `.pptx` / `.pdf` / 通用音视频）。

- [x] **VEL-BASE-HTML-INTERACTIVE · 修复右栏 HTML 预览生产态无法交互 Bug、标准 HTML 反向接入对话内交互与通用导出 PDF / 高清图**（2026-12-25 已合入 `main`）
  - **已定位根因**：生产态主机窗口 CSP（[HtmlPreviewCsp.ts](../packages/shared/src/HtmlPreviewCsp.ts)）为 `script-src 'self' 'wasm-unsafe-eval'`（不含 `'unsafe-inline'`），而 [CodeFileEditor.tsx](../packages/ui/src/components/CodeFileEditor.tsx)、[RightWorkbenchArtifacts.tsx](../packages/ui/src/components/RightWorkbenchArtifacts.tsx) 与 [RightAgentRichInspector.tsx](../packages/ui/src/components/RightAgentRichInspector.tsx) 使用 `<iframe srcDoc>`，按 Chromium 规范强继承父窗口 CSP 导致内联 `<script>`/`onclick` 全部被拦截；同时 `sandbox="allow-scripts"` 缺失 `allow-forms`。
  - **已定修复与交互设计**：
    1. 默认 HTML 预览（工作区 `.html`、聊天 HTML 代码块、Loomi HTML 卡片）不切入带持久化登录态与联网权限的右栏 `<webview>`（`persist:veloom-browser`），而是复用现有离线自定义协议 [SurfaceSandbox.ts](../apps/desktop/src/SurfaceSandbox.ts)（新增不注入 `AppBlock` 默认样式的 `raw` 模式并放行 `allow-forms`），以独立离线 HTTP CSP 响应头脱离父窗口继承，保留「预览 ↔ 源码」切换、AI 修订确认卡与零外网泄露隔离；
    2. **标准 HTML 反向接入对话内 Surface/AppBlock（已定案）**：完整 `html` 文档不再刷屏源码，**全部默认先呈轻态封面、均需手动点击「运行」再加载**；落盘 `.html` 文件成品卡保持紧凑外观（默认右栏打开）并附「原地展开」按钮在对话内操作；展开态采用**统一宽度 + 随窗口高度动态适配的克制舞台**（`clamp(320px, 48vh, 540px)`，绝不按长度擅自切去右栏），内置**有界自适应微缩算法**（`[0.75, 1.0]` 步长 `0.05`，仅对横向略宽或纵向 `1.0x–1.45x` 可一屏容纳的页面微缩，长滚动画布不强压，缩至下限后仍装不下必须保留横向+纵向双向滚动严禁裁切，顶栏附 `自动 ↔ 100%` 切换；`veloom-ui` 对话态采用紧凑密度档）；需要全幅操作时点既有的「在右栏展开」切入右栏；普通短 HTML 片段保留代码块并附「原地运行」按钮；
    3. 对确实依赖外网 CDN 资源或需调试的 HTML，后续仅在预览顶栏提供显式次级入口「在浏览器中打开」交由右栏浏览器承接；并同步用 Electron `printToPDF` / 截页为 HTML 与 Markdown 补齐一键导出排版级 PDF / 长图。
- [x] **VEL-BASE-BROWSER-BRIDGE · 右栏内置浏览器的受控 DOM 原子读写（原生 CDP，非 Playwright 端口暴露）**（2026-12-25 已合入 `main`）
  - **为什么不接 Playwright 端口**：不对外暴露 Electron 全局 `--remote-debugging-port`（防本机进程接管主窗安全风险），也不引入重型 Playwright / 额外 Chromium；直接基于 [RightBrowserTab.tsx](../packages/ui/src/components/RightBrowserTab.tsx) 与 [MainWindow.ts](../apps/desktop/src/MainWindow.ts) `did-attach-webview` 已持有的 `guest: WebContents`，通过 Electron 原生 `guest.debugger`（CDP）提供等价于 Playwright MCP 精髓的原子工具（无障碍树编号快照、导航、点击、输入、下拉/滚动、截屏、读取控制台/网络异常）。
  - **四个关键体验闭环**：
    1. **人机接管与状态指示**：AI 操控中在右栏顶栏展示轻量运行态与一键「暂停 / 我来接管」；
    2. **登录 / 扫码 / 验证码自然交接**：遇登录、2FA 或人机校验时自动暂停等待用户在右栏亲手完成，完成后无缝续跑；
    3. **下载直通项目并回传 AI**：网页后台导出的 Excel/PDF/账单直接安全落盘到当前项目目录（默认「待整理文件」）并将路径回传给 AI，串联「网页取数 → 自动处理」完整闭环；
    4. **多标签页与高危分级审批（已定案）**：允许 AI 在右栏新建/切换标签页避免覆盖用户当前页；授权后常规点击/筛选/翻页/导出免打扰，仅对**支付、删除、外发、登录/凭据提交与文件上传**等高危动作强制弹出原生审批弹窗。
- [x] **VEL-BASE-DOC-VOICE-ASR · Markdown 文档内「边录边写」与本地离线语音模型升级（已定方案 A）**（2026-12-25 已合入 `main`）
  - **产品形态（不单开独立听记模块）**：直接在 Markdown 文档编辑器内增加「录音听写」能力——完全本地运行，实时流式写入带时间戳转写文本到当前 `.md`（用户可同步在文档内手动记重点），本地录音同步存于当前文档同级**隐藏附件目录（如 `.assets/`）不打扰空间列表**，并在文档顶部挂载轻量播放条（点时间戳跳听原声、支持打开/导出音频）；录完后用户可随时将 `.md` 初稿或原始录音文件交给任意在线大模型做纠错、会议纪要提炼与待办提取。
  - **识别率升级（定案：方案 A + 默认高精中英双语档）**：继续复用现成跨平台按需下载基建（[SpeechInstaller.ts](../apps/desktop/src/SpeechInstaller.ts) / `sherpa-onnx-node`），默认推荐下载**高精中文/中英双语档（Paraformer / FireRedASR）**，`SenseVoiceSmall` 保留为设置中可选的轻量多语种档，并同步调优 [SpeechWorkerProcess.ts](../apps/desktop/src/SpeechWorkerProcess.ts) Silero VAD 参数（放宽 `threshold`、`minSilenceDuration` 与句首句尾留白，避免半句被硬切）。
- [x] **VEL-BASE-PORTABLE-RUNTIME · 按需启用的 `uv` 轻量便携脚本运行时（彻底替代重型 BI/清洗界面）**（2026-12-25 已合入 `main`）
  - **安装与隔离架构**：完全复用离线语音包的按需下载体验（零安装包增重，内置清华/阿里 PyPI 国内镜像 + 官方源回退 + SHA-256 校验，一键卸载移入废纸篓），拉取单文件 `uv`（~15 MB）托管独立 `python-build-standalone` 隔离 venv（`PYTHONNOUSERSITE=1`，不碰系统 Python / Xcode CLT / 宿主 PATH）。
  - **通用瑞士军刀基础包（~150 MB）**：预装 `duckdb`、`pandas`、`openpyxl`、`xlrd`、`numpy`、`scipy`、`pdfplumber`、`pypdf`、`python-docx`、`python-pptx`、`pillow`、`matplotlib`，并允许按需经用户审批后在隔离 venv 内增装包。
  - **薄接线与安全护栏**：绝不造数据清洗工作台/公式目录/指标库 UI；仅透传隔离运行时给 AI 现场写一次性脚本完成大表清洗、对账、统计、复杂 PDF 抽表、图片脱敏压图与批量文件整理；长耗时任务复用 `JobRegistry`/`OutputRing` 后台进度，目录权限与废纸篓保护复用既有边界，产物通过 `veloom_present_files` 直接交付预览。
- [x] **VEL-BASE-PDF-WORKBENCH · PDF 纯本地读写原子工具、右栏定位高亮与通用导出 PDF**（2026-12-25 已合入 `main`）
  - **内置纯 Node 原子工具（`pdf-lib` + 既有 `pdfjs-dist` / [ScannedPdfFallback.ts](../apps/desktop/src/ScannedPdfFallback.ts)）**：零 Python 依赖即可开箱完成结构化按页读取与 `AcroForm` 字段识别、合并/拆分/抽页/旋转/加水印、PDF 表单自动填写以及标准 PDF 高亮/便签 Annotation 批注回写（默认输出新文件，覆盖走审批 + 废纸篓）。
  - **右栏审阅定位高亮**：复用 [PdfPreview.tsx](../packages/ui/src/components/PdfPreview.tsx) 既有的 `computeMatchRects` 能力（注意拆出轻量定位/批注子模块以严守单文件 ≤ 950 行铁则），实现聊天审阅结论带页码与段落摘录锚点、点击直跳右栏 PDF 对应页高亮；
  - **全格式统一导出 PDF**：复用既有 [IsolatedPdfPrint.ts](../apps/desktop/src/IsolatedPdfPrint.ts) 为 Markdown、HTML 文件预览与 Surface 快照补齐一键导出排版级 PDF / 长图。

---

## 七、已完成里程碑归档

- [x] **VEL-UI-RIGHTPANE-CHROME & VEL-UI-BUTTON-AND-CARD-PARITY · 右栏多状态顶栏收束、全格式悬浮修订确认卡与全局 V3 按钮/卡片对齐（2026-12-23）**：
  - **顶栏骨架全格式统一与左空右挤治理**：保留全文档格式一致的顶栏骨架（不将 `编辑` / `···` 移入画布），在 `.right-pane` 隐藏重复文件名时通过 `.vl-right-header-meta` 为导图、Word、PPT、PDF、表格、Markdown、代码、图表与媒体/Artifact 补齐左侧轻量上下文或翻页控件；将 [CodeFileEditor.tsx](../packages/ui/src/components/CodeFileEditor.tsx) 的 `DocumentAiStatusCapsule` 移回右侧并补齐 `hideAiBanner` / `browseAiSignal`；将 [ChartPreviewCanvas.tsx](../packages/ui/src/components/charts/ChartPreviewCanvas.tsx) 顶栏统一对齐 `.editor-header`；[RightWorkbenchPane.tsx](../packages/ui/src/components/RightWorkbenchPane.tsx) 在当前标签已有待审草稿时自动隐藏全局 `.rp-draft-strip`。
  - **全格式悬浮修订确认卡重构**：[MindMapAiReviewBar.tsx](../packages/ui/src/components/mindmap/MindMapAiReviewBar.tsx) 与 [RevisionReviewLayer.tsx](../packages/ui/src/components/markdown/RevisionReviewLayer.tsx) 抽屉升级为右上角锚定悬浮确认卡（不再硬推画布/正文、消除框中框，导图缩放条移至右下角）；[UseMindMapAiReview.ts](../packages/ui/src/components/mindmap/UseMindMapAiReview.ts) 统一按实际 `parsedDiffItems.length` 计数并由顶栏绿色胶囊 `expanded` 状态联动展开/收起；待审期间导图/Markdown/代码顶栏 `编辑` 自动降级为中性描边胶囊以消除双黑主按钮；[RightChangesTab.tsx](../packages/ui/src/components/RightChangesTab.tsx) `.draft-card` 对齐 V3 平面卡片、相对路径标题与胶囊操作区。
  - **全局旧方角按钮收口、对话权限卡 V3 对齐、PPT 缩略条降噪与友好工具名**：[ThemeWorkbench.css](../packages/ui/src/styles/theme/ThemeWorkbench.css) 统一将 `.btn-primary` / `.btn-ghost` / `.btn-sm` / `.mm-tool-btn` 收口为 V3 全胶囊圆角（`--vl-radius-pill` + `corner-shape: round`）；[AppChatTimeline.tsx](../packages/ui/src/app/AppChatTimeline.tsx) 与 [ThemeWorkbenchPart3.css](../packages/ui/src/styles/theme/ThemeWorkbenchPart3.css) 重构 `.perm-card` 为平面边框 V3 卡片并在含拒绝选项时去重 `取消本次`；[OfficeDocPreview.tsx](../packages/ui/src/components/OfficeDocPreview.tsx) 与 [PptSlideCanvas.module.css](../packages/ui/src/components/PptSlideCanvas.module.css) 将 PPT 缩略条降噪为克制中性胶囊（内嵌 4px 圆角幻灯片缩略图）并收敛紧凑态底部状态栏；[MessageTimelineItems.tsx](../packages/ui/src/components/MessageTimelineItems.tsx) 新增 `formatToolDisplayTitle` 将 `veloom_*` 映射为目标文件名或双语友好名；打磨 `.vl-session-spinner` 间距与 `.rp-send-ai-btn` 左缘半胶囊露边；补齐 [UiPolishAndReviewCard.test.tsx](../packages/ui/src/components/UiPolishAndReviewCard.test.tsx) 单元测试与亮/暗无头 Electron 实图核验。

- [x] **对话接续和前台任务授权**　见[联合执行记录](DialogExecutionPlan.md)。普通对话切换目标时可选择正文、摘录或独立开始。模型菜单统一显示 ACP 官方模式与 API 三档。联网搜索按实际调用审批，取代二阶段独立开关。Codex 临时会话当前验证到 CLI 0.172.0。跨厂商实机复验范围见[本机交接清单](LocalVerificationHandoff.md)。

- [x] **桌面体验独立事项升级（B3-01 macOS 全局快捷键外部划词、B3-05 交互面板参数延续核对、B4-03 完整任务路径中英双语，2026-12-22）**：新增 [MacExternalSelection.ts](../apps/desktop/src/MacExternalSelection.ts) 与 [ComputerUseTargetPolicy.ts](../apps/desktop/src/ComputerUseTargetPolicy.ts)（仅在 `⌥Space` 唤起 Loomi 小窗前读取一次 `AXSelectedText`，严禁模拟 `⌘C`/触碰剪贴板/录屏权限，强制跳过密码框、`IsSecureEventInputEnabled`、未知角色、Veloom 自身、密码管理器/钥匙串与用户拒绝应用，单调 epoch 防快速开关竞态与 8,000 码点安全截断），配合 [ExternalSelectionCard.tsx](../packages/ui/src/components/ExternalSelectionCard.tsx) 纯内存临时卡片（不落草稿/收集箱/日志、显式发送按 `pasted_text` 材料送出）；复核 B3-05 交互面板参数延续全部不变量并通过 `SurfaceRegression` + `Surface.test.tsx`；拆分 [ZhCn.ts](../packages/shared/src/i18n/ZhCn.ts) 与 [EnUs.ts](../packages/shared/src/i18n/EnUs.ts)（编译期键集与 `{placeholder}` 强一致断言），新增 [UseLocale.ts](../packages/ui/src/app/UseLocale.ts) 与 [TrayMenuLabels.ts](../apps/desktop/src/TrayMenuLabels.ts) 打通首次引导、设置全部 7 分区与双语搜索、侧栏/命令面板/输入栏/审批卡/原生交付确认窗与托盘实时无刷新切换（老配置默认保留中文、切换不丢未发送草稿），扩充英文亮/暗视觉基线并补齐 [PhaseStandaloneRegression.test.ts](../scripts/PhaseStandaloneRegression.test.ts) 与 [PhaseStandaloneUi.test.tsx](../packages/ui/src/components/PhaseStandaloneUi.test.tsx) 自动化回归（macOS 实机清单已写入 [LocalVerificationHandoff.md](LocalVerificationHandoff.md) §5）。
- [x] **桌面体验四阶段升级（B2-02 邮件显式抄送与已授权空间附件、B2-03 飞书/企微群发与飞书任务受控执行、B2-04 macOS EventKit 日历直接写入与回读核验，2026-12-22）**：扩展 [ActionMaterial.ts](../packages/context-loom/src/lite/ActionMaterial.ts)、[ActionScope.ts](../packages/context-loom/src/lite/ActionScope.ts)、[LoomConversation.ts](../packages/context-loom/src/lite/LoomConversation.ts) 与 [CoreDeliveryMail.ts](../apps/desktop/src/CoreDeliveryMail.ts) 支持线程回复与独立邮件的显式 `Cc`（最多 10 人、禁密送、禁重复、逐一复核 `ownerProhibitsMail`、单人 `RCPT TO` 拒收在 `DATA`/`permit()` 前整封中止、不改变历史无抄送哈希）及主进程核验空间附件（[CoreDeliveryAttachables.ts](../apps/desktop/src/CoreDeliveryAttachables.ts) 经 `lstat`/`realpath` 防软链接逃逸、最多 4 文件且 ≤ 512 KiB、SHA-256 体积展示与发送前字节篡改熔断）；补齐飞书/企微 `dispatchActions` 模板声明与 [StorePlugins.ts](../packages/config-store/src/StorePlugins.ts) 旧装回填、多路径回执解析（无回读止于 `accepted`、`permit()` 后超时/缺回执标 `unknown`）及飞书任务专项确认文案（[CoreConfirmFormat.ts](../apps/desktop/src/CoreConfirmFormat.ts)）；新增 [CoreCalendarWriteMac.ts](../apps/desktop/src/CoreCalendarWriteMac.ts) 接入 macOS EventKit 按 `calendarIdentifier` 直接创建个人日程（零参会人/不发邀请、只读/拒权前置拦截、`[veloom-op:<ticket>]` 防重、回读升级 `verified` 与非 macOS 引导 `.ics`）及 `NSCalendarsWriteOnlyAccessUsageDescription` 打包声明；前端新增 [MailDraftExtras.tsx](../packages/ui/src/components/MailDraftExtras.tsx) 并接入回信编辑、审阅确认与日程详情，补齐 [Phase4DeliveryRegression.test.ts](../scripts/Phase4DeliveryRegression.test.ts) 与 [Phase4DeliveryUi.test.tsx](../packages/ui/src/components/Phase4DeliveryUi.test.tsx) 自动化回归（实机核对已同步至 [LocalVerificationHandoff.md](LocalVerificationHandoff.md)）。
- [x] **桌面体验三阶段升级（B2-01 Gmail/Microsoft 365 OAuth 2.0 + PKCE、B2-03 钉钉/飞书/企微多群发现与独立采集、B2-04 macOS 日历读取绑定与 RFC 5545 `.ics` 导出，2026-12-22）**：落地主进程 [MailOAuth.ts](../apps/desktop/src/MailOAuth.ts)（S256 PKCE + 一次性 `state` + `127.0.0.1:0` 回环回调 + `MailOAuthCredentialManager` 120s 单飞刷新与令牌轮换持久化 + 永久失效/临时故障分类 + Exchange Online `SMTP AUTH` 受限自动只读降级 + 备份脱敏与新机 `oauthNeedsReauth`）、[PluginOptionProbe.ts](../apps/desktop/src/PluginOptionProbe.ts)（主机可信 `optionProbe` 执行、探测前后账号核验、同名群组织/短 ID 消歧）与 [CoreConnectorCli.ts](../apps/desktop/src/CoreConnectorCli.ts) 多群展开（10 群上限、按群独立授权/游标/清除范围、兼容单群配置及旧装模板回填）、[CoreCalendarMac.ts](../apps/desktop/src/CoreCalendarMac.ts) 只读分组列出与 `calendarIdentifier` 抗重命名绑定、[CalendarIcsBuilder.ts](../packages/shared/src/CalendarIcsBuilder.ts)（RFC 5545 CRLF、UTF-8 ≤75 字节安全折行、时区/跨天全天日程、显式校验参会人邮箱）及防回流导出登记；拆分 [MailConnectorSettings.tsx](../packages/ui/src/components/MailConnectorSettings.tsx)、[CalendarConnectorSettings.tsx](../packages/ui/src/components/CalendarConnectorSettings.tsx) 与 [PluginGroupPicker.tsx](../packages/ui/src/components/PluginGroupPicker.tsx)，在日程卡与右栏详情接入「导出 .ics」并补齐 [Phase3ConnectorsRegression.test.ts](../scripts/Phase3ConnectorsRegression.test.ts) 与 [Phase3ConnectorsUi.test.tsx](../packages/ui/src/components/Phase3ConnectorsUi.test.tsx) 自动化回归（真账号/macOS 实机核对已归档至 [LocalVerificationHandoff.md](LocalVerificationHandoff.md)）。
- [x] **桌面体验二阶段升级（B1-01 ~ B1-05 联网检索与原生搜索协议 + B3-03 换模型分支重答，2026-12-22）**：按 [DesktopExperienceRoadmap.md](DesktopExperienceRoadmap.md) 落地直连 API 原生搜索协议（OpenAI Responses `/responses` + Chat Search `url_citation` 偏移、Gemini `googleSearch` + 服务条款内存态不落盘与搜索建议渲染、Perplexity `sonar` 显式 `disable_search: true` 关闭语义、仅确认 400/404/422 兼容错误触发单次受控降级并透出降级说明）、宿主 `web_search` 工具（Brave / Tavily / Exa / SearXNG / 免密钥 DuckDuckGo 含验证码识别 / 历史 Google CSE `2027-01-01` 下线提示，`SecretCodec` 加密与备份脱敏、直连/代理 SSRF 与 DNS/IP 固定/跨主机重定向密钥拦截、关闭搜索防绕过守卫）、搜索 MCP 去重与禁用静默改投、常规对话/Loomi 主窗/小窗「本轮允许搜索」控件与引用视图、设置「数据与环境 → 网络与环境」搜索服务管理、定时任务 `webSearch` 默认关闭权限；同步完成 B3-03 换模型重答（保留单点 `<RotateCcw />`、就绪非封禁模型下拉、默认「在新分支回答（推荐）」含模型/历史/附件/能力/发送方变化确认弹窗、SQLite v4 事务分支分叉与双向跳转条、原位成功后原子替换与防双击去重），并补齐 [DirectApiWebSearchRegression.test.ts](../scripts/DirectApiWebSearchRegression.test.ts)、[ChatApiAcpFaultsRegression.test.ts](../scripts/ChatApiAcpFaultsRegression.test.ts)、[WebSearchControl.test.tsx](../packages/ui/src/components/WebSearchControl.test.tsx) 与 [ModelRetryMenu.test.tsx](../packages/ui/src/components/ModelRetryMenu.test.tsx) 自动化回归（协议回放与组件交互验证已闭环，真密钥实网抽检已单列至节二待实机环境复核）。
- [x] **Veloom Surface（LoomSurface）与桌面体验一阶段升级及实测修复闭环（2026-12-22）**：上线对话与 Loomi 共用的声明式交互面板（`veloom-ui`，含 7 类 `Loomi*` 建议卡、参数联动 18 类图表、SQLite 状态持久化、右栏双向同步与安全参数引用溢出提示）与离线 CSP 沙箱应用（`veloom-app://sandbox/`，含主题令牌同步、零权重默认控件样式及 fail-closed `canShare` 追问填入复核）；按 [DesktopExperienceRoadmap.md](DesktopExperienceRoadmap.md) 落地第一阶段全部 4 项能力（B4-01 FTS5 历史检索与精确定位及防抖竞态/到达计数稳定化、B3-02 划词引用追问与核验转存、B4-02 零 LLM 离线 Markdown/Word/PDF 导出含面板已保存快照与草稿隔离、B3-04 提示词模板 CRUD 与 `/tpl` 展开）；完成 Loomi 三区卡片视觉对齐、导出弹层重构、混合回复气泡/卡片分离、npm 11 Electron 二进制与 Linux `chrome-sandbox` 启动预检，并通过 `test:surface`、`visual:baseline`（20 场景 / 78 几何断言）、`test:ui`（202 项）、`test:e2e` 与 `test:audit` 全量回归（原设计提案已归档至 [IntelligentUiArchitecture.md](archive/IntelligentUiArchitecture.md)）。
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
