# Veloom 架构与产品边界总纲

> **2026-12-13 · 脉络桌面开发版**　从「脉络 → 范围」选定来源、更新方式和提醒。默认手动更新。旧版数据隔离，原件保留。签发只支持核对过的原线程回信和原文档标题级别修改，必须经本人审阅确认。下文 M7、文件正文、周期与派发设计保留作历史参考。
>
> 从「脉络 → 全景」查看星图，从「文档」查阅和编辑记忆。见[当前使用和验证范围](LoomLibraryVerification.md)、[前期开发记录](LoomNextVerification.md)、[任务、决策与审计对应表](LoomCorePlan.md)及[A、B 初次验收](LoomCoreVerification.md)。正式放行仍待真实历史和各模型组独立验证。

> **Veloom**（`Vela` 借风 + `Loom` 编织）：以「脉络」为核心的本地优先个人工作代理台。  
> **核心理念**：模型厂商卷底层引擎，Veloom 做属于用户自己的中立本地工作台——通过持续蒸馏理解用户，把外界繁杂变化压缩成待拍板事项与已写好的草稿，经用户检查授权后经原途径插件发回。

---

## 1. 产品核心边界（北极星）

### 1.1 唯一核心主闭环
Veloom 的全部设计决策必须围绕以下四步闭环展开，**一切其他功能均为该闭环服务**：

```mermaid
flowchart LR
  SENSE["1. 多源感知（Sense）<br/>文档 · 文件 · 思维导图 · 对话<br/>授权插件定期巡检"]
  DISTILL["2. 证据化蒸馏（Distill）<br/>辨认人 / 原件 / 责任归属<br/>增量归并进「脉络」L3 / L2 / L1"]
  DRAFT["3. 预判与预制（Anticipate & Draft）<br/>高信噪比待办与决策提醒<br/>提前写好回复 / 文档 / 导图成稿"]
  DISPATCH["4. 审阅、授权与回发（Review & Dispatch）<br/>用户核对草稿并做关键取舍<br/>明示授权后经原途径插件发布"]

  SENSE --> DISTILL --> DRAFT --> DISPATCH
  DISPATCH -.->|"发布回执与最终决定反哺"| DISTILL
```

### 1.2 各模块在核心闭环中的定位

| 模块 | 角色 | 职责边界 |
| :--- | :--- | :--- |
| **待办（Foreground Review Hub，前台 95%）** | 核心交付面 | 面向用户的 **4 类动作审阅与执行闭环**（`decision` 决策建议 / `draft` 轻量预制草稿与 `patch_file` 局部修订 / `plan` 重交付执行方案 / `todo` 人工待办）；附「人类思维链」、通用通道预览、`approvalHash` 防篡改授权执行、`unknown` 防重发核验；重交付方案批准后**不跳页**，复用右下角 AI 对话弹窗（可固定右侧/展开/后台运行）执行，自动捕获空间产出物供预览返工与验收（支持「验收通过并生成通知草稿」） |
| **脉络（Context Loom，后台 5%）** | 单空间长期记忆与推理引擎 | 单空间隔离（`veloom-data/looms/<projectId>/`），基于 4 层架构（L1 环境落地 / L2 确定性护栏内核 / L3 CoALA 认知运行时 / L4 人类投影层）；维护 ≤100 篇（≤20,000 字）五类角色纯净文档 + `self` 定位 + `rules`（仅用户亲定规则不可改）与动态 2 层星图（行星↔彗星同源投影） |
| **定时巡检 + 对话后自动沉淀** | 双触发后台引擎 | 同时支持「定时任务」快/慢循环与「开启脉络引用的对话结束后静默防抖自动沉淀」（共用游标与串行锁，0-Token 无增量跳过；对话衍生文件留在空间、仅提炼摘要入脉络） |
| **空间（文档 / 文件 / 导图）** | 原料库与本地落地点 | 本地项目资产管理、高保真预览（MD/导图/PDF/Word/PPT/表格）与定点唤起 AI Diff 修订；原生作为脉络只读增量来源（自动跳过图片与视频） |
| **插件（Skill + MCP + CLI）** | 感官与手脚 | **入站**按空间独立勾选只读巡检范围，**出站**通过厂商中立的 `DispatchRegistry`（本地空间 / 通用 MCP / 声明式 `plugin.json` `dispatchActions` CLI）经用户明示授权后执行并回收回执 |
| **对话（Chat）** | 深度协作入口 | 多引擎流式对话、追问改稿与临时任务；交互态只暴露 `chat_read` 6 个只读脉络工具（取消强制全量预注入） |
| **图片 / 视频官方入口** | 辅助创作能力 | 零浏览器壳原生挂载 Google / Codex 官方生图与生视频页面，产出自动归档进项目 `assets/` |
| **设置与轻量用量统计** | 轻量基础设施 | 纯本地外观/引擎/代理/权限配置；100% 通过官方 CLI 命令与标准协议提供轻量用量占比与状态，不喧宾夺主 |

