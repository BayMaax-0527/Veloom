# Veloom 全链路真实用户旅程与四轮双盲深审总报告（Gemini × ChatGPT 终极去重合并版）

> **审计日期**：2026-12-15 · **审计基线**：`main @ 7bf91ca`（含双盲审计冻结基线 `887ca62` 及在途 UI 润色合并 `a2b83ba`）
> **审计方法**：融合 **Gemini 两轮静态源码全链路走查 + IPC/子系统交叉审计**（26 项）与 **ChatGPT 两轮 Playwright 真实 GUI + 本地 IMAP/SMTP/ICS 协议回环 + 真实大模型采集 + 多会话切换/停止/备份恢复实操深审**（首轮 18 项 + 二轮 16 项），逐条对照当前 `main` 源码完成 100% 代码级复核与去重归并。
> **修复闭环状态**：✅ **已于 `main @ 2ce2e79`（含后续同步 `45ca540`）全量修复闭环（51/51 项：12 P0 + 26 P1 + 13 P2）**；配套 `scripts/UserJourneyAuditBatch1Regression.test.ts` 至 `Batch6` 六套专项回归测试已纳入日常与跨平台 CI 门禁，独立封包公证项 `D-1` 已完成 `PackageRelease.ts --dry-run` 零写盘预演加固。
> **关联权威文档**：[架构与安全总纲](architecture.md) · [脉络设计总纲](LoomDesign.md) · [前端工程约定](FrontendConventions.md) · [开发待办清单](TODO.md)

## 一、四轮双盲审计去重总览

四轮审计（Gemini 首轮主路径 + Gemini 二轮子系统契约 × ChatGPT 首轮正向全路径 + ChatGPT 二轮「中途离开、并发切换、撤回、备份恢复后继续用」逆向生命周期深审）形成了完整的正交覆盖：

- **首轮双审高度互证（15 项同源根因）**：锁定了新装引导 `脉络已停用` 与选目录回跳重置、无空间主对话静默锁死、常规文字版 PDF/Office 附件零正文、`workspace-mcp` 与 `OfficeInPlaceEditor` 协议错位、脉络 `null` 默认引擎失效、快捷收集传文件 100% 触发 Zod 拒单、超 5,000 字外部附件越界拒读、Office 产物缺卡片、定时任务忽略 `backgroundProviderId` 等首轮高频断点；
- **ChatGPT 首轮新增（9 项）**：捕获了内联改写自动注入摘录混入 `user` 消息污染脉络 `chat` 来源、未登录 CLI 误标 `ready`、LibreOffice 中文版式乱码不回退、空间目录不随导出/AI 写盘自动刷新、以及 `context-loom` 记忆数字混拼、中文空格日期误杀、同源承诺重复待办等实测断点；
- **Gemini 跨子系统独有检出（11 项）**：覆盖了 Markdown 四路导出与脑图远程图裂图及 120ms 打印竞态、定时任务首选简报模板悬空与最小化后台外部 MCP 自动拒单、`importSkill` 漏刷会话、全局单例 `activeFileWatcher` 踩踏、日历连接器缺编辑/测活/`.ics` 选择器、受控交付面板多通道图标文案、纯 CLI 会话 `/compact` 硬截断与 IPC Schema 漂移；
- **ChatGPT 二轮状态生命周期新增（16 项）**：精准击穿了**旧轮次重试/编辑直接抹除后续历史**、**备份恢复按消息主键合并导致新旧冲突历史静默同发给模型**、**备份恢复擅自唤醒已暂停定时任务立即补跑**、**预约邮件签发后所有公开入口找不到撤回按钮**、**录音中途切会话把整段语音串写进新会话**、停止生成仍自动发出排队追问、CSS `display: none` 把备份敏感警告隐藏为 0 高度、以及终端切项目丢失进程输出等深层状态机缺陷。

去重合并后，全仓共收敛出 **51 项现阶段待修复有效断点**（`12 P0 + 26 P1 + 13 P2`，另附 **1 项暂缓的封包/公证发布项 `D-1`**）：

| 严重级别 | 去重后总数 | 双审共同命中 | Gemini 独有 | ChatGPT 首轮新增 | ChatGPT 二轮新增 | 核心特征与用户体感 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **P0 阻断、损毁与边界级** | **12** | 6 | 0 | 1 | 5 | 历史对话被静默删除、新旧备份分支同发模型、暂停任务被唤醒补跑、预约邮件无处撤回、语音跨会话串写、首装报错/附件零正文/IPC 拒单 |
| **P1 高摩擦、失真与可靠性** | **26** | 8 | 6 | 6 | 6 | 停止仍发队列、缺凭据仍跑定时任务、备份范围与隐藏提示失真、失败消息污染上下文、日历 3/3 归纳却零文档、脉络记忆混拼/日期误判 |
| **P2 体验打磨与可恢复中断** | **13** | 1 | 5 | 2 | 5 | 恢复后界面不刷新需重启、任务列表与记录矛盾、右侧发送钮中心压在分隔条上、切项目杀终端、引用移走报裸 `ENOENT` |
| **合计（现阶段统一修复）** | **51** | **15** | **11** | **9** | **16** | 覆盖全部核心业务与逆向生命周期，已按模块高内聚拆分为 **6 个原子提交批次** |

## 二、P0 阻断、历史损毁与隐私边界级断点详情（12 项）

### P0-1 · 新装首次引导第 2 步选文件夹重置回第 1 步，且第 3 步点「完成并开始使用」必报 `脉络已停用`（Gemini `P0-1` ∩ ChatGPT 首轮 `01`）
- **定位代码**：[OnboardingWizard.tsx](../packages/ui/src/components/OnboardingWizard.tsx)（第 58–114 行）、[StoreHelpers.ts](../packages/config-store/src/StoreHelpers.ts)、[Store.ts](../packages/config-store/src/Store.ts)（第 183–196 行）、[DesktopLoom.ts](../apps/desktop/src/DesktopLoom.ts)（第 384–391 行）。
- **修复方案**：仅在 `open` 打开边沿初始化一次向导状态（移除 `activeProjectId` 触发的回跳重置）；第 3 步提供显式「启用个人脉络」开关——未开启时直接完成普通初始化而不静默打开对话采集；仅在显式开启时先 `setEnabled(true)` 再拉取最新 `revision` 提交 `configure()`。

