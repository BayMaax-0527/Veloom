# Veloom 架构与产品边界总纲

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
| **脉络（Context Loom）** | 认知大脑 / 神经内核（核心） | **双层神经架构**：底层以本地 SQLite 强类型语义图谱（`evidence_records` + `loom_nodes` + `loom_edges`）为唯一真源，在确定性规则内自动维护演化/先后/归属/主次/因果/口径 6 类关系；上层投影为开放可读的 Markdown（L3/L2/L1）与交互式关系图谱视图（不追求 Obsidian 格式兼容，仅借鉴关系图谱可视化体验） |
| **定期巡检与蒸馏** | 后台引擎（核心） | 基于 Cron 与游标增量巡检授权插件及本地资产变动，低噪音蒸馏更新脉络神经网，自动消警已解决事项 |
| **审阅与预制草稿中枢** | 核心交付面（规划 P0） | 基于脉络精准子图编译待拍板决策、待办提醒与预制草稿（附原件依据），支持就地微调并一键授权通过原途径插件发回；通过“改稿 Diff 反向蒸馏”持续学准用户预期 |
| **空间（文档 / 文件 / 导图）** | 原料库与本地落地点 | 本地项目资产管理、高保真预览（MD/导图/PDF/Word/PPT/表格）与定点唤起 AI Diff 修订 |
| **插件（Skill + MCP + CLI）** | 感官与手脚 | **入站**做只读巡检采集，**出站**在用户授权后回发原途径；统一抽象 Skill 集群、MCP 服务与本机 CLI，按引擎自动桥接与过滤 |
| **对话（Chat）** | 深度协作入口 | 多引擎流式对话、追问改稿与临时任务，同时作为脉络蒸馏原料 |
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

### 3.1 脉络神经内核（Loom Neural Graph Kernel）设计原则

Veloom 的「脉络」不是静态笔记文件夹，也不是依赖人工手写双向链接的 Obsidian 替代品，而是**面向个人工作代理的 AI 原生语义神经网络**（详见提案 [core-review-dispatch-loop.md](proposals/core-review-dispatch-loop.md)）：

1. **双层分离：SQLite 图谱为机器真源，Markdown 与图谱视图为人类投影**：
   - 底层在本地 Node 24 `node:sqlite` 维护强类型语义图（`evidence_records`、`loom_nodes`、`loom_edges`、`user_preference_rules`），负责并发安全、单调时间序保护、毫秒级子图检索与精确溯源；
   - 上层实时投影为开放可读的 Markdown（L3 总纲 / L2 索引 / L1 专题）与**局部 1–2 跳关系图谱**，供用户随时检查、删改与锁定（`human_locked`）。
2. **6 类强类型核心关系原语（AI 在确定性规则护栏内自动推断与维护）**：
   - **演化**：`supersedes`（新决定覆盖旧方案）、`refines`（补充细化）、`contradicts`（未裁决冲突口径）；
   - **先后**：`precedes` / `follows`（严格锚定事件发生时间 `event_at`，而非采集时间 `captured_at`）；
   - **归属**：`owned_by`、`decided_by`、`involves`（绑定确定账号/实体，禁止单凭同名文本盲猜）；
   - **主次**：`parent_of` / `part_of` + 动态权重（`salience_score`、紧迫度与时效衰减）；
   - **因果与依赖**：`causes`、`blocks`、`depends_on`；
   - **口径与约束**：`governed_by`（针对不同沟通对象/场景的表达风格、汇报结构与对外红线）。
3. **代码级确定性护栏（杜绝 AI 幻觉污染脉络）**：
   - **无证据不立论**：新增事实节点与关系边必须绑定 `evidence_id`；低置信度仅存为假设态，不直接驱动草稿；
   - **时间单调保护**：旧 `event_at` 记录不得覆盖更新日期的生效决策；
   - **归属准入保护**：仅本人明确负责或需本人拍板项生成待办/决策卡，其余静默归档；
   - **冲突强制升级**：存在未解 `contradicts` 边时禁止擅自选边站队起草，强制推送决策卡交由用户裁决；
   - **人工锁最高优先级**：用户手工纠偏并锁定的节点与口径，AI 不得静默推翻。
4. **子图编译式草稿 + 改稿 Diff 反向蒸馏飞轮**：
   - 预制草稿前由代码精确抽取 4 块子图（最新生效事实、因果阻塞链、收件人权责画像、命中口径红线），告别粗暴全量塞文档；
   - 每次用户微调草稿并点击授权发送后，系统对比「AI 预制稿 vs 用户最终发送稿」的 Diff，反向提炼可复用的风格与边界规则写回 `governed_by`，形成**越用越像你、越用越准**的自学习闭环。

---

## 4. 工程目录结构