### 1.3 不可逾越的红线与非目标
1. **安全与授权铁律**：
   - 巡检与预制草稿可后台自动运行，**但所有影响外部世界的发布/发送/修改动作必须 100% 经用户核对并明示授权后才执行**。
   - 本地文件读写严格限制在已打开项目目录内，拒绝符号链接越界与无版本校验的盲覆写。
2. **官方合规铁律**：
   - 仅调用官方未修改 CLI（标准 ACP 协议与官方公开子命令）或用户自有官方 API Key；
   - **严禁**任何反代、抓包、偷读 CLI 认证凭证或请求非官方配额/计费接口。
3. **明确不做（保持克制）**：
   - 不做账号登录、云端强制托管、付费商店或社交评分体系；
   - 不做 Obsidian Vault 文件格式或语法生态兼容（`[[wikilinks]]` / `.obsidian/`），只吸收其“局部关系图谱”交互灵感，专注构建 AI 原生的强类型脉络神经内核；
   - 不做重型手动 Office 编辑器、重型 BI 仪表盘、低代码事件编排器或强耦合 DSH 运行时；
   - 不把插件市场做成臃肿的通用应用商店，一切围绕「输入巡检 + 输出回发 + 跨引擎复用」服务。

---

## 2. 技术选型（100% TypeScript 全栈）

| 层面 | 选型 | 说明 |
| :--- | :--- | :--- |
| **编程语言** | **100% TypeScript（ESM）** | 主进程、Preload、ACP 网关、本地 MCP Server、UI、构建与测试脚本统一 `.ts`/`.tsx`，零 Python/C++ 原生编译依赖 |
| **桌面运行时** | **Electron + 内置 Node 24** | 使用 Node 24 原生 `node:sqlite` 与 Electron 原生 `safeStorage`（macOS 钥匙串加密）及 `net.fetch`（自动继承代理策略） |
| **前端界面** | **React 19 + Vite 8 + Radix UI + Lucide** | 1:1 对齐 `evercalc-next` 终版极简素雅明暗双主题（中性微蓝灰阶、超椭圆圆角、`0.5px` 细描边、胶囊工具栏与弹层设置） |
| **开放协议栈** | **ACP + MCP + Agent Skills (`SKILL.md`) + `plugin.json`** | 全面拥抱行业开放协议，支持原生官方 CLI 与直连模型 API 双通道 |
| **预览与画布** | `@xyflow/react` + `@dagrejs/dagre`（导图）、`pdfjs-dist`（PDF）、`exceljs`（Excel）、Markdown 双态编辑器 | Word/PPT 预览复用可选预编译转译链 |

---

## 3. 总体架构