### P0-2 · 未打开本地文件夹时，主对话界面可打字但无法发送/拖拽附件且无引导（Gemini `P0-2` ∩ ChatGPT 首轮 `13`）
- **定位代码**：[Composer.tsx](../packages/ui/src/components/Composer.tsx)（第 325、536–537 行）、[UseChatActions.ts](../packages/ui/src/app/UseChatActions.ts)（第 485–496 行）。
- **修复方案**：放开主对话无空间态发送与粘贴/拖拽附件，发送时统一复用 `veloom.projects.ensureDefault()` 自动落入「个人工作区」。

### P0-3 · 常规文字版 PDF 与 Word/Excel/PPT 作为对话附件发送时，AI 收不到正文且缺少只读提取工具（Gemini `P0-3` ∩ ChatGPT 首轮 `02`）
- **定位代码**：[DocumentPromptCompiler.ts](../apps/desktop/src/DocumentPromptCompiler.ts)（第 523–569 行仅处理 `isLikelyScanned` 分支，漏注文字层 PDF `extractedText`）、[ChatAttachments.ts](../apps/desktop/src/ChatAttachments.ts)（第 68–115 行）、[OfficePreview.ts](../apps/desktop/src/OfficePreview.ts)（第 535–586 行 `extractOfficePlainText`）、[WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts)。
- **修复方案**：补齐文字层 PDF 正文注入并复用 `extractOfficePlainText` 编译 Office 附件摘要，同时在 `WorkspaceTools` 与 [Server.ts](../packages/workspace-mcp/src/Server.ts) 新增只读工具 `veloom_read_document`。

### P0-4 · `veloom-workspace` MCP 与 `OfficeInPlaceEditor` 参数协议严重失配，原地修改 Excel/Word 高概率报错（Gemini `P0-4` ∩ ChatGPT 首轮 `08`）
- **定位代码**：[Server.ts](../packages/workspace-mcp/src/Server.ts)（第 340–395 行）vs [OfficeInPlaceEditor.ts](../packages/shared/src/OfficeInPlaceEditor.ts)（第 15–45、111–189、433–456 行）。
- **修复方案**：补齐 `insert_rows` 实现，兼容 `from/to`、`name`、`heading` 参数别名，支持 `sheet` 缺省回退首表，并在 MCP 子进程写盘后通知主进程 `markAppWritten`。

### P0-5 · 脉络「跟随主对话默认引擎」因 `defaultProviderId === null` 判等失误与忽略 CLI 引擎而无法启动采集（Gemini `P0-5` ∩ ChatGPT 首轮 `06`）
- **定位代码**：[CoreProvider.ts](../apps/desktop/src/CoreProvider.ts)（第 123–130 行）、[CoreSettingsModels.tsx](../packages/ui/src/components/CoreSettingsModels.tsx)（第 140 行）。
- **修复方案**：将 `prefs.defaultProviderId === undefined` 修正为 `!prefs.defaultProviderId` 并纳入已认证就绪的 CLI 引擎回退；在设置页实时回显实际命中的目标模型，且严守“单会话临时切模型不静默改写后台全局默认引擎”的隐私边界。

### P0-6 · 快捷收集浮窗（`Alt+Space` / `⌘⇧L`）附带本地文件提交 100% 触发 Zod IPC 校验拒绝（Gemini `P0-6` ∩ ChatGPT 首轮 `03`）
- **定位代码**：[QuickInboxTypes.ts](../packages/shared/src/QuickInboxTypes.ts)、[QuickCaptureFloatingApp.tsx](../packages/ui/src/components/QuickCaptureFloatingApp.tsx)、[QuickInbox.ts](../apps/desktop/src/QuickInbox.ts) vs [IpcSchemas.ts](../apps/desktop/src/IpcSchemas.ts)（第 288–309 行错写 `sourcePath` 与 `name`）。
- **修复方案**：将 `quickInboxSubmitSchema` 严格对齐 `QuickInboxSubmitInput` 并补齐经 [SecureIpc.ts](../apps/desktop/src/SecureIpc.ts) 的集成回归测试。

### P0-7 · 【ChatGPT 首轮新增】画布/内联改写自动注入的空间文档与脑图摘录混入 `user` 消息，撤销空间授权后仍经 `chat` 流入脉络并被错标为「本人输入」
- **定位代码**：[UseChatInlineRewrite.ts](../packages/ui/src/app/UseChatInlineRewrite.ts)（第 81–116 行）、[DatabaseMessages.ts](../apps/desktop/src/DatabaseMessages.ts)（第 75–92 行）、[CoreChatSource.ts](../apps/desktop/src/CoreChatSource.ts)（第 55–64 行）、[CoreSettingsSources.tsx](../packages/ui/src/components/CoreSettingsSources.tsx)。
- **修复方案**：分离持久化用户真实手敲原文与系统自动注入的画布/选区上下文，`listMatterChatRows` 与 `CoreChatSource` 严格只读取用户手敲输入并对历史合成包裹块做剥离过滤。

### P0-8 · 【ChatGPT 二轮新增 `P0·01` · 源码已核实】对旧轮次点「重新生成」或「编辑并重发」成功后，无预警直接物理删除后续全部对话与附件引用
- **定位代码**：
  - [UseChatSecondaryActions.ts](../packages/ui/src/app/UseChatSecondaryActions.ts)（第 103–131 行：`handleRegenerate` / `handleEditResend` 无确认直接调用 `retryFromMessage`）
  - [MainTurnExecution.ts](../apps/desktop/src/MainTurnExecution.ts)（第 189–201 行：`saveAssistant` 调用 `rt.db.replaceTurnFrom`）
  - [DatabaseMessages.ts](../apps/desktop/src/DatabaseMessages.ts)（第 200–222 行：`replaceTurnFrom` 在事务中直接 `DELETE` 目标轮次起的全部后续消息及 FTS 索引）