```text
Veloom/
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
│   ├── main.ts                                  # Electron 主进程、IPC、代理/主题/通知、会话与调度入口
│   ├── preload.ts                               # 安全上下文桥接 API
│   ├── database.ts                              # SQLite 持久化（项目/会话/消息 FTS/定时任务/多币种用量账本）
│   ├── scheduler.ts                             # 定时任务调度器（唯一槽位防重入与崩溃恢复）
│   ├── cron.ts                                  # 严格 Cron 校验与槽位计算（cron-parser）
│   ├── dingtalk.ts / dingtalk-digest.ts         # 钉钉 dws 分页采集、超大窗口分片与可断点恢复摘要
│   ├── task-permissions.ts / external-tool-permissions.ts # 定时任务与外部 MCP 分级授权边界
│   ├── scheduled-mcp.ts / scheduled-acp-relay.ts # 定时任务受控外部 MCP 中继与 Codex ACP 精确预检守卫
│   ├── scheduled-context.ts / skill-context.ts  # 定时任务受控参考文件与私有 Skill 上下文装载
│   ├── project-moves.ts                         # 批量文件移动预检、并发防覆盖与部分失败精确回执
│   ├── workspace-tools.ts                       # 直连 API 通道工作区与外部 MCP 工具集
│   ├── turn-events.ts                           # ACP / API 统一事件流适配
│   ├── media-session.ts                         # 媒体分区、按 webview 来源绑定项目的下载归档与 Range 流式协议
│   ├── office-preview.ts / spreadsheet.ts       # Office 与表格预览
├── packages/
│   ├── shared/src/                              # 共享类型、时间线、版本化安全文件/草稿/状态落盘
│   ├── acp-gateway/src/                         # ACP Client、官方 CLI 探活/诊断、直连 API 与外部 MCP 桥
│   ├── config-store/src/                        # 串行原子配置存储、钥匙串加密、偏好设置与统一插件注册表
│   ├── context-loom/src/                        # 脉络跨进程串行读写、元数据合并、索引重建与待办扫描
│   ├── workspace-mcp/src/                       # Veloom 内置本地 MCP Server（server.ts + 定时中继 relay.ts）
│   └── ui/src/                                  # React 19 前端组件与 theme.css 设计系统
├── plugins/
│   ├── context-loom/                            # 内置插件：脉络（Context Loom）
│   └── connectors/dingtalk/                     # 内置连接器：钉钉（dws）
└── scripts/
    ├── build.ts                                 # 后端打包脚本
    ├── *-regression.test.ts                     # 8 套共 49 项自动化回归测试套件（`npm run test:audit` 全绿）
    └── m0-verify.ts                             # M0 协议验证脚本
```

---

## 5. 已完成里程碑回顾（当前基线：`audit/project-review @ 5ea5af7`）

| 里程碑 | 状态 | 落地内容 |
| :--- | :--- | :--- |
| **M0–M3：协议底座、画布、定时任务与初始脉络** | ✅ 已完成 | 统一 ACP 网关（4 家官方 CLI）+ 直连 API 双通道；Markdown/思维导图/PDF/Word/PPT/表格预览与定点 Diff 修订；Cron 定时任务；多套「脉络」L3/L2/L1 与钉钉 `dws` 游标采集 |
| **M4：代码审计加固（第一轮 15 项回归）** | ✅ 已完成 | 乐观锁原子保存、防 symlink 逃逸、草稿分文件版本化、`BEGIN IMMEDIATE` 重试事务、定时任务最小权限与崩溃恢复、配置串行原子落盘与钥匙串加密（`scripts/audit-regression.test.ts` 15/15 通过） |
| **M5：图片/视频原生官方入口 + 五模块深化 + 统一插件** | ✅ 已完成 | 左栏「图片」（Google + Codex）与「视频」（Google）无地址栏保活入口与自动归档；空间排序/网格/批量移动/一键蒸馏；脉络总览/标签/待办扫描/6 模板 AI 驱动；Skill + MCP + 本机 CLI 统一为插件体系 |
| **M6：视觉对齐 `evercalc-next` + P0 设置 + 官方 CLI 统计底座** | ✅ 已完成 | 全套中性微蓝灰明暗双主题、超椭圆圆角、胶囊工具栏、居中 28px 弹层设置；3 态主题、正文字号/代码字号、发送键、默认引擎/模型、系统/手动/直连代理、CLI 路径与测试、托盘/通知/细粒度权限；100% 合规官方 CLI 探测与 SQLite 用量账本 |
| **M6.5：第二轮全链路集成审计加固（49 项全绿）** | ✅ 已完成 | 用量流式采集与多币种累计差值核算、直连/定时外部 MCP 严格中继授权与 ACP 预检守卫、脉络跨进程并发锁与元数据无损保存、钉钉分页与断点可恢复分片摘要、批量移动原子预检与 CLI 插件防碰撞、媒体下载按来源 webview 精确绑定项目（`npm run test:audit` 49/49 + 3 套 Electron E2E 全绿） |

下一阶段（**M7 核心闭环与脉络神经内核**、**M8 导航瘦身与统一插件市场**）的详细任务与优先级请见 **[docs/TODO.md](TODO.md)**。