```mermaid
flowchart TB
  UI["表现层 (packages/ui)<br/>React 19 + Radix UI + evercalc-next 视觉体系<br/>对话 · 空间 · 脉络 · 定时任务 · 插件工作台 · 审阅中枢(P0) · 弹层设置"]
  DESKTOP["桌面主进程 (apps/desktop)<br/>Electron 窗口/托盘/通知/代理 · SQLite 账本与调度 · 安全文件读写 · 内置登录窗(P1)"]
  ACP["统一引擎网关 (packages/acp-gateway)<br/>标准 ACP (agy / codex / claude / gemini) + 直连 API (OpenAI / Anthropic / Gemini)"]
  MCP["内置本地 MCP Server (packages/workspace-mcp)<br/>画布选区 · 版本化草稿 · 脉络读写工具"]
  LOOM["脉络神经内核 (packages/context-loom + SQLite 图谱)<br/>强类型语义属性图 (6类关系 + 规则护栏) + L3/L2/L1 Markdown与局部图谱投影(P0)"]
  PLUGINS["统一插件层 (plugins/ + packages/config-store)<br/>Skill 集群 · MCP 服务 · 本机 CLI · 官方 CLI 市场桥接(P1)"]

  UI <-->|"Preload IPC"| DESKTOP
  DESKTOP <-->|"统一流式事件 & 权限审批"| ACP
  ACP <-->|"标准 ACP (stdio)"| CLI["官方 CLI 进程<br/>agy · codex · gemini · claude"]
  CLI <-->|"标准 MCP"| MCP
  MCP <--> DESKTOP
  DESKTOP <--> LOOM
  PLUGINS <--> DESKTOP
```

### 3.1 M7 已落地的脉络推理引擎（4 层架构 + CoALA 认知运行时）

Veloom 的「脉络」已完成 M7 全面落地（详细设计契约见 [docs/proposals/loom-reasoning-engine.md](proposals/loom-reasoning-engine.md)）：

1. **4 层架构 + 侧向无状态算力**：
   - **L4 人类投影层**（`packages/ui/src/components/TodoReviewHubView.tsx`、`LoomWorkbenchV2View.tsx`、`LoomStarMapCanvas.tsx`）：前台 95%「待办」审阅中枢 + 后台 5%「脉络」校准台（Canvas 力导向 2 层星图 + 态势与规则 + 纯净 Markdown 文档，对用户隐藏一切 CoALA 术语）；
   - **L3 CoALA 认知运行时**（`packages/context-loom/src/CoalaRuntime.ts`、`PhaseTools.ts`、`apps/desktop/src/LoomRunner.ts`）：按需组装受限工作记忆，执行两阶段快循环（`Stage 0 0-Token 增量感知 → Stage 1 单源蒸馏防串味 → Stage 2 簇级推理与预演自检`）与慢循环园丁整理，并按 `chat_read / distill / reason / consolidate` 4 阶段严格路由工具集；侧向无差别调用 ACP 官方 CLI 或直连 API；
   - **L2 确定性记忆与护栏内核**（`packages/context-loom/src/Kernel.ts`、`Schema.ts`、`Guardrails.ts`、`MarkdownSections.ts`）：单空间隔离 SQLite + 纯净 Markdown，严格守住 `≤100` 篇、`≤20,000` 字上限、9 条代码级硬护栏、7 类文档变更级联与 8 态行动反影响；
   - **L1 环境与落地层**（`packages/context-loom/src/SenseCollector.ts`、`DispatchRegistry.ts`）：入站内置对话窗口 + 本地文档（跳过音视频）+ 按空间勾选的外部只读插件；出站由厂商中立的 `DispatchRegistry` 统一承接本地空间、通用 MCP 与声明式 `plugin.json` `dispatchActions` CLI（核心/IPC/UI 零厂商硬编码）。
2. **记忆分类与动态星图投影**：
   - 单例 `self` 锚点 + 5 类正交脉络文档（`entity` 人物与组织 / `matter` 事项与项目 / `domain` 领域与知识 / `case` 案例与复盘 / `playbook` 方法与套路）+ 外置 `rules`（`human_authored > ai_learned`）；
   - **行星 ↔ 彗星同源动态投影**：二者来自同一份 `≤100` 篇脉络文档的段落锚点，当前视角采纳即为行星、未采纳即为彗星（附跨星系采纳跳转）。