- **真实危害**：用户在多轮长对话中回看前文点了一次重新生成或微调第一问，后面已聊出的十几轮推理、附图与工具结果在无覆盖提示、无分支备份的情况下永久丢失（重启亦不可找回）。
- **修复方案**：当目标消息并非当前会话最后一轮问答（即后续存在将被覆盖的历史轮次）时，在重发前明确提示将影响的后续轮次数，支持一键「另建分支重发（保留原对话）」或在执行原地替换前自动归档原后缀为可持久恢复的备份分支会话（并提供 Toast 一键撤销恢复）。

### P0-9 · 【ChatGPT 二轮新增 `P0·02` · 源码已核实】恢复备份按消息主键合并导致改写前后的新旧历史并存，界面只显示新版但下一轮请求静默把已淘汰旧版一并送入模型
- **定位代码**：
  - [BackupDatabase.ts](../apps/desktop/src/BackupDatabase.ts)（第 156–185、218–224 行：`applyTables` 对 `messages` 执行 `INSERT ... ON CONFLICT (id) DO UPDATE`，因 `replaceTurnFrom` 改写后生成了新消息 UUID，恢复旧备份会把旧 UUID 问答重新插回同一 `session_id` 下与新问答共存）
  - [BackupIpc.ts](../apps/desktop/src/BackupIpc.ts)（第 19–39 行：恢复完成后未通知渲染进程重读当前活跃会话消息列表）
  - [MainTurnExecution.ts](../apps/desktop/src/MainTurnExecution.ts)（第 166 行：下一轮发言时 `rt.db.listMessages(sessionId)` 把新旧两套冲突历史一并拼进 Prompt 发给大模型）
- **修复方案**：
  1. 在 `BackupDatabase.ts` 恢复 `sessions` / `messages` 时检测同 `session_id` 是否已存在与备份消息序列分叉的本地消息（如同一时间线出现不同主键后缀）：若发生历史分叉，将备份中的旧版本另存为带「（备份恢复分支）」标识的独立 `SessionRecord`，绝不将冲突版本混塞进同一会话上下文；
  2. 恢复完成后广播全局 `app_state_restored` 事件，强制前端立即重新拉取项目、会话列表与当前消息流。

### P0-10 · 【ChatGPT 二轮新增 `P0·03` · 源码已核实】恢复旧备份静默把本机已暂停的定时任务改回启用态，并在恢复瞬间立即自动补跑过期时段
- **定位代码**：
  - [BackupDatabase.ts](../apps/desktop/src/BackupDatabase.ts)（第 179–185、218–224 行：`ON CONFLICT (id) DO UPDATE` 用备份中的旧 `enabled = 1` 与旧 `last_scheduled_at` 覆盖本机较新的暂停状态）
  - [BackupIpc.ts](../apps/desktop/src/BackupIpc.ts)（第 31–38 行：`syncRuntimeAfterBackupRestore` 直接调用 `rt.scheduler?.start()`）
  - [Scheduler.ts](../apps/desktop/src/Scheduler.ts)（第 85–94、112–123 行：`start()` 立即执行 `this.tick()`，匹配到 `latestCronSlot` 大于旧 `lastScheduledAt` 当场触发 `runTask` 请求大模型；迁入全新数据目录时因无本地 `scheduled_runs` 记录同样立即补跑）
- **修复方案**：
  1. 同库恢复时若本机该定时任务已存在且当前为暂停态（`enabled = 0`）或更新时间晚于备份，保留本机暂停决定；
  2. 新库导入或由备份重新导入的启用态定时任务，将 `schedule_since` 推进至恢复完成时刻 `nowIso`（或默认置为「待确认启用」并在界面展示下次计划时间、涉及模型与文件），杜绝恢复备份瞬间在后台无确认突击补跑历史错过时段。

### P0-11 · 【ChatGPT 二轮新增 `P0·04` · 源码已核实】预约邮件签发或提交待核后提案从待办消失，但资料库文档详情与全局均无「待执行 / 撤回」入口
- **定位代码**：
  - [Tasks.ts](../packages/context-loom/src/core/Tasks.ts)（第 126–137 行）与 [Brief.ts](../packages/context-loom/src/core/Brief.ts)（第 121–139 行：`occupiedProposals` 将 `authorized`、`attempting`、`accepted`、`unknown`、`verified` 提案从普通待办隐藏）
  - [TodoManuscripts.tsx](../packages/ui/src/components/TodoManuscripts.tsx)（第 349 行）与 [LoomWorkbenchV2DocDetail.tsx](../packages/ui/src/components/LoomWorkbenchV2DocDetail.tsx)（第 767–779 行：资料库文档详情未挂载 `<CoreDeliveryReview>` 的执行回执与撤回面板）
- **真实危害**：用户给邮件设了未来时段预约发送（`authorized`）后，待办项立即消失，去事项、资料库文档详情、星图和全局搜索全都找不到这封待发邮件的「撤回」按钮，普通用户在界面上完全失去叫停能力（只能靠内部接口 `deliveryRevoke`）。
- **修复方案**：
  1. 在「待办与文稿」页补齐独立的「受控签发与执行记录（待执行 / 已提交 / 待核实）」视图分组（重启后仍可按状态、收件人、标题检索，并在预约到期前一键点击 `撤回` 退回待审状态）；
  2. 在 `LoomWorkbenchV2DocDetail.tsx` 中只要当前文档存在关联 `deliveryList` 回执（无论是否为资料库文档），均渲染执行记录与撤回/核验入口。

### P0-12 · 【ChatGPT 二轮新增 `P0·05` · 源码已核实】甲会话录音中途切换到乙会话，静音收尾时整段语音被追加进乙草稿且甲残留半句
- **定位代码**：[UseSpeechRecorder.ts](../packages/ui/src/components/UseSpeechRecorder.ts)（第 157–161、283–328、533–544、608–660 行）。
- **根因核实**：`useSpeechRecorder` 通过 `valueRef` 与 `onChangeRef` 动态指向**当前活跃会话**的输入框。在甲会话启动录音后切换到乙会话，`valueRef.current` 变成乙会话草稿（不等于甲的 `anchor.lastApplied`），触发第 287 行 `anchor.userDetached = true`；待静音自动停止（`isFinal = true`）时，第 291 行执行 `spliceTranscript(valueRef.current, transcript, "")` 把甲说的整段话拼到乙的草稿末尾，同时甲草稿里永远残留切走前的半截转写；跨会话按 `Esc` 同样无法清理甲的残留半句。
- **修复方案**：在录音 `start()` 时显式锁定归属作用域 `ownerScope = { projectId, sessionId }` 及该会话专属的草稿写回回调（`writeDraftForOwner`）；录音期间若检测到用户切换项目或会话，立即自动收尾（或绑定原 `ownerScope` 写回甲草稿，绝不触碰乙会话的 `value`），按 `Esc` 时也精准还原原归属会话的 `anchor.prefix + anchor.suffix`。

