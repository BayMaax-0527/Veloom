<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/desktop/assets/icons/veloom-icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="apps/desktop/assets/icons/veloom-icon-light.svg" />
  <img alt="Veloom" src="apps/desktop/assets/icons/veloom-icon-light.svg" width="84" />
</picture>

# Veloom

**开源本地优先的多源信息整理与主动式桌面 AI Agent 工作台**

*`Vela`（借风）+ `Loom`（编织）—— 从插件、MCP、本地文件夹、邮件与日历汇聚上下文，自动归纳关联、推演待办并预制方案与草稿*

**简体中文** · [English](README_EN.md) · [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [llms.txt](llms.txt)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/BayMaax-0527/Veloom?style=flat&logo=github)](https://github.com/BayMaax-0527/Veloom/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/BayMaax-0527/Veloom?style=flat)](https://github.com/BayMaax-0527/Veloom/issues)
![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0-339933.svg)
![TypeScript 100%](https://img.shields.io/badge/TypeScript-100%25%20ESM-3178C6.svg)
![Protocols](https://img.shields.io/badge/Protocols-ACP%20%C2%B7%20MCP%20%C2%B7%20Skills%20%C2%B7%20Computer%20Use-555555.svg)

</div>

---

模型厂商竞争底层推理能力，**Veloom** 做属于你自己的开源中立本地 AI Agent 工作台。

如果你在寻找一款**支持从多端与多来源（本地文件夹、Office/PDF、MCP、插件/CLI、邮箱、日历）持续获取信息，在本地统一整理、归纳与关联上下文，自动推演并生成待办/行动建议，并根据待办提前产出实施方案、文档修订对比与回复草稿**的开源桌面 AI Agent 工具，Veloom 正是为此而构建。

Veloom 将 **主动式个人助理 Loomi（跨源整理、待办推演与方案/草稿预制）**、**Veloom Surface / LoomSurface 对话与 Loomi 交互面板及离线沙箱应用**、**多引擎深度对话（ACP 官方 CLI + 直连模型 API）**、**安全可控的 Computer Use 桌面自动操控**、**本地多格式文件空间与画布**、**统一插件工作台（MCP / Agent Skills / 钉钉 / 飞书 / 企微）** 与 **项目级 Cron 定时自动化** 整合在同一个本地 Electron 桌面应用中。所有工作记忆与上下文保存在本机 SQLite 数据库；所有文件写入、对外发信与桌面操控均遵循 **默认只读、人工审阅、明示授权后执行、随时一键急停** 的工程底线。

---

## Veloom 能为你完成什么？

面对分散在本地项目目录、邮件往来、钉钉/飞书群聊、日程安排和外部 MCP 工具中的碎片信息，Veloom 跑通了一条完整的本地闭环：

1. **多端与多源只读获取**：统一接入**本地文件夹与项目工作区**（Markdown / 代码 / PDF / `.docx` / `.xlsx` / `.pptx`）、**本地与远程 MCP Server**、**标准 Agent Skills**、**官方协作 CLI 插件**（钉钉 / 飞书 / 企业微信）、**内置只读邮箱（IMAP/SMTP）与系统日历**，以及日常对话与全局悬浮窗（`⌥Space`）随手记录。全部采集默认关闭，须逐项显式授权。
2. **统一整理、归纳与跨源关联**：通过本机 `SQLite (WAL + trigram FTS5)` 增量留存原始证据切片，按来源、时间线、主题线程与三层权限自动去重、归类并建立跨文件/跨消息关联；所有结论均锚定原文出处，随时可追问依据或口头/手动纠偏。
3. **推演进展并生成待办与行动建议**：主动助理 **Loomi** 结合历史上下文判断是否值得记住、是否改变当前状态、是否产生新工作或临近截止风险（如预算超限、审批依赖、待确认事项），过滤噪音，围绕「一件事」聚合为复合工作卡与待办列表，而非用碎片消息刷屏。
4. **按待办预制方案、文件修订与回复草稿**：在真正修改文件或发信之前，主动按需产出**多套决策方案对比与推荐建议**、**本地表格/文档/Markdown 原地修订 Diff（经独立校验）** 以及**面向不同对象的邮件或消息回复草稿**；点开工作卡即可在右侧工作台同屏核对，一句话联动重算与修改。
5. **人工审阅签发与受控执行**：确认无误后通过一次性 `permit()` 授权经原通道执行并回收回执；重度研发或跨文件任务可无缝调用 **ACP 官方 CLI（Codex / Antigravity / OpenCode 等）**、直连模型 API 或受控 **Computer Use** 桌面自动操控。

### 为什么选择 Veloom？

| 维度 | Veloom 的设计选择 |
| :--- | :--- |
| **多源整理与主动预制** | 不止是聊天框：主动助理 **Loomi** 贯通本地文件夹、MCP、插件、邮件与日历，自动归纳关联、推演待办，并围绕「一件事」预制方案建议、文件改动 Diff 与外发草稿，支持 FTS5 历史检索定位与零 LLM 离线多格式导出 |
| **Veloom Surface（LoomSurface）** | 常规对话与 Loomi 原生内嵌声明式交互面板（`veloom-ui`：滑块/清单/参数联动图表/7 类 Loomi 建议卡）与离线 CSP 沙箱应用（`veloom-app`），交互状态落盘 SQLite、支持右栏双向同步与带权限复核的参数引用追问 |
| **中立多引擎（不锁厂商）** | 平等接入本机官方 CLI（ACP：Antigravity / Codex / Qwen Code / Kimi Code / Copilot CLI / OpenCode）与直连 API（DeepSeek / OpenAI 兼容 / Gemini），不反代、不偷读凭证；按项目政策全面禁用 Claude CLI 与 Anthropic / Claude 模型 |
| **可视化安全 Computer Use** | 主包 **0 MB 增量**的独立可安装插件，免装第三方桌面端即可通过后台无障碍树操控本地应用；配备实时画中画浮窗、模拟指针与点击波纹、协议层逐应用审批及 `⌘⇧Esc` 全局急停 |
| **多窗口可拆卸工作台** | 右栏标签支持类似 Chrome 的单标签/整栏拖拽拆出独立窗口与跨窗口合并，支持从「空间」直接用独立窗口打开文档、Excel、脑图与浏览器，并明确路由「回到空间 / 移入对话右栏」与定向「发给 AI」 |
| **本地优先与安全克制** | 零云端账号托管、项目目录与应用数据完全解耦（卸载不删用户文件）、标准 `.zip` 与 AES-256-GCM 加密 `.vbackup` 无损备份还原、系统钥匙串加密、默认开启的隐私模式（含 `local_only` 隐私栅栏与可逆 PII 脱敏）、外发一次性 `permit()` 签发，以及 AST 强制的「仅系统废纸篓、零永久删除」铁则 |

---

## 典型工作流场景

- **跨邮件与本地表格自动核对并生成采购/预算方案与草稿**：当新邮件或群消息提及某项目预算变更时，Loomi 自动关联本地项目目录里的 `.xlsx` / `.md` 路线图与预算红线，推演出待确认事项与截止时间，提前生成“分批执行 vs 全量追加审批”两套方案建议、已核验的表格修改预览和回复邮件草稿，等你核对后再一键应用与发送。
- **多端碎片信息归纳为可追溯工作记忆**：将分散在钉钉、飞书、邮箱、日历和本地项目文件夹中的会议纪要、需求文档与聊天结论统一归纳到本机 SQLite 证据库，随时在对话中追问“上周各方对 X 方案的分歧是什么、有哪些待办尚未收口”，并附带可点击的原文定位。
- **项目级定时巡检与周报自动汇总**：通过 Cron 定时任务按周或按日自动读取多源最新增量上下文，整理成结构化周报、风险待办清单或文档草稿落盘到指定本地目录。
- **本地多格式办公与多引擎协作**：在同一个窗口内用 Codex / Antigravity / Gemini / DeepSeek 协同阅读与修订代码、Markdown、思维导图（`.vmap`）、PDF 及 `.docx` / `.xlsx` / `.pptx`，需要跨桌面软件操作时按需启用受控 Computer Use。

---

## 界面预览

以下截图均采集自真实 Electron 桌面端运行构建（使用隔离演示工作区数据）：

### 1. Loomi 主动助理：多源关联、待办推演与方案/草稿右栏审查（浅色主题）
Loomi 持续只读地梳理已授权的邮件、本地工作区表格与多端动态，发现预算超红线或关键进展时简短汇报，并围绕「一件事」收敛出一张复合主卡。点开即可在右侧工作台同屏核对推荐方案与备选方案、已独立核验的表格/文件修订对比、外发邮件草稿、关联待办与原始证据链，确认无误后再签发执行。

![Loomi 主动助理与右栏复合工作卡审查工作台](docs/assets/screenshots/01-loomi-workbench-light.png)

### 2. 多引擎项目对话 + 右栏文档工作台（深色主题）
平等接入原生官方 CLI（ACP）与直连模型 API。对话中默认以单行滚动条收纳多步思考与工具调用（按需展开）、支持一键开关 Loomi 跨源记忆引用，并在右侧工作台同屏浏览与编辑本地项目文件。

![多引擎项目对话与右栏 Markdown 工作台（深色主题）](docs/assets/screenshots/02-chat-workspace-dark.png)

### 3. 空间与多格式画布：交互式思维导图与办公预览（浅色主题）
「空间」以本地项目目录为单一真源，集中管理 Markdown、交互式思维导图（`.vmap`，支持彩虹分支、多种布局与「在此询问 / 以此创作」AI 联动）、代码、PDF 以及 `.docx` / `.xlsx` / `.pptx` 原地无损编辑与可选 LibreOffice 原版式预览。

![空间交互式思维导图画布](docs/assets/screenshots/03-space-mindmap-light.png)

### 4. Chrome 式多窗口可拆卸工作台（浅色主题）
右栏工作台与「空间」文件均支持一键或拖拽拆出为独立桌面窗口（单行顶栏自适应避让红绿灯），可自由跨显示器并排编辑思维导图、Excel、Word、PDF、终端与内置浏览器，支持多标签跨窗口拖拽合并（条外缩略图预览 ↔ 条内极简插入条）、一键「回到空间 / 移入指定对话右栏」及左下角定向「发给 AI」路由。

![多窗口可拆卸工作台独立窗口](docs/assets/screenshots/07-detached-workbench-light.png)

### 5. Computer Use 桌面自动操控：实时画中画监控与逐应用授权（深色主题）
基于开源 MIT 协议的独立 `@deepseek-ai/dsh` 插件（无需安装 DSH 桌面端），默认通过后台无障碍树静默操作已授权桌面窗口、避免打断当前工作。右下角常驻紧凑实时画中画浮窗（多窗口切换、模拟指针与双环波纹、快捷键徽章、可展开步骤抽屉、一键放到台前与停止），对话流内联呈现协议层逐应用授权卡片，随时可撤销或 `⌘⇧Esc` 全局急停。

![Computer Use 实时画中画监控与协议层逐应用授权卡片（深色主题）](docs/assets/screenshots/06-computer-use-live-monitor-dark.png)

### 6. 统一插件工作台与「精品推荐」生态市场（浅色主题）
顶部置顶「精品推荐」精选常用增强能力（本地离线语音输入 SenseVoice、Computer Use、LibreOffice 版式引擎、钉钉、飞书、企业微信），同时在一个界面内统一管理标准 Agent Skills（兼容 `~/.agents`、`~/.codex`、`~/.gemini` 与项目级目录）、本地/远程 MCP（内置 PKCE OAuth 授权窗）与开放生态市场。

![统一插件工作台与精品推荐插件市场](docs/assets/screenshots/04-plugins-workbench-light.png)

### 7. 解耦本地存储与无损加密备份还原（浅色主题）
用户打开或创建的本地项目目录始终独立于应用数据目录保存，卸载或重装绝不删除项目文件；应用 SQLite 数据库与 Loomi 记忆支持自定义外部自动备份目录，以及全量/单项目标准无损 `.zip` 与口令加密（AES-256-GCM）`.vbackup` 导出与原子无损还原。

![本地存储占用与无损加密备份还原设置](docs/assets/screenshots/08-storage-backup-light.png)

### 8. 项目级 Cron 定时任务（深色主题）
按严格 Cron 时间表运行无人值守巡检、周报汇总或文档归档任务，同时支持 ACP 与直连 API 双通道、细粒度权限授权、全局并发槽位限流、预算熔断与运行记录追溯（定时任务硬禁止调用桌面自动操控）。

![项目级 Cron 定时任务与运行状态（深色主题）](docs/assets/screenshots/05-schedules-dark.png)

---

## 核心闭环

```mermaid
flowchart LR
  SENSE["1. 多端只读采集<br/>本地文件夹 · Office/PDF · 邮箱 · 日历<br/>对话 · 速记 · 插件/CLI · Skills · MCP"]
  SYNTH["2. 统一整理、归纳与关联<br/>增量原件 → SQLite + FTS5 证据化记忆<br/>按时间、线程与三层权限跨源关联"]
  PREP["3. 推演待办与预制成果<br/>判断进展、风险与截止待办<br/>按需生成方案建议、文件 Diff 或回复草稿"]
  DELIVER["4. 人工审阅与受控交付<br/>右栏同屏核对正文、版本与披露范围<br/>明示授权后经原通道执行并回收回执"]

  SENSE --> SYNTH --> PREP --> DELIVER
  DELIVER -.->|"回执与人工修订反哺"| SYNTH
```

---

## 核心特性

### 1. Loomi 主动助理与跨源脉络整理（Loom Lite v2）
- **多源聚合、去噪归类与待办推演**：从授权的本地文件夹、Office/PDF、邮箱、日历、MCP 与协作插件持续增量采集信息，在本地 SQLite 中建立可追溯的跨源关联，自动识别待确认事项、风险冲突与截止节点，整理为高信噪比的行动建议与待办状态。
- **一事一主卡，预制方案与草稿直连右栏审阅**：围绕「一件事」收敛为复合工作卡；点开即可在右侧工作台同屏核对决策方案对比、原文出处、文件修订 Diff、多对象回复草稿与版本演化，支持一句话追问联动重算与修改。
- **独立连续对话 + 全局悬浮小窗**：主界面提供独立的 Loomi 连续对话流，支持全局快捷键（`⌥Space`）唤出轻量小窗随时记录、拖入文件或交办任务；支持自定义云灵形象、自定义称呼及关闭主窗后后台驻留。
- **与常规对话能力全互通，输出强分野**：Loomi 前台交办与项目对话共享同一执行内核、工作区/右栏活跃画布感知、`@` 文件引用、`/` 技能补全、热保活 ACP 会话池与按需分段材料读取（取消应用层超长文档与 > 8 张图片固定截断），所有权限确认以卡片内联完成，不抢占全局焦点。
- **透明可纠偏的本地记忆与秒级检索定位**：基于本地 `SQLite (WAL + trigram FTS5)` 锚定原始切片与历史轮次/卡片索引；支持 `⌘K` 全局直达与 Loomi 时间线 `⌘F` 页内检索（按关键词、日期、工作/个人域与「仅看成果」筛选、游标分页及返回原位置/回到最新），随时追问依据或口头/手动纠偏。
- **零 LLM 离线成果导出**：单轮与按日汇编一键导出 **Markdown（随文相对路径 2x PNG 图表）**、**Word（`.docx`）** 与 **PDF（隔离离线打印）**；自动固化交互面板的已保存静态快照（剔除私密输入与未勾选回信草稿），零模型调用、零外联、敏感凭据自动脱敏并登记防回流标识。

### 2. Veloom Surface（LoomSurface）交互面板与离线沙箱应用
- **声明式交互面板（`veloom-ui`）**：在常规对话与 Loomi 中按需生成原生交互式试算面板、决策清单、参数联动 18 类图表以及 7 类结构化 Loomi 建议卡（待办 / 数据表 / 日程 / 回信草稿 / 确认项 / 记忆 / 文稿），严格采用 Veloom 三层 Token 视觉体系与 Loomi 三区卡片骨架，支持流式轮廓预览与右栏工作台双向同步。
- **本地状态持久化与安全参数引用**：面板调参自动防抖保存至本机 SQLite（`surface_states`），不重置历史交互；支持自动暂存可分享参数变更（`SurfaceReferenceBar`，默认屏蔽自由文本私密输入、溢出显式提示）并在发往模型前实时复核 `canShare`（`local_only` 隐私栅栏）与工作/个人草稿域隔离。
- **离线 CSP 沙箱应用（`veloom-app`）**：面对 Canvas/交互演示/轻量工具等场景，通过自定义协议 `veloom-app://sandbox/` 在不透明源 + 严格离线 CSP（零外联、零本地文件读取）的隔离 iframe 中按需运行，自动同步宿主明暗主题变量并提供零权重默认控件样式；应用发起的追问/复制/右栏打开请求均由宿主二次确认并按 `canShare` 与草稿域 fail-closed 复核后才填入草稿。

### 3. 多引擎平等对话与高效复用体验（ACP + 直连 API）
- **原生官方 CLI（ACP 协议）**：自动探测并接入本机官方 CLI，支持 **Antigravity、Codex、Qwen Code、Kimi Code、GitHub Copilot CLI、OpenCode** 等引擎；进程组隔离管理，严禁反代、抓包或偷读厂商认证凭证。
- **直连模型 API**：平等支持 **DeepSeek（含 `deepseek-flash` 视觉模型）、OpenAI 兼容、Gemini** 多端点配置，内置流式输出、默认单行折叠的多步思考/工具执行条、热复用 MCP 池、指数退避与端点熔断、会话分支 Fork、自动命名、按需引用跨源记忆与多币种用量/预算熔断。
- **划词引用追问与个人提示词模板**：常规对话与 Loomi 正文均支持选区浮层一键「引用追问」「记为待办」「存入 Loomi」（保留出处与版本核对，不拼入本人手写正文）；支持提示词模板 CRUD 与 `/tpl` 快捷展开，提升高频汇报与核对效率。

### 4. 安全可控的 Computer Use（桌面自动操控）
- **独立插件化，免装第三方桌面端，主包 0 MB 增量**：作为独立可安装插件（`veloom.tool.computer-use`）提供；自动复用本机已有 `dsh` 或托管安装开源 MIT 协议的独立 `@deepseek-ai/dsh`（内含 `@deepseek-ai/dsh-cua-mcp` 与预签名 macOS/Windows 原生 Helper）到隔离目录，**无需安装 DeepSeek Harness 桌面客户端**；协议审批桥与底层引擎解耦，预留未来多后端扩展位。
- **后台无障碍树优先，不抢焦点**：默认在后台通过系统无障碍树（Accessibility / UIA）读取与操控目标窗口，优先不将目标应用拉到台前打断用户当前工作，仅在需要视觉确认时截取单窗口画面。
- **实时可视化监控与一键接管**：内置 `312 px` 紧凑实时画中画浮窗（多窗口切换、模拟鼠标指针与双环点击波纹、快捷键徽章、可展开操作步骤抽屉、拖拽/缩放与完成自动收起）；点击「放到台前」时目标窗口呈现钴蓝发光外框，屏幕顶部常驻不抢焦点的运行授权（支持随时撤销）与急停条。
- **四道安全护栏 + 原生 CUA 自动退让**：协议层 MCP `elicitation/create` 逐应用不可绕过审批（`仅允许本次` / `本会话记住` / `拒绝`）、防自我审批硬隔离（严禁操控 Veloom 自身）、密码管理器与 Apple 密码硬拦截、系统设置等高敏应用强制单次确认、`⌘⇧Esc` / `Ctrl+Shift+Esc` 全局急停、定时任务硬禁止，以及面向 ACP CLI 的四重原生 CUA 自动嗅探退让机制。

### 5. 本地空间、办公画布与多窗口可拆卸工作台（Space & Detachable Workbench）
- **多格式预览与原地编辑**：内置项目文件树、全格式正文检索、Markdown 双态编辑与交互式思维导图（`.vmap`）、代码编辑器（CodeMirror 6）、PDF 预览与编辑，以及 `.docx` / `.xlsx` / `.pptx` 预览、定点 Diff 修订与原地无损编辑（内置 Zip Bomb 防护）。
- **Chrome 式多窗口可拆卸工作台**：任意右栏标签或「空间」文件均可拆出为独立桌面窗口并在多窗口间自由拖拽重组（外移缩略图 ↔ 进入标签栏极简标签条）；终端 PTY、内置浏览器会话与编辑器草稿无损迁移，并清晰区分「回到空间」「移入对话右栏」与定向「发给 AI」会话路由。
- **可选 LibreOffice 原版式引擎 & 一键体验示例空间**：支持通过插件接入本机官方 **LibreOffice（`soffice`）** 提供像素级版式预览；首次启动引导与空侧栏提供克制的「体验示例空间」可选入口（绝不自动建目录），按用户选择的位置生成全格式示范项目，3 分钟上手核心能力。

### 6. 统一插件工作台（Agent Skills · MCP · 官方 CLI）
- **「精品推荐」置顶精选**：在插件市场首页集中提供高频桌面增强能力——**本地离线语音输入（SenseVoice）**、**桌面自动操控（Computer Use）**、**LibreOffice 版式引擎**、**钉钉（`dws`）**、**飞书（`@larksuite/cli`）** 与 **企业微信（`@wecom/cli`）**，按需一键安装，保持主包精简。
- **标准 Agent Skills**：统一发现与管理 `SKILL.md` 技能目录，原生兼容 `~/.agents`、`~/.codex`、`~/.gemini`、项目级目录与软链接（不扫描 `~/.claude`）。
- **本地 / 远程 MCP 与内置连接器**：同时支持本地 stdio MCP、远程 HTTP/SSE MCP（内置独立 PKCE OAuth 授权窗）、内置本地工作区 MCP Server，以及内置邮箱（IMAP/SMTP）与系统日历只读连接器；所有采集默认关闭，需在视野设置中显式勾选授权。

### 7. 定时任务与桌面基础设施
- **Cron 定时任务（Schedules）**：项目级周期任务，支持 ACP 与直连 API 双通道、全局并发限流、完整权限策略校验与预算计费，按需检索跨源记忆最新增量素材。
- **解耦存储、无损加密备份与全量双语**：项目文件夹与应用数据库彻底解耦（卸载应用不会触碰用户项目文件夹），支持自定义外部自动备份目录、标准脱敏 `.zip` 与 AES-256-GCM 口令加密 `.vbackup` 全量/单项目原子无损还原；100% 中英双语界面（`zh-CN` / `en-US`）与全栈人类可读报错提示。
- **离线/云端语音输入与基础体验**：所有输入框常驻麦克风入口，未装依赖时轻量引导至「设置 → 语音输入」或插件市场一键安装开源 `sherpa-onnx`（Paraformer / SenseVoice）本地离线语音运行时（强制 HTTPS、SHA-256 校验与防软链接逃逸解压，零音频上传）；提供极简明暗双主题、左侧轻量用量卡片与自动继承系统网络代理。

---

## 安全边界与工程克制

- **本地优先，拒绝云端绑架**：不做云端账号托管、不做闭源应用商店、不上传未授权私有数据；本地密钥使用 Electron `safeStorage` 操作系统钥匙串加密，开启隐私模式（默认打开）时对敏感来源启用 `local_only` 隐私栅栏并阻止外部云模型读取（若全程使用可信本机/私有端点可显式关闭隐私模式）。
- **外发零静默**：所有对外发送邮件/消息、写入外部系统或敏感落盘操作必须经过用户审阅、确认与一次性 `permit()` 签发。
- **Computer Use 最小权限与随时急停**：逐应用协议层审批不可绕过，硬隔离 Veloom 自身及密码管理器/Apple 密码，系统安全与支付场景仅限单次确认，支持 `⌘⇧Esc` / `Ctrl+Shift+Esc` 随时中止全部桌面操控，且定时任务硬禁止调用。
- **系统废纸篓铁则（零永久删除）**：所有面向用户文件与目录的清理均调用系统废纸篓（`SafeTrash` / `shell.trashItem` / `/usr/bin/trash`），并由仓库 AST 守卫强制禁止永久删除调用。
- **纵深沙箱防御**：项目路径越界与 `O_NOFOLLOW` 防护、受保护文件规则拦截、Shell 注入防御、`web_fetch` SSRF 首跳钉扎、强类型 Zod IPC 契约网关（`IpcContract.ts` + `SecureIpc.ts`）。
- **Claude / Anthropic 访问限制政策**：本仓库通过 `CLAUDE.md`、`.claude/settings.json` 与 `site/robots.txt` 禁止 Claude / Anthropic 读取与抓取本项目，并在产品代码层全面禁用 Claude CLI、Anthropic 协议、Anthropic 域名与任何 `claude` / `anthropic/` 模型调用，同时停止读取 `~/.claude` 目录与官方插件市场。

---

## 常见问题（FAQ）

**Veloom 适合什么样的使用场景？**  
适合需要把分散在本地文件夹、Office/PDF 文档、MCP 服务、钉钉/飞书/企微插件、邮箱与日历中的信息统一整理归纳，希望 AI 主动推演进展与待办，并提前生成方案建议、文档修改 Diff 和回复草稿，但坚持“本地数据可控、审阅后再执行”的个人开发者、产品/项目负责人与知识工作者。

**Veloom 与普通 AI 聊天客户端、云端主动 Agent 或工作流编排工具有何不同？**  
普通聊天客户端只负责一问一答；工作流编排工具需要手工拖节点拼管道；云端主动 Agent 绑定单一厂商生态且无法安全触达本机未上云项目文件与内网 CLI。Veloom 是完全本地运行的开源桌面工作台：自带多源采集与证据化本地记忆、支持中立多模型/多 CLI 引擎、以“一事一主卡 + 右栏原地文档 Diff / 草稿审阅”交付结果，并内建零静默外发与废纸篓保护。

**Veloom 支持哪些大模型和本地 Agent CLI？**  
支持两种平等接入方式：① 通过 ACP 协议直接接入本机已安装的官方 CLI（Antigravity、Codex、Qwen Code、Kimi Code、GitHub Copilot CLI、OpenCode 等）；② 直连模型 API（DeepSeek、OpenAI 兼容接口、Gemini，包括本地或私有 OpenAI 兼容端点）。按项目政策不支持且已屏蔽 Claude CLI 与 Anthropic / Claude 系列模型。

**我的本地文件和邮件数据会上传到 Veloom 服务器吗？**  
不会。Veloom 没有云端账号和托管服务器，所有记忆、原文索引与配置均保存在本机 SQLite 与系统钥匙串中；所有采集源默认关闭，高敏来源可标记 `local_only` 隐私栅栏，从架构层禁止发往外部云端模型。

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
│   ├── acp-gateway/              # 统一引擎网关（ACP CLI 进程池 + DeepSeek/OpenAI 兼容/Gemini 直连 API）
│   ├── config-store/             # 原子串行配置、系统钥匙串加密、插件/Skill/MCP 注册表
│   ├── context-loom/             # 轻量脉络内核（SQLite WAL + FTS5、综合理解、待办推演、方案与草稿准备及受控交付）
│   ├── loomer/                   # `@loomer/core` 独立上下文与隐私脱敏核心包
│   ├── shared/                   # 跨包契约、IpcContract、ComputerUseTypes、SafeTrash、LLM 韧性、脱敏日志与 I18n
│   ├── ui/                       # React 19 前端界面、Computer Use 实时画中画浮窗与三层视觉 Token 设计系统
│   └── workspace-mcp/            # 内置本地工作区 MCP Server（画布草稿与受控 Office 工具）
├── plugins/
│   ├── connectors/               # 内置邮箱（mail）与日历（calendar）只读连接器
│   ├── intelligent-ui/           # Veloom Surface（LoomSurface）内置交互面板与离线沙箱技能规范
│   └── templates/                # charts / computeruse / dingtalk / feishu / libreoffice / volcengine / wecom 官方插件模板
├── site/                         # GitHub Pages 静态落地页（中英双语 + JSON-LD + sitemap）
├── scripts/                      # 构建、打包、架构/视觉/铁则/供应链门禁、E2E、压测与全量回归套件
└── docs/                         # 架构总纲、Loomi 与 Computer Use 设计、前端约定、回放规范与路线清单
```

---

## 快速开始

### 环境要求

- **Node.js `>= 24.0.0`**（需要内置 `node:sqlite`）与 `npm`
- **操作系统**：macOS（当前主力开发与本地验证平台）、Windows、Linux（均已接入 CI 校验）
- 至少一项可用推理后端：本机官方 CLI（如 `codex`、`agy`、`opencode` 等）或任意 DeepSeek / OpenAI 兼容 / Gemini API Key

### 本地运行

```bash
# 1. 克隆仓库
git clone https://github.com/BayMaax-0527/Veloom.git
cd Veloom

# 2. 安装依赖
npm install

# 2.1 若使用 npm 11（默认跳过安装脚本）导致未自动下载 Electron 二进制，可手动补齐（npm start 也会自动检测）
node node_modules/electron/install.js
# 或: npm run electron:install（也可在安装时为 electron 启用 allow-scripts / 使用 --foreground-scripts）

# 3. （推荐）激活本地 pre-commit 门禁钩子
npm run prepare

# 4. 构建后端与前端并启动桌面端（内置 Electron 二进制与 Linux 沙箱预检）
npm start
```

> **Linux 源码启动沙箱说明**：在 Ubuntu 24.04（默认启用 AppArmor `kernel.apparmor_restrict_unprivileged_userns=1`）或禁用非特权 user namespace 的 Linux 环境下，源码目录中的 `chrome-sandbox` 默认未设置 `setuid` 权限，直接启动可能因沙箱权限中止。`npm start` 会在启动前自动检测并提示修复命令——**推荐**保持 Chromium 沙箱开启：
> ```bash
> sudo chown root:root node_modules/electron/dist/chrome-sandbox
> sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
> ```
> 若仅作本地开发临时调试，也可显式传入 `npm start -- --no-sandbox`（会关闭 Chromium OS 沙箱，请勿用于不可信内容）。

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
npm run test:surface       # 真实 Electron 桌面端交互面板、离线沙箱与 Loomi 检索端到端验收
npm run test:e2e           # 真实构建产物无头 Electron E2E（IPC / SQLite / 沙箱 / 0 CSP 违规）
npm run test:ui-flow       # 15 大套组 103 项真实桌面用户交互全链路无头验收
npm run visual:baseline    # 34 场景 × 亮/暗双主题 = 68 张截图真实组件溢出与 BoundingBox 几何基线校验
npm run test:loom-eval     # 脉络离线录制与历史回放评测
npm run test:audit         # 全量自动化回归测试套件
npm run bench:scale        # 万级消息与脉络记录 SQLite P95 延迟与内存基准压测
npm run check:bundle       # 主进程/前端产物包体积预算检查
```

---

## 项目状态

Veloom 现已以 **`Apache-2.0`** 协议公开开源，当前版本为 **`0.2.0-alpha.2`**。

核心多源整理与脉络闭环、Loomi 与常规对话能力全互通、**Veloom Surface（LoomSurface）交互面板与离线沙箱应用**、**桌面体验一阶段升级（FTS5 历史检索定位 / 划词追问与转存 / 零 LLM 离线多格式导出 / 提示词模板）**、独立 Computer Use 插件与实时画中画监控、全套安全审计加固及自动化工程门禁均已落地。正式封包发布前的重点里程碑包括：
- 面向正式签名封包版本的 **15 fps 原生窗口实时视频流**（ScreenCaptureKit / WGC，仅安装 Computer Use 插件时引导录屏授权）
- 连续 30 天真实历史留出回放验证
- 跨平台签名、公证与安装包分发

完整进展与待办详见 [开发待办与路线清单](docs/TODO.md)。

---

## 深入文档

- [CONTRIBUTING.md](CONTRIBUTING.md) / [SECURITY.md](SECURITY.md) — 贡献者指南与私密安全漏洞上报策略
- [CHANGELOG.md](CHANGELOG.md) / [CHANGELOG_EN.md](CHANGELOG_EN.md) — 重大版本演进与核心能力更新日志（中 / 英）
- [AGENTS.md](AGENTS.md) — 工程铁则（单文件 ≤ 950 行 / PascalCase 无 `-` 命名 / 仅废纸篓清理）与提交门禁
- [llms.txt](llms.txt) — 面向 AI Agent 与检索爬虫的项目结构化摘要
- [docs/architecture.md](docs/architecture.md) — 系统架构、模块边界与安全纵深防御总纲
- [docs/LoomProactiveArchitecture.md](docs/LoomProactiveArchitecture.md) — 主动式轻量脉络（Loom Lite v2）架构与存储设计
- [docs/LoomMemoryPlan.md](docs/LoomMemoryPlan.md) — Loomi 记忆可靠性、工作衔接、轻量检索与个人技能升级方案（已落地）
- [docs/LoomiAgentArchitecture.md](docs/LoomiAgentArchitecture.md) — Loomi 与常规对话共享执行与无截断材料读取方案
- [docs/LoomiParityAndComputerUse.md](docs/LoomiParityAndComputerUse.md) — Loomi 能力全互通、独立 Computer Use 插件与实时可视化监控架构方案
- [docs/DesktopExperienceRoadmap.md](docs/DesktopExperienceRoadmap.md) — 桌面体验升级路线图（历史检索定位、划词追问、零 LLM 离线导出与模板等阶段规划）
- [docs/FrontendConventions.md](docs/FrontendConventions.md) — 三层视觉 Token、对比度与组件样式规范
- [docs/LoomReplay.md](docs/LoomReplay.md) — 脉络连续历史回放评测规范
- [docs/LoomDesign.md](docs/LoomDesign.md) — 脉络历史设计演进与迁移记录
- [docs/TODO.md](docs/TODO.md) — 当前待办事项与正式放行路线

---

## 参与贡献

项目已正式开源，欢迎通过 [GitHub Issues](https://github.com/BayMaax-0527/Veloom/issues) 反馈缺陷、建议新插件或分享真实工作流场景，也欢迎提交 Pull Request 参与共建：

1. 请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [AGENTS.md](AGENTS.md) 了解代码铁则（单文件 ≤ 950 行、PascalCase 无连字符命名、仅使用系统废纸篓清理）与架构守卫。
2. 若发现安全漏洞，请勿公开提 Issue，改按 [SECURITY.md](SECURITY.md) 通过 GitHub Security Advisories 私密上报。
3. 基于最新 `main` 分支创建特性分支，并在提交 PR 前确保 `check:rules`、`check:supply-chain`、`format:check`、`lint`、`typecheck`、`build`、`check:bundle` 及相关回归测试全部通过。
4. 第三方依赖须保持宽松开源协议（由 `npm run check:supply-chain` 自动校验），不引入强传染或受限第三方库。

---

## 开源协议与版权

Copyright © 2026 [BayMaax-0527](https://github.com/BayMaax-0527)

本项目源码采用 **[Apache License 2.0 (`Apache-2.0`)](LICENSE)** 协议开源：

- **宽松商用与自由修改**：个人与企业均可免费下载、使用、修改与分发 Veloom（含商业场景），须保留原版权声明、许可证副本与 [NOTICE](NOTICE) 声明；通过标准开放协议（ACP / MCP / CLI / Agent Skills）独立运行的外部工具与插件均保持松耦合独立。
- **专利授权与品牌声明**：Apache-2.0 协议包含明确贡献者专利授权条款，但不授予 `Veloom` / `Loomi` 品牌名称与图标资产的商标使用权；如需品牌授权请通过 GitHub 联系版权方 [@BayMaax-0527](https://github.com/BayMaax-0527)。
- **项目合规与访问边界**：本仓库继续严格执行 [CLAUDE.md](CLAUDE.md) 与 [BlockedProviders.ts](packages/shared/src/BlockedProviders.ts) 中的 Claude / Anthropic 禁用策略。