3. **规则唯一不可改 + 文档改写 3 次碰撞软保护**：
   - 仅 `origin = 'human_authored'` 的 `rules` 对 AI 物理不可改写；
   - 用户直接修订的脉络文档段落进入 3 次证据碰撞软保护（≤3 次新证据冲突保持原文并在推理中明示冲突，>3 次允许 AI 改写；语义层未刷新前自动回退读最新正文防漂移）。
4. **双触发自动运行 + 衍生品分离沉淀**：
   - 除定时快/慢循环外，开启「脉络引用」的对话在静默防抖或切换/退出后自动触发沉淀；对话衍生文件留在项目空间，仅经蒸馏摘要与引用写入对应脉络文档。

---

## 4. 工程目录结构

```text
Veloom/
├── AGENTS.md                                    # 强制工程铁则（单文件 ≤ 950 行 + PascalCase 无 "-" 命名）
├── README.md
├── docs/
│   ├── architecture.md                          # 本架构与边界总纲（唯一真源）
│   ├── TODO.md                                  # 开发待办与下一阶段里程碑清单
│   └── proposals/
│       ├── core-review-dispatch-loop.md         # 核心闭环提案：蒸馏 → 审阅草稿 → 授权插件发布
│       ├── plugin-marketplace-and-light-usage.md# 插件市场（方案 B）与轻量设置版用量统计方案
│       ├── loom-task-list.md                    # 早期脉络任务清单讨论备忘
│       └── media-studio-portals.md              # 图片/视频官方入口设计文档
├── apps/desktop/src/
│   ├── Main.ts                                  # Electron 主进程、IPC、代理/主题/通知、会话与调度入口（按域拆分为 Main*.ts）
│   ├── Preload.ts                               # 安全上下文桥接 API
│   ├── Database.ts                              # SQLite 持久化（项目/会话/消息 FTS/定时任务/多币种用量账本）
│   ├── Scheduler.ts                             # 定时任务调度器（唯一槽位防重入与崩溃恢复）
│   ├── Cron.ts                                  # 严格 Cron 校验与槽位计算（cron-parser）
│   ├── Dingtalk.ts / DingtalkDigest.ts          # 钉钉 dws 分页采集、超大窗口分片与可断点恢复摘要
│   ├── TaskPermissions.ts / ExternalToolPermissions.ts # 定时任务与外部 MCP 分级授权边界
│   ├── ScheduledMcp.ts / ScheduledAcpRelay.ts   # 定时任务受控外部 MCP 中继与 Codex ACP 精确预检守卫
│   ├── ScheduledContext.ts / SkillContext.ts    # 定时任务受控参考文件与私有 Skill 上下文装载
│   ├── ProjectMoves.ts                          # 批量文件移动预检、并发防覆盖与部分失败精确回执
│   ├── WorkspaceTools.ts                        # 直连 API 通道工作区与外部 MCP 工具集
│   ├── TurnEvents.ts                            # ACP / API 统一事件流适配
│   ├── MediaSession.ts                          # 媒体分区、按 webview 来源绑定项目的下载归档与 Range 流式协议
│   ├── OfficePreview.ts / Spreadsheet.ts        # Office 与表格预览
├── packages/
│   ├── shared/src/                              # 共享类型、时间线、版本化安全文件/草稿/状态落盘
│   ├── acp-gateway/src/                         # ACP Client、官方 CLI 探活/诊断、直连 API 与外部 MCP 桥
│   ├── config-store/src/                        # 串行原子配置存储、钥匙串加密、偏好设置与统一插件注册表
│   ├── context-loom/src/                        # 脉络跨进程串行读写、元数据合并、索引重建与待办扫描
│   ├── workspace-mcp/src/                       # Veloom 内置本地 MCP Server（Server.ts + 定时中继 Relay.ts）
│   └── ui/src/                                  # React 19 前端组件与模块化 Theme.css 设计系统
├── plugins/
│   ├── context-loom/                            # 内置插件：脉络（Context Loom）
│   └── connectors/dingtalk/                     # 内置连接器：钉钉（dws）
└── scripts/
    ├── Build.ts                                 # 后端打包脚本
    ├── CheckIronRules.ts                        # 代码铁则自动化校验脚本（npm run check:rules）
    ├── *Regression.test.ts                      # 通过 `npm run test:audit` 运行的回归套件
    └── M0Verify.ts                              # M0 协议验证脚本
```