## 三、P1 高摩擦体验、状态失真与可靠性断点详情（26 项）

### P1-1 · 引导第 1 步点击「前往配置引擎」直接关闭向导且不再续接（Gemini `P1-1` ∩ ChatGPT 首轮 `13`）
- **定位代码**：[OnboardingWizard.tsx](../packages/ui/src/components/OnboardingWizard.tsx) 第 199–203 行。记录挂起步骤并在配妥引擎关闭设置后自动续接第 2 步。

### P1-2 · 首次新增直连 API 或完成 CLI 登录后，未联动设为默认引擎且当前草稿仍停留在未安装引擎（Gemini `P1-2` ∩ ChatGPT 首轮 `06`）
- **定位代码**：[UseChatActions.ts](../packages/ui/src/app/UseChatActions.ts) 第 242–254 行、[MainIpcCore.ts](../apps/desktop/src/MainIpcCore.ts) 第 105–122 行。

### P1-3 · `importSkillFolder` 导入本地技能后，活跃 ACP 会话与脉络插件源未即时刷新（Gemini `P1-3` ∩ ChatGPT 首轮 `§06`）
- **定位代码**：[MainIpcPlugins.ts](../apps/desktop/src/MainIpcPlugins.ts) 第 188–202 行。

### P1-4 · 全局单例 `rt.activeFileWatcher` 导致多标签与空间编辑器文件热更新互相踩踏（Gemini `P1-4` ∩ ChatGPT 首轮 `§06`）
- **定位代码**：[MainRuntimeWorkspace.ts](../apps/desktop/src/MainRuntimeWorkspace.ts) 第 72–103 行。改为按路径引用计数监听池。

### P1-5 · 空间外本地长文件（超 `5,000` 字）作为对话附件时被静默截断，且工具越界拒绝读取后半部分（Gemini `P1-5` ∩ ChatGPT 首轮 `07`）
- **定位代码**：[ChatAttachments.ts](../apps/desktop/src/ChatAttachments.ts) 第 61–62、235 行 vs [WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts) 第 413–424 行。放行 `authorizedChatLocalPaths` 只读访问并补充前端截断提示徽标。

### P1-6 · AI 生成 Office 文档（`.docx`/`.xlsx`/`.pptx`）后聊天流无产物卡片，右侧工作台也不自动打开预览（Gemini `P1-6` ∩ ChatGPT 首轮 `14`）
- **定位代码**：[WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts) 第 555 行、[Server.ts](../packages/workspace-mcp/src/Server.ts) 第 294–338 行、[MessageTimelineItems.tsx](../packages/ui/src/components/MessageTimelineItems.tsx) 第 127–161 行。

### P1-7 · PPT 预览「定点优化该页」缺少 `veloom_edit_pptx` 原地编辑工具，且代码编辑器选区改写未接入内联浮层（Gemini `P1-7` ∩ ChatGPT 首轮 `§06`）
- **定位代码**：[OfficeDocPreview.tsx](../packages/ui/src/components/OfficeDocPreview.tsx) 第 523–535 行、[CodeFileEditor.tsx](../packages/ui/src/components/CodeFileEditor.tsx) 第 553 行。

### P1-8 · 脉络工作区默认跳过 Office 与 30 天前文档且无 0 条采集诊断，插件参数变更与脉络核验脱节（Gemini `P1-8`）
- **定位代码**：[CoreSources.ts](../apps/desktop/src/CoreSources.ts) 第 28–31、248、295 行。

### P1-9 · 定时任务排名前两位的官方模板能力悬空、最小化后台外部 MCP 自动拒单、且忽略后台专用引擎配置（Gemini `P1-9` ∩ ChatGPT 首轮 `17`）
- **定位代码**：[ScheduleTaskEditor.tsx](../packages/ui/src/components/ScheduleTaskEditor.tsx)、[SchedulesView.tsx](../packages/ui/src/components/SchedulesView.tsx)、[MainScheduledRuns.ts](../apps/desktop/src/MainScheduledRuns.ts)、[ScheduledContext.ts](../apps/desktop/src/ScheduledContext.ts)。

### P1-10 · Markdown 导出 PDF / Word / HTML / 打印四条链路存在图片丢失与打印竞态（Gemini `P1-10` ∩ ChatGPT 首轮 `§06`）
- **定位代码**：[Export.ts](../packages/ui/src/components/markdown/Export.ts)、[ExportDocx.ts](../packages/ui/src/components/markdown/ExportDocx.ts)、[MainIpcWorkspace.ts](../apps/desktop/src/MainIpcWorkspace.ts)。

### P1-11 · 日历连接器缺少「编辑」「测试连接」与 `.ics` 文件选择器，且邮箱说明文案与后端能力矛盾（Gemini `P1-11` ∩ ChatGPT 首轮 `§06`）
- **定位代码**：[OfficeConnectorsPanel.tsx](../packages/ui/src/components/OfficeConnectorsPanel.tsx) 第 254–256、419–560 行、[CoreDelivery.ts](../apps/desktop/src/CoreDelivery.ts) 第 471–482 行。

### P1-12 · 受控交付审阅面板二元硬编码为「邮件回复 / 文件修改」，且插件声明式设置易因未点单行保存而丢失（Gemini `P1-12`）
- **定位代码**：[CoreDeliveryReview.tsx](../packages/ui/src/components/CoreDeliveryReview.tsx)（第 145–183 行）、[PluginsWorkbenchDetailConfig.tsx](../packages/ui/src/components/PluginsWorkbenchDetailConfig.tsx)（第 480–496 行）。

