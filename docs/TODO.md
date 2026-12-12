# Veloom 开发待办与路线清单（TODO）

> **2026-12-13 · 脉络桌面开发版**　从「脉络 → 范围」选定来源、更新方式和提醒。默认手动更新。旧版数据隔离，原件保留。签发只支持核对过的原线程回信和原文档标题级别修改，必须经本人审阅确认。下文 M7、文件正文、周期与派发设计保留作历史参考。
>
> 从「脉络 → 全景」查看星图，从「文档」查阅和编辑记忆。见[当前使用和验证范围](LoomLibraryVerification.md)、[前期开发记录](LoomNextVerification.md)、[任务、决策与审计对应表](LoomCorePlan.md)及[A、B 初次验收](LoomCoreVerification.md)。正式放行仍待真实历史和各模型组独立验证。

> **更新日期**：2026-12-02
>
> **第二轮审计基线**：分支 `audit/project-review`，已合并第二轮全链路审计基线 `5ea5af7`（`typecheck`、`build`、`npm run test:audit` 8 套 49/49 项回归测试 + 3 套 Electron E2E 全绿）。
>
> **唯一北极星**：`多源感知（文档/文件/导图/对话/授权插件定期巡检） → 脉络神经内核证据化蒸馏（6 类规则化语义关系） → 子图编译生成高信噪比待办、决策提醒与预制草稿 → 人工核对授权 → 通过对应「插件」发布回原途径 → 回执与改稿 Diff 反向反哺脉络`。

---

## 0. 开发守则（每次接续必读）

1. **核心优先**：所有新增能力先问“是否服务于蒸馏 → 脉络神经内核 → 预制草稿 → 授权插件发布主闭环”，避免向重型编辑器/BI/泛商店膨胀；不做 Obsidian 文件格式兼容，专注 AI 原生强类型关系图谱。
2. **合规底线**：用量统计与 CLI 集成**严禁**反代、抓包、偷读凭证或非官方配额接口；外部发布动作**必须** 100% 经过用户核对与明示点击授权（并保留 `dispatchAttemptId` 持久化与 `unknown` 回执核对恢复机制）。
3. **代码与测试红线**：100% TypeScript (ESM)、零 DSH 运行时；严禁修改参考对标项目 `evercalc-next`；每次改动后必须保证：
   ```bash
   npm run typecheck && npm run build && npm run test:audit
   ```
4. **视觉一致性**：沿用已对齐的 `evercalc-next` 视觉系统（明暗双色、超椭圆圆角、`0.5px` 描边、`36px` 悬浮胶囊工具栏、`28px` 弹层）。

---

## 一、P0 — 贯通 Veloom 核心主闭环与脉络推理引擎（M7 ✅ 已落地）

详细架构、4 层 CoALA 运行时、5 类正交记忆文档 + `self` + `rules`、动态行星↔彗星投影、7 文档级联与 8 态反影响契约见：[docs/proposals/loom-reasoning-engine.md](proposals/loom-reasoning-engine.md)。

### M7-1：L2 确定性记忆与护栏内核 + 离线评测基座
- [x] 建立 `scripts/loom-eval/loom-eval.test.ts`（`npm run test:loom-eval`）离线基准测试集，量化 9 条硬护栏、3 次改写碰撞软保护、双轨 Diff 弃权与 8 态反影响闭环。
- [x] 落地单空间隔离 SQLite + 纯净 Markdown 内核（`packages/context-loom/src/kernel.ts`、`schema.ts`、`guardrails.ts`、`markdown-sections.ts`）：≤100 篇、≤20,000 字上限、5 类正交角色 + `self` + 外置 `rules`、7 类文档变更级联、8 态行动反影响与旧脉络无损迁移（`migrate-legacy.ts`）。

### M7-2：L1 入站感知 + L3 阶段化动作空间路由
- [x] 落地 `packages/context-loom/src/phase-tools.ts`（`chat_read / distill / reason / consolidate` 4 阶段硬过滤，直连 API 与 `workspace-mcp`/ACP 100% 共用）并移除交互聊天强制全量预注入。
- [x] 落地 `packages/context-loom/src/sense-collector.ts`：对话游标增量采集（含衍生文件分离记录）、本空间文档文本提取（MD/脑图/PDF/DOCX/XLSX/PPTX，自动跳过音视频）及每空间外部只读源配置。

### M7-3：L3 CoALA 认知运行时 + 双触发调度与对话后自动沉淀
- [x] 落地 `packages/context-loom/src/coala-runtime.ts` 与 `apps/desktop/src/loom-runner.ts`：单空间串行锁、`Stage 0 0-Token` 短路、两阶段快循环（单源蒸馏防串味 → 簇级推理与自检）、慢循环园丁整理（45 天降冷、合并重指、100 篇体检与规则泛化）、定时任务 `fast`/`slow` 循环及开启「脉络引用」对话后的自动防抖沉淀。