---

## 5. 已完成里程碑回顾

| 里程碑 | 状态 | 落地内容 |
| :--- | :--- | :--- |
| **M0–M3：协议底座、画布、定时任务与初始脉络** | ✅ 已完成 | 统一 ACP 网关（4 家官方 CLI）+ 直连 API 双通道；Markdown/思维导图/PDF/Word/PPT/表格预览与定点 Diff 修订；Cron 定时任务；多套「脉络」L3/L2/L1 与钉钉 `dws` 游标采集 |
| **M4：代码审计加固（第一轮 15 项回归）** | ✅ 已完成 | 乐观锁原子保存、防 symlink 逃逸、草稿分文件版本化、`BEGIN IMMEDIATE` 重试事务、定时任务最小权限与崩溃恢复、配置串行原子落盘与钥匙串加密（`scripts/audit-regression.test.ts` 15/15 通过） |
| **M5：图片/视频原生官方入口 + 五模块深化 + 统一插件** | ✅ 已完成 | 左栏「图片」（Google + Codex）与「视频」（Google）无地址栏保活入口与自动归档；空间排序/网格/批量移动/一键蒸馏；脉络总览/标签/待办扫描/6 模板 AI 驱动；Skill + MCP + 本机 CLI 统一为插件体系 |
| **M6：视觉对齐 `evercalc-next` + P0 设置 + 官方 CLI 统计底座** | ✅ 已完成 | 全套中性微蓝灰明暗双主题、超椭圆圆角、胶囊工具栏、居中 28px 弹层设置；3 态主题、正文字号/代码字号、发送键、默认引擎/模型、系统/手动/直连代理、CLI 路径与测试、托盘/通知/细粒度权限；100% 合规官方 CLI 探测与 SQLite 用量账本 |
| **M6.5：第二轮全链路集成审计加固（49 项全绿）** | ✅ 已完成 | 用量流式采集与多币种累计差值核算、直连/定时外部 MCP 严格中继授权与 ACP 预检守卫、脉络跨进程并发锁与元数据无损保存、钉钉分页与断点可恢复分片摘要、批量移动原子预检与 CLI 插件防碰撞、媒体下载按来源 webview 精确绑定项目（`npm run test:audit` 49/49 + 3 套 Electron E2E 全绿） |
| **M7：脉络推理引擎与前台「待办」闭环（M7-1 ~ M7.5 全绿）** | ✅ 已完成 | 单空间隔离 SQLite(v2)+纯净 Markdown 确定性内核（≤100 篇/≤20,000 字、5 类角色+`self`+`rules`、9 条硬护栏、3 次碰撞软保护、7 变更级联与全状态反影响）；L1 增量感知（跳过音视频）与 4 阶段工具路由；L3 CoALA 快/慢循环与对话后自动沉淀；厂商中立 `DispatchRegistry`（本地 `write_file`/`patch_file`/MCP/声明式 CLI）与 `window.veloom.loom2` IPC；前台「待办」4 类动作闭环（轻量草稿+局部修订 Diff 联动空间 / 重交付执行方案经右下角弹窗后台托管执行→产出物快照捕获→空间预览返工→验收并可选生成通知草稿）+ 后台「脉络」Canvas 2 层动态星图与纯净文档工作台 |
| **M8：导航瘦身、轻量用量统计与统一插件市场** | ✅ 已完成 | 左侧「插件」宽屏市场工作台（Official MCP Registry / Codex / Antigravity / 自定义源）、跨引擎桥接标注、原地主按钮登录闭环、设置内轻量用量统计 |

插件市场与设置内用量的已实现范围，以及 M7 核心闭环的开发计划，见 [开发待办](TODO.md)。