### P1-13 · 纯 CLI 引擎用户的会话上下文压缩（`/compact` 与自动压缩）静默退化为前 220 字机械截断（Gemini `P1-13` ∩ ChatGPT 首轮 `§06`）
- **定位代码**：[SettingsSystemIpc.ts](../apps/desktop/src/SettingsSystemIpc.ts) 第 403–460 行。

### P1-14 · `IpcSchemas.ts` 多处运行时校验字段与真实业务类型漂移（Gemini `P1-14`）
- **定位代码**：[IpcSchemas.ts](../apps/desktop/src/IpcSchemas.ts) 第 171–193、242–249、270–277 行。

### P1-15 · 【ChatGPT 首轮新增 `05`】未登录的本机 CLI 引擎被标记为 `ready: true`，误导首次引导、对话选择器与定时任务
- **定位代码**：[Registry.ts](../packages/acp-gateway/src/Registry.ts)（第 456、469–473 行）、[OnboardingWizard.tsx](../packages/ui/src/components/OnboardingWizard.tsx)（第 55 行）、[MainIpcCliAgents.ts](../apps/desktop/src/MainIpcCliAgents.ts)。

### P1-16 · 【ChatGPT 首轮新增 `09`】LibreOffice 无头转 PDF 发生中文乱码/丢失时，Word/PPT 预览默认停在残缺「版式」视图而不自动回退「结构」视图
- **定位代码**：[OfficePreview.ts](../apps/desktop/src/OfficePreview.ts)（第 77–125、456–486 行）、[OfficeDocPreview.tsx](../packages/ui/src/components/OfficeDocPreview.tsx)（第 74–77 行）。

### P1-17 · 【ChatGPT 首轮新增 `10`】脉络记忆正文（`LibraryWriter`）将同文件旧版作废数字与跨文件口径差异平铺拼接
- **定位代码**：[LibraryWriter.ts](../packages/context-loom/src/core/LibraryWriter.ts) 第 121–137、250–355 行。

### P1-18 · 【ChatGPT 首轮新增 `11`】脉络 S2/S3 `grounded()` 字面量时间校验未兼容中文日期空格，合法紧凑日期被误判幻觉打回
- **定位代码**：[ReasoningAnalysis.ts](../packages/context-loom/src/core/ReasoningAnalysis.ts) 第 179–188 行。

### P1-19 · 【ChatGPT 首轮新增 `12`】脉络同一句本人承诺在多份关联文档间按 `matter.id` 扇出多条重复 AI 待办
- **定位代码**：[HandCommitments.ts](../packages/context-loom/src/core/HandCommitments.ts)（第 103–163 行）、[DutyIdentity.ts](../packages/context-loom/src/core/DutyIdentity.ts)（第 95–126 行）、[Tasks.ts](../packages/context-loom/src/core/Tasks.ts)（第 127–143 行）。

### P1-20 · 【ChatGPT 首轮新增 `15`】空间视图在 AI 新建文件或 Markdown 导出后不自动刷新目录与分类计数，且 `.csv`/`.tsv` 无源码编辑模式
- **定位代码**：[SpaceView.tsx](../packages/ui/src/components/SpaceView.tsx)（第 222–265、485–491 行）、[SpaceViewEditorStage.tsx](../packages/ui/src/components/SpaceViewEditorStage.tsx)（第 108–115、381–398 行）。

### P1-21 · 【ChatGPT 二轮新增 `P1·06` · 源码已核实】恢复不含密钥的备份后 API 模型已标为 `credentialsUnavailable`，后台定时任务仍继续向该端点发请求
- **定位代码**：
  - [BackupConfig.ts](../apps/desktop/src/BackupConfig.ts)（第 208–222 行：缺密钥或必需请求头时写入 `credentialsUnavailable: true`）
  - [MainScheduledRuns.ts](../apps/desktop/src/MainScheduledRuns.ts)（第 94–100 行：仅检查 `item.id === profileId && item.enabled`，未拦截 `profile.credentialsUnavailable === true`！）
- **修复方案**：在 `MainScheduledRuns.ts`（以及主对话发送前校验）检测到 `profile.credentialsUnavailable` 时统一拦截并给出“备份恢复后尚未补齐该模型的 API 密钥或必需请求头，请前往设置补齐后再运行”的清晰提示（明确配置为本地免密的服务 `requiresKey: false` 不受影响）。

### P1-22 · 【ChatGPT 二轮新增 `P1·07` · 源码已核实】用户手动点「停止」或恢复备份强制中止当前生成时，发送队列中的下一条追问仍被自动发出
- **定位代码**：
  - [MainTurnExecution.ts](../apps/desktop/src/MainTurnExecution.ts)（第 116 行：`finally` 块无条件广播 `{ type: "turn_released", sessionId }`，未携带结束原因）
  - [UseChatSessionMemory.ts](../packages/ui/src/app/UseChatSessionMemory.ts)（第 217 行：`if (event.type === "turn_released") void dispatch(event.sessionId)` 无差别出队自动发送）
  - [BackupIpc.ts](../apps/desktop/src/BackupIpc.ts)（第 93–96 行：恢复备份 `controller.abort` 同样触发 `turn_released` 进而抢发排队请求）
- **修复方案**：为 `turn_released` 事件增加 `outcome: "completed" | "cancelled" | "error"` 字段；仅在 `outcome === "completed"`（自然正常结束）时自动连续派发队列下一条，遇到用户手动停止、请求报错或备份恢复中止时自动将队列置为暂停保留态（提示用户确认后再继续发送或放回输入框编辑）。

### P1-23 · 【ChatGPT 二轮新增 `P1·08` · 源码已核实】会话「脉络」开关隐式决定整段对话与原图是否打入备份包，且备份页敏感内容警告被 CSS `display: none` 彻底隐藏
- **定位代码**：
  - [BackupDatabase.ts](../apps/desktop/src/BackupDatabase.ts)（第 109–111 行：未传 `includeAllConversations` 时硬编码 `SELECT * FROM sessions WHERE loom_reference_enabled = 1`，连同原图 `attachments_json` 一并入包，界面毫无说明）
  - [SettingsDataStorageSection.tsx](../packages/ui/src/components/SettingsDataStorageSection.tsx)（第 231–237 行原本写有敏感信息提醒 `<section className="vl-settings-section"><header><p>备份会移除配置中的 API 密钥...收集箱原件、脉络正文与手改内容仍可能含敏感信息...</p></header>`）
  - [ThemeModalsRefined.css](../packages/ui/src/styles/theme/ThemeModalsRefined.css)（第 205–208 行：`.vl-settings-panel .vl-settings-section > header p { display: none; }` 把所有设置分组头部的安全说明段落全部隐藏成了高度 0！）