### M7-4：L1 厂商中立出站 `DispatchRegistry` + 完整 `loom2` IPC
- [x] 落地 `packages/context-loom/src/dispatch-registry.ts`、`apps/desktop/src/loom-ipc.ts`、`plugin.json` `dispatchActions` 声明式校验（无 Shell 拼接）与 `window.veloom.loom2` 全量桥接；核心/IPC/UI 零厂商硬编码。

### M7-5：L4 人类投影层 UI（前台「待办」+ 后台「脉络」星图工作台）
- [x] 左侧常驻「待办」入口（含未处理角标）与「人类思维链」审阅台（`TodoReviewHubView.tsx`）：拍板采纳、草稿暂存/授权执行/`unknown` 防重发核验、人工完成、忽略压制、推演纠偏跳原文档与删除。
- [x] 后台单空间「脉络」工作台（`LoomWorkbenchV2View.tsx` + `LoomStarMapCanvas.tsx`）：Canvas 力导向 2 层动态星图（全景 ↔ 单事项 4 层聚焦、行星↔彗星同源动态切换、悬停 1 跳聚光灯与右侧溯源抽屉）、`self`/亲定规则/外部只读源校准台、5 类角色纯净文档编辑器（3 次软保护说明 + 默认收起的「脉络理解透视」抽屉）。
- [x] 「定时任务」编辑器原生支持本空间「脉络快循环 / 园丁慢循环」一键模板。

---

## 二、P1 — 导航瘦身、轻量用量统计与统一插件市场（M8 ✅ 已落地）

详细已对齐方案见：[docs/proposals/plugin-marketplace-and-light-usage.md](proposals/plugin-marketplace-and-light-usage.md)。

### P1-1：导航重整 & 轻量版「用量与统计」
- [x] 从左侧主图标栏移除「用量与统计」，腾出位置给「插件」独立工作台（左栏图标数保持精简不膨胀）。
- [x] 将「用量与统计」瘦身并移入设置弹层（4 组：`通用与外观 / 模型与引擎 / 后台与权限 / 用量与统计`）：
  - [x] 保留完整后端 SQLite 账本与官方 CLI 探针；
  - [x] 按项目和时间范围读取执行账本，包含历史引擎。占比可按已上报 Token 或执行轮次查看，趋势、模型与逐次记录可以展开。官方 CLI 诊断由用户在展开后手动运行。

### P1-2：左侧栏「插件」工作台 & 统一官方市场（方案 B）
- [x] 左侧栏新增 **「插件」** 宽屏工作台（1:1 复刻 Codex 极简骨架：左栏顶部 `插件市场` + `技能`、下方 `已安装`；右栏顶部胶囊做动态市场切换）：
  - [x] 目录复用统一「Veloom 插件库」（支持 Official MCP Registry、Codex、Antigravity 和自定义源），邮箱直连与日历日程随包内置启用；钉钉（`dws`）、飞书（`@larksuite/cli`）、企业微信（`@wecom/cli`）、火山引擎 CLI（`ve`）及语雀/高德/百度/腾讯地图/e签宝/支付宝商户/Gitee/AntV/CloudBase/EdgeOne/华为云 DevKit/MasterGo/MiniMax 等 19 项经核验的国内官方插件直接融入既有分类前 6 排位，支持 `cli_connector` 一键安装与旧版钉钉自动迁移。
  - [x] 右上角 `⚙` 管理市场源，`添加 ▾` 收口导入本地文件夹、添加 `marketplace.json` 源、新增 MCP 服务与登记本机 CLI。
- [x] **跨引擎统一桥接 + 引擎作用域标注与过滤**：
  - [x] Veloom 注册的标准技能与 MCP 可跨引擎使用。仅由宿主 CLI 管理的插件标注适用引擎。
  - [x] 厂商专属连接器（如 Codex `.app.json` / `openai-bundled`、Antigravity 托管 `gmail`）清晰标注适用引擎，并支持一键过滤仅看当前引擎可用插件。
- [x] **原地主按钮状态机 + 内置独立登录窗口自动接续**：
  - [x] 插件详情页顶部主按钮原地流转：`安装`（一键后台安装）→ `安装中…` → `登录` / `配置` / `已就绪`；
  - [x] 远程 MCP 可在隔离的登录窗口或系统浏览器中完成 PKCE 授权。主进程校验回调与服务绑定，在系统加密可用时保存凭证。使用宿主 CLI 的插件按宿主支持的操作呈现。

---

## 三、P2 — M9 通用办公、脉络深化与易用性增强（独立分支 `feat/office-loom-usability`）

### M9-1：办公能力增强（成品交付 · 模板库 · 多文档批处理）
- [x] **真 Office 成品生成与导出**：内置 `.docx`（封面/目录/表格/样式）、`.xlsx`（多 Sheet/真实公式/样式）、`.pptx`（标准 OOXML 结构化幻灯片与演讲者备注）及 `.pdf` 导出能力，同步暴露给直连 API、ACP (`workspace-mcp`) 与文档预览工具栏。
- [x] **办公模板库机制**：支持 `.veloom/templates/` + 内置高频办公模板（周报、立项方案、会议纪要、报价对比表、合同审查清单），支持存为模板、新建应用与对话内引用。
- [x] **多文档批处理与对比分析**：空间文件树支持多选 PDF/Word/Excel/PPT/MD 一键发起「多文档横向对比成表」「新旧版本差异与风险核查」「汇总提炼要点/汇报大纲」「按模板起草」。