- **修复方案**：
  1. 修复设置页安全与范围说明可见性（避免重要安全/脱敏边界说明被通用 `header p { display: none }` 吞没）；
  2. 在备份配置/导出区提供显式透明的备份范围开关与统计（如“包含对话历史与图片附件：仅已开启脉络引用的会话 / 全部会话 / 不包含会话”），让用户清楚知晓会话引用、脉络采集与备份入包三者边界。

### P1-24 · 【ChatGPT 二轮新增 `P1·09` · 源码已核实】失败的提问仍作为普通用户消息进入后续模型上下文，且手动中止的半截回复无「已中止」状态标记
- **定位代码**：[MainTurnExecution.ts](../apps/desktop/src/MainTurnExecution.ts)（第 166–185、306–329、456–499、608–626 行）。
- **根因核实**：`rt.db.addMessage(user)` 在调用模型前提前落库；当上游返回 HTTP 400 或流异常中断触发 `turn_error` 时，该条无回复的用户提问原样留在 `messages` 表中，下一轮发言时 `buildApiChatHistory` 把此前失败的指令一并当作普通上下文发给模型；而手动点停止（`stopReason === "cancelled"`）且已有前半句输出时，`summary.content` 原样存为普通助手消息，界面与导出的 Markdown 均看不出该回答在中途被截断。
- **修复方案**：为消息记录或元数据补齐 `turnStatus?: "completed" | "cancelled" | "failed"`（或对中止消息持久化非正文状态徽标并在导出 Markdown 时注明 `[生成已中止]`；对未产生任何有效回复的报错轮次标记 `failed`，在界面显示「发送失败 · 点击重试」且默认不将失败指令混入后续新提问的模型上下文）。

### P1-25 · 【ChatGPT 二轮新增 `P1·10` · 源码已核实】来信明确要求回复确认时，补入工作区签收记录后分成同名双文档且把「已签收」误判为「无需回复」导致 0 待办
- **定位代码**：`packages/context-loom/src/core/` 跨源事项归并与职责完成度判定链路（`LibraryRouting.ts` / `DutyIdentity.ts` / `HandCommitments.ts`）。
- **修复方案**：将「内部材料签收/核对事实」与「对外邮件回复动作」分开核验——只要外部来信对本人提出了明确回复要求且 `sent` 已发送邮件来源中无对应回复证据，即使工作区存在内部签收明细，也应合并至同一项目事项下并保留「待确认是否已回复」或可审阅回复草稿，不因内部已签收而静默消掉对外回复待办。

### P1-26 · 【ChatGPT 二轮新增 `P1·11` · 源码已核实】日历来源显示 `已归纳 3/3 段`，但因 `LibraryMeaning` 校验未通过实际写入 0 份日历文档，计数误导且缺重试成文提示
- **定位代码**：
  - [LoomCoverageCard.tsx](../packages/ui/src/components/LoomCoverageCard.tsx)（第 48 行：`已归纳 ${c.processed}/${c.blocks} 段` 统计的是 S1 分块提取数，而非最终落库成文数）
  - [LibraryMeaning.ts](../packages/context-loom/src/core/LibraryMeaning.ts)（第 318–346 行：`verified()` 因短日程摘要触发 `"请归纳意义，不能直接照搬原句"` 或 `"段落漏掉关键数值"` 抛错导致 `partial` 零成文）
  - [CoreCalendar.ts](../apps/desktop/src/CoreCalendar.ts)（第 146–170 行）
- **修复方案**：
  1. 在 `LoomCoverageCard` 中准确区分「已读取原件 / 已提取片段 / 已生成记忆文档」计数，当提取完成但成文校验未通过时明确提示“N 条日程尚未生成文档”并提供一键重试；
  2. 针对结构极简的日历条目（仅含标题、起止时间、地点与参会人），优化 `LibraryMeaning` 的 `localMeaning` 与 `copied()` 防照抄阈值，避免结构化短日程因包含完整会议名与时间数字而被死锁判定为“照搬原句”。

## 四、P2 边界场景、可恢复中断与体验打磨项（13 项）

### P2-1 · 全新裸机 macOS 未装 Node/Python 时，安装 Stdio MCP 或 CLI 连接器缺少前置环境引导（Gemini `P2-1`）
- **定位代码**：[MainIpcPlugins.ts](../apps/desktop/src/MainIpcPlugins.ts) 第 485–492 行、[ManagedConnectorCli.ts](../apps/desktop/src/ManagedConnectorCli.ts) 第 27–46 行。

### P2-2 · 向不支持视觉的纯文本 API 模型发送图片附件时无前置能力拦截（Gemini `P2-2`）
- **定位代码**：[ApiClientProviders.ts](../packages/acp-gateway/src/ApiClientProviders.ts) 第 45–55 行。

### P2-3 · 缺少结构化 `veloom_generate_mindmap` 工具（Gemini `P2-3`）
- **定位代码**：[WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts)、[Server.ts](../packages/workspace-mcp/src/Server.ts)。

### P2-4 · 思维导图节点包含远程 `https://` 图片时，导出 PNG / PDF 因 Blob SVG Canvas 安全策略中断（Gemini `P2-4`）
- **定位代码**：[mindmap/Export.ts](../packages/ui/src/components/mindmap/Export.ts) 第 227–244、307–325 行。

### P2-5 · 云端语音模式点击麦克风前未先校验 API 配置，且脉络专有名词注入开关 `glossary()` 为空操作（Gemini `P2-5` ∩ ChatGPT 首轮 `§06`）
- **定位代码**：[UseSpeechRecorder.ts](../packages/ui/src/components/UseSpeechRecorder.ts) 第 403–431 行、[DesktopLoom.ts](../apps/desktop/src/DesktopLoom.ts) 第 288–290 行（实测也导致本机 SenseVoice 把脉络专有词“蓝杉”误识为“蓝山”而无法享受词表纠偏）。

### P2-6 · 右侧工作台内置浏览器下载文件无可见保存反馈（Gemini `P2-6`）
- **定位代码**：[MainWindow.ts](../apps/desktop/src/MainWindow.ts) 第 381–425 行、[RightBrowserTab.tsx](../packages/ui/src/components/RightBrowserTab.tsx) 第 327–363 行。

### P2-7 · 【ChatGPT 首轮新增 `16`】纯提醒型 AI 待办（`origin === "ai"`、`actionKind === "todo"`）缺少用户侧「我已处理 / 完成提醒」闭环
- **定位代码**：[TodoManuscripts.tsx](../packages/ui/src/components/TodoManuscripts.tsx) 第 214–273 行、[Tasks.ts](../packages/context-loom/src/core/Tasks.ts) 第 156–160 行。

### P2-8 · 【ChatGPT 首轮新增 `18` ∩ 二轮 `11`】脉络 `Pipeline` 将面向大模型的内部重试指令原文直接暴露到用户状态面板
- **定位代码**：[Pipeline.ts](../packages/context-loom/src/core/Pipeline.ts)（第 101–106、297、377、456 行）、[LibraryWriter.ts](../packages/context-loom/src/core/LibraryWriter.ts)（第 392 行）。

### P2-9 · 【ChatGPT 二轮新增 `P2·12` · 源码已核实】备份恢复完成后前端侧栏项目、会话脉络开关、引擎与任务未同步热刷新，且备份页历史查看说明与实测不符
- **定位代码**：[BackupIpc.ts](../apps/desktop/src/BackupIpc.ts)（第 19–40 行）、[SettingsDataStorageSection.tsx](../packages/ui/src/components/SettingsDataStorageSection.tsx)（第 315–317、347–362 行）。恢复成功后触发前端全量状态重拉（`projects`、`sessions`、`messages`、`preferences`、`providers`、`schedules`），并将文案校准为“恢复后可直接查阅历史脉络参考摘要；如需继续自动采集或签发执行，请重新核实外部来源授权与模型密钥”。

### P2-10 · 【ChatGPT 二轮新增 `P2·13` · 源码已核实】备份仅导出 `scheduled_tasks` 摘要而未同步校正 `scheduled_runs`，恢复后任务列表「从未运行 / 已完成」与记录页互相矛盾
- **定位代码**：[BackupDatabase.ts](../apps/desktop/src/BackupDatabase.ts)（第 95–108、179–185 行）、[DatabaseScheduledTasks.ts](../apps/desktop/src/DatabaseScheduledTasks.ts)（第 230–249 行）、[SchedulesView.tsx](../packages/ui/src/components/SchedulesView.tsx)（第 563 行）。
- **修复方案**：恢复合并 `scheduled_tasks` 后，若本机 `scheduled_runs` 存在较新的执行明细则用真实最新明细回填校正 `last_run_*` 摘要字段；若迁入空库无本地运行明细而携带有旧摘要，则在界面明确标注「来自备份摘要（未包含历史运行日志明细）」。

### P2-11 · 【ChatGPT 二轮新增 `P2·14` · 源码已核实】右侧工作台网页与终端左下角「发往对话」按钮 `translateX(-14px)` 中心压在分栏拖拽分隔条上，常规点击中心失效
- **定位代码**：[ThemeRightWorkbench.css](../packages/ui/src/styles/theme/ThemeRightWorkbench.css)（第 289–328 行：`.rp-send-ai-btn` 宽 30px，`left: 0` 叠 `transform: translateX(-14px)`，静止时仅右侧约 11px 露在栏内，按钮几何中心被分栏拖拽条吃掉）、[RightBrowserTab.tsx](../packages/ui/src/components/RightBrowserTab.tsx)（正文提取可一并补齐块级标题/段落/链接换行分隔）。
- **修复方案**：将 `.rp-send-ai` 常驻热区完整移入右栏内侧（如 `left: 10px; transform: none`），彻底消除与分栏拖拽条的命中冲突。

### P2-12 · 【ChatGPT 二轮新增 `P2·15` · 源码已核实】切换本地项目再切回时，右侧终端标签虽保留但原 PTY 会话已被 `kill` 清空全部历史输出
- **定位代码**：[RightTerminalTab.tsx](../packages/ui/src/components/RightTerminalTab.tsx)（第 86–205 行：`useEffect` 依赖 `[projectRoot, restartToken, syncSize]`，导致切换 `projectRoot` 时 cleanup 直接调用 `window.veloom.terminal.kill(sid)` 与 `term.dispose()`）。
- **修复方案**：按 `projectRoot`（或终端 Tab 实例 ID）在内存中维护多项目独立终端实例池（切换项目时隐藏并挂起原项目终端 DOM/PTY 而不销毁，仅在用户主动关闭终端标签或点击「重启终端」时才调用 `terminal.kill` 释放进程）。

### P2-13 · 【ChatGPT 二轮新增 `P2·16` · 源码已核实】后台定时任务引用的本地文件被移走时，失败记录直接暴露底层 `ENOENT` / `lstat` 绝对路径
- **定位代码**：[ScheduledContext.ts](../apps/desktop/src/ScheduledContext.ts)（第 7–13、39–50 行）。捕获缺失引用路径异常并转化为可读中文诊断“找不到任务引用的文件「xxx.md」（可能已被移动或删除），请编辑任务重新选择或移除该引用”，将原始系统错误收折进技术详情。

## 五、独立暂缓项（不纳入当前代码修复批次）

### D-1 · 正式 `.app` 封包、Bundle ID 替换与 Apple Developer 签名公证闭环
- **关联脚本**：[PackageRelease.ts](../scripts/PackageRelease.ts)
- **说明**：开发态直接通过 Electron 运行时菜单栏与 `CFBundleIdentifier` 显示为 `Electron` / `com.github.Electron`。按当前阶段计划（暂不封包公证发布），本项留作正式打包分发前验收清单，不进入本次功能修复分支。

## 六、终极统一去重后的 6 批次原子修复路线图（覆盖全部 51 项）