### M9-2：脉络增强（通用邮件/日历感知 · 多源总结与待办提取 · 方案文档输出）
- [x] **通用邮件连接器（IMAP/SMTP）**：零中转本地直连支持 Gmail/Outlook/阿里企业邮/腾讯企业邮/QQ/163/自定义 IMAP+SMTP，凭据走系统安全存储；接入只读增量巡检（`LoomExternalSense`）与人工审批发件/回复（`DispatchRegistry`）。
- [x] **日历/会议上下文与职场日常节奏模板**：支持 `.ics` / macOS 日历只读感知、会议纪要快速导入抽行动项；定时任务新增一键启用「晨间简报 / 会前背景简报 / 晚间收口复盘 / 周五周报成稿」模板。
- [x] **多源去重总结与待办一键输出完整方案文档**：强化跨源证据聚合与去重规则；待办审阅台支持对决策/推进事项一键生成完整方案/汇报/纪要文档（`.md`/`.docx`/`.pptx`）落盘至空间并反向关联脉络。

### M9-3：易用性增强（对话体验 · 全局速记 · 全格式检索 · 首启引导 · 备份诊断）
- [x] **对话高频交互补齐**：对话内联图片块渲染（灯箱放大/复制/一键入空间）、历史消息编辑重发、从任意节点 Fork 新对话、整段对话导出为 Markdown/Word/空间文档。
- [x] **全局快捷键呼出 & 碎片速记**：可配置全局快捷键（默认 `Option+Space`）唤起速记框快速沉淀文本/截图/链接到空间或脉络，并补齐桌面核心快捷键（`⌘N` / `⌘1–6` / `⌘\` / `⌘,`）与快捷键一览。
- [x] **空间全格式正文检索**：`⌘K` 与右侧搜索索引空间内 PDF/Word/Excel/PPT/MD/脑图正文并支持定位引用。
- [x] **首启 3 步轻引导、备份迁移、脱敏诊断、勿扰时段与连接健康提醒**：新环境引导、一键脱敏备份/恢复 `.zip`、脱敏运行日志导出、定时/通知勿扰时段、对话栏连接重新授权轻提醒。

---

## 四、后续发布收尾与远期规划（M10+）

- [ ] **语音转文字输入（已调研 DSH 方案，待排期实现）**：
  - 统一 `SpeechProvider` 抽象 + 主输入框 / 全局快速收集浮窗（`⌥Space`）原地声波录音条（吸收 DSH 零重渲染 SVG 波形、草稿版本防冲突、设备选择与电平预览）。
  - 三档可插拔引擎（主包近 0 MB 增量）：L1 macOS 系统原生端侧离线实时听写（`SFSpeechRecognizer` 开箱即用）→ L3 复用已有直连 API（OpenAI / Groq / Gemini）→ L2 可选按需下载本地 `SenseVoiceSmall + Silero VAD` 流式分句 Worker（含 HF / HF-Mirror 自动测速 + SHA-256 校验）。
  - 支持单击切换 + 长按快捷键（Push-to-Talk）双模式，以及可选「脉络术语词表注入 + 后台引擎轻润色（支持 `⌘Z` 退回原稿）」。
- [ ] **应用打包与图标分发**：macOS `.dmg` 签名/图标与开机自启打包态验证。
- [ ] **分支收口**：待 M7/M8/M9 稳定后合回 `main`，并清理已归档的临时实验 worktree。

---

## 四、已完成的基线记录（归档）

- [x] M0–M3：多引擎 ACP + 直连 API、空间预览与 Diff 修订、Cron 定时任务、多套脉络与钉钉 `dws` 采集
- [x] M4：ChatGPT/Codex 代码审计 15 项高危修复与回归测试（`scripts/audit-regression.test.ts` 15/15 PASS）
- [x] M5：图片/视频官方原生入口、空间/脉络/定时任务深化、统一插件体系（Skill + MCP + CLI）
- [x] M6：`evercalc-next` 终版视觉 1:1 对齐、剩余 P0 设置项（跳过媒体设置）、100% 合规官方 CLI 用量统计底座
- [x] M6.5：第二轮全链路集成审计修复（用量核算与多币种、定时外部 MCP 严格中继与 ACP 守卫、脉络并发锁与无损保存、钉钉分页与断点可恢复分片、文件批量移动原子预检、媒体按来源 webview 绑定项目；`npm run test:audit` 49/49 PASS + 3 套 Electron E2E PASS）
- [x] Git 基线提交：`audit/project-review @ 5ea5af7`