全部 51 项有效断点已按架构模块边界划分为 **6 个零交叉、可独立验证的原子提交批次**，每批提交前均强制跑通对应单元/集成回归测试、`check:rules` 与构建校验：

1. **Batch 1 · 冷启动引导、CLI 登录态识别、无空间即聊与 IPC 契约对齐（8 项：`P0-1`、`P0-2`、`P0-5`、`P0-6`、`P1-1`、`P1-2`、`P1-14`、`P1-15`）**
   - 修正 `IpcSchemas.ts` 中 `quickInboxSubmitSchema` 及 3 处漂移 Schema；
   - 修复 `OnboardingWizard` 选目录回跳重置、显式脉络授权开关与配完引擎续接向导；
   - 在 `Registry.ts` 区分 CLI `installed` 与 `needs_login`（未登录不再误标 `ready`），打通主对话无空间自动 `ensureDefault()`，修复 `CoreProvider.ts` `null` 默认引擎回退并实时回显跟随模型（会话临时切模型不静默篡改后台默认引擎）。
2. **Batch 2 · 对话历史防丢保护、流式队列/失败隔离、备份恢复一致性与语音会话归属锁定（8 项：`P0-8`、`P0-9`、`P0-12`、`P1-13`、`P1-22`、`P1-23`、`P1-24`、`P2-9`）**
   - 为旧轮次「重新生成 / 编辑重发」增加覆盖轮次提醒、一键另建分支重发与原后缀可撤销保护（绝不静默硬删后续对话）；
   - 为 `turn_released` 增加 `outcome` 区分（手动停止、报错或恢复中止时暂停排队追问），持久化失败提问与中止半句状态（失败提问默认不混入后续上下文，导出标注 `[生成已中止]`），补齐纯 CLI 引擎会话摘要压缩回退；
   - 修复备份恢复同会话分叉消息混并（冲突历史自动拆分为备份恢复分支会话）、恢复完成全量热刷新前端状态、修复 `ThemeModalsRefined.css` 隐藏备份敏感说明并显式透明化会话/原图备份范围；
   - 在 `UseSpeechRecorder.ts` 启动录音时强绑定 `(projectId, sessionId)` 归属草稿，彻底消除切会话串写与半句残留。
3. **Batch 3 · 对话附件正文编译、外部长文件授权读取与多格式导出保真（5 项：`P0-3`、`P1-5`、`P1-10`、`P2-2`、`P2-4`）**
   - 补齐 `DocumentPromptCompiler.ts` 文字层 PDF 与 Office（复用 `extractOfficePlainText`）附件正文注入，新增 `veloom_read_document` 工具并放行 `authorizedChatLocalPaths`（附带截断徽标与纯文本模型发图预警）；
   - 修复 Markdown 导出 PDF/Word/HTML/打印与脑图导出的空格路径、HTML `<img>`、`.webp/.svg`、远程 `https://` 图片主进程预取转码及打印解码等待。
4. **Batch 4 · Office/脑图原地编辑、中文版式智能回退、空间实时同步与右侧工作台体验（10 项：`P0-4`、`P1-4`、`P1-6`、`P1-7`、`P1-16`、`P1-20`、`P2-3`、`P2-6`、`P2-11`、`P2-12`）**
   - 对齐 `workspace-mcp` 与 `OfficeInPlaceEditor`（补齐 `insert_rows`、参数别名与写盘广播），新增 `veloom_edit_pptx` 与 `veloom_generate_mindmap`，补齐 Office 产物卡片与自动预览；
   - 增加稳定版 LibreOffice 优选与 PDF 中文覆盖率不足自动回退「结构」视图；
   - 升级多路径引用计数 `FileWatcher`、补齐 `SpaceView` 目录与分类计数自动刷新、开放 `.csv`/`.tsv` 源码编辑、统一 `CodeFileEditor` 内联改写、内移右栏「发往对话」按钮热区避开分隔条、按项目保持独立终端 PTY 会话及补齐浏览器下载反馈。
5. **Batch 5 · 脉络隐私边界隔离、认知内核精化与预约外发全局撤回闭环（10 项：`P0-7`、`P0-11`、`P1-8`、`P1-17`、`P1-18`、`P1-19`、`P1-25`、`P1-26`、`P2-7`、`P2-8`）**
   - 分离聊天消息用户手敲原文与画布自动注入摘录，确保 `CoreChatSource` 严格只读本人输入；
   - 在待办页与资料库文档详情补齐「待执行 / 已提交 / 待核实」独立执行记录入口与到期前一键撤回 `deliveryRevoke`；
   - 修复含空格中文日期 `grounded()` 校验、`LibraryWriter` 同文件旧版数字淘汰与跨文件分歧显式标注、同源承诺跨事项待办去重、邮件「内部签收 vs 对外回复」分离判定、日历短条目成文防照抄阈值与 `LoomCoverageCard`「已读取/已提取/已成文」三态计数、纯提醒 AI 待办「我已处理」闭环、友好运行诊断文案及 0 条跳过统计。
6. **Batch 6 · 定时任务安全恢复与后台履约、插件/连接器完善、多通道交付 UI 与语音词表（10 项：`P0-10`、`P1-3`、`P1-9`、`P1-11`、`P1-12`、`P1-21`、`P2-1`、`P2-5`、`P2-10`、`P2-13`）**
   - 修复备份恢复覆盖已暂停定时任务与立即突击补跑问题，拦截 `credentialsUnavailable` 模型后台定时请求，校正恢复后任务列表 `lastRun` 摘要与运行记录一致性，美化缺失引用文件可读报错，补齐 `backgroundProviderId` 透传、晨间/会前简报只读日历邮件摘要与只读外部 MCP 任务级后台信任；
   - 补齐 `importSkill` 活跃会话刷新、裸机运行环境引导、插件配置回车保存与未保存提醒、日历连接器「编辑 + 测试连接 + `.ics` 选择器」、`CoreDeliveryReview` 多通道（CLI/MCP/独立邮件）图标文案、云端语音前置 API 校验与 `DesktopLoom.glossary()` 专有名词词表注入（解决“蓝杉/蓝山”类专有词离线识别纠偏）。
