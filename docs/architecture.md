# Veloom 架构与技术路线

> **Veloom**（`Vela` 借风 + `Loom` 编织）：面向通用知识工作的本地优先桌面 Agent 工作台。  
> 核心理念：**模型厂商卷底层 CLI 引擎，Veloom 做属于用户自己的中立工作台、协同画布与可插拔记忆生态。**

---

## 1. 产品定位与非目标

### 核心目标
1. **中立多引擎（ACP-First）**：通过标准 Agent Client Protocol（ACP）统一驱动御三家官方未修改 CLI——**Antigravity (`agy`) / Gemini CLI (`gemini`) / Claude Code (`claude`) / Codex (`codex`)**，零 OAuth 抓取、完全合规。
2. **定点唤起 AI 协同画布**：不做重型手动 Office 编辑器，专注 **「高保真预览 + 指定位置（划词/选段/选分支/框选页区/选表格区域）直接唤起 AI 改写 + Diff 对比采纳」**。
3. **开放本地优先**：项目即用户本地文件夹，成果就是标准 `.md` / `.docx` / `.xlsx` / `.pptx` / `.pdf` / 脑图文件；会话、轨迹、索引存在独立本地 SQLite 中，换底层模型不断档。
4. **插件化扩展生态**：非普适能力（如「脉络」个人三层记忆、钉钉/飞书/企微/Google/Teams 办公端口连接器）全部以**随包内置可选插件**形态提供，默认关闭、一键启用，保持内核极简轻盈。

### 明确非目标（V1 阶段不做）
- 不做账号登录、会员许可与商业化支付体系（纯本地开箱即用）。
- 不做内置重型数据清洗引擎、专用表格计算引擎或完整手动 Office 编辑器。
- **不做重型“计划编排器”和“事件驱动触发器”**（原 `evercalc-next` 中的 `PlanWorkbench`、文件/事件触发规则一律退役，统一改由「定时任务 + 可选增量上下文挂载」承接）。
- 不做团队多人实时协同（先赢得单人高频工作流）。
- 不强依赖 DeepSeek Harness（DSH）的聊天/Loop 运行时，避免上游强耦合。

---

## 2. 技术选型（100% TypeScript 单语言全栈）

| 层面 | 选型 | 说明 |
| :--- | :--- | :--- |
| **编程语言** | **100% TypeScript（ESM）** | 主进程、Preload、ACP 网关、本地 MCP Server、UI、构建与验证脚本统一 `.ts`/`.tsx`，零 `.mjs`/`.cjs`/Python/Rust 混写 |
| **桌面运行时** | **Electron + 内置 Node 24** | 直接使用 Node 24 原生 `node:sqlite`（零 C++ 原生编译依赖）与 Electron 原生 `safeStorage` 加密存储 |
| **前端界面** | **React 19 + Vite + Radix UI + CSS Variables + Lucide** | 极简素雅明暗双主题，零 Ant Design、零 DSH UI 运行时 |
| **开放协议栈** | **ACP + MCP (+ MCP Apps) + Agent Skills (`SKILL.md`) + `plugin.json`** | 全面对齐行业通用标准，零私有运行时锁定 |
| **预览与画布** | `@xyflow/react`（脑图）、`pdfjs-dist`（PDF）、`exceljs`（Excel）、Markdown 渲染 | Word/PPT 转 PDF 预览作为独立可选模块复用现成预编译 `libreoffice-kit`，不维护独立 Python 环境 |

---

## 3. 总体架构

```mermaid
flowchart TB
  UI["表现层 (packages/ui)<br/>React 19 + TypeScript + Radix UI + CSS Variables + Lucide<br/>极简三栏壳 · 原生 ACP 对话流与白话审批 · 文档/脑图/Office 预览与定点锚点"]
  DESKTOP["桌面主进程 (apps/desktop)<br/>Electron 内置 Node · 窗口/托盘/通知 · 项目目录授权 · SQLite 会话与资产库 · 本地加密存储"]
  ACP["统一 ACP 引擎网关 (packages/acp-gateway)<br/>标准 JSON-RPC 2.0 over stdio · 御三家 CLI 注册/探活 · 多会话生命周期 · 统一事件流"]
  MCP["内置本地 MCP Server (packages/workspace-mcp)<br/>画布状态与定点选区 · 文档/脑图修订草稿 · Office 渲染重算 · 插件工具桥接"]
  PLUGINS["可插拔扩展层 (plugins/)<br/>脉络插件 (Context Loom) · 办公端口连接器 (钉钉/企微/飞书/Google/Teams)"]

  UI <-->|"Preload IPC"| DESKTOP
  DESKTOP <-->|"统一会话事件流"| ACP
  ACP <-->|"标准 ACP (stdio)"| CLI["外部官方 CLI 进程<br/>agy acp · gemini --acp · claude-agent-acp · codex-acp"]
  CLI <-->|"标准 MCP (反向赋能)"| MCP
  MCP <--> DESKTOP
  PLUGINS <-->|"Veloom Plugin Contract"| DESKTOP
  PLUGINS -.->|"注册工具/上下文/定时源"| MCP
```

---

## 3. 核心模块职责边界

### 3.1 桌面主进程（`apps/desktop`）
直接按需平移 `/Users/baymax/HES/evercalc-next/src/desktop/` 中与 DSH 无关的成熟基建（23/24 文件零 DSH 依赖）：
- Electron 窗口生命周期、macOS/Windows 一体式顶栏与原生窗口控件；
- 系统安全存储（`safeStorage` 加密凭据，不落明文）；
- 项目文件夹绑定、目录校验与重新关联、托盘保活与系统通知；
- SQLite 持久化层：项目清单、会话与消息树、工具执行记录、草稿与版本快照；
- 打包与安装链（内置 Electron Node，零外部 Node 运行时依赖）。

### 3.2 统一 ACP 引擎网关（`packages/acp-gateway`）
屏蔽不同厂商 CLI 的启动参数与状态差异，对上层暴露唯一标准的 **Veloom 会话协议**：

| Provider ID | 默认命令 / 适配器 | 接入类型 | 状态说明 |
| :--- | :--- | :--- | :--- |
| `antigravity` | `agy acp` | 原生 ACP | Google Antigravity CLI，原生 stdio ACP |
| `gemini` | `gemini --acp` | 原生 ACP | Google Gemini CLI，原生 stdio ACP |
| `claude` | `@agentclientprotocol/claude-agent-acp` | 官方 ACP 适配器 | 封装官方 Claude Agent SDK |
| `codex` | `codex-acp`（`@agentclientprotocol/codex-acp`） | 官方 ACP 适配器 | 适配本地 `codex` CLI / OpenAI Codex |

统一能力：
- **自动探活**：检测本机命令是否存在、版本信息与登录状态；
- **会话生命周期**：`initialize` → `session/new`（挂载 Veloom 本地 MCP）→ `session/prompt`（流式消费 `session/update`）→ `session/cancel` → 优雅释放子进程；
- **白话权限审批**：拦截 `session/request_permission`，转换为普通用户可理解的审批卡片（读/写目录、运行命令、调用外部连接器）；
- **跨模型接力**：历史记录由 Veloom SQLite 持有，同项目切换 CLI 时自动携带项目摘要与最近上下文交接。

### 3.3 内置本地 MCP Server（`packages/workspace-mcp`）
在每次 ACP `session/new` 时作为本地 MCP Server 自动挂载给外部 CLI，使任意模型 CLI 立刻具备操作 Veloom 工作台的能力：
- `canvas_get_active`：读取当前打开的文档/脑图/Office 文件及用户**精准选区/锚点**；
- `canvas_propose_edit`：向文档或脑图提交**可预览、逐项采纳的修订草稿**（不直接粗暴覆盖）；
- `office_render_preview`：复用可选的预编译 `libreoffice-kit` 模块，为所有 CLI 提供统一的 Word/PPT 转 PDF 视觉校验（不维护独立 Python 运行时）；
- `plugin_bridge`：将用户已启用插件（如「脉络」三层记忆、外部办公连接器）提供的只读/写入工具统一注册到同一 MCP 命名空间。

### 3.4 「定点唤起 AI」协同画布（`packages/ui` + `packages/office-runtime`）
不做复杂手动编辑器，四类载体共享统一的 **Anchor → Inline Prompt → Diff Preview → Accept** 交互模型：
- **Markdown 文档**：阅读态为主，划词/选段就地唤起 AI，行级 Diff 逐条采纳（平移精简 `evercalc-next` 文档工作台）；
- **思维导图**：平移 `evercalc-next` 的 `mind-map/`（`@xyflow/react` + `@dagrejs/dagre`），节点可挂网页/文件/图片，选中节点或分支直接交给 AI 展开/重构并逐项采纳；**同时作为定时任务的“可视化执行剧本（Playbook）”**。
- **Word / PPT / PDF**：复用 `vendor/libreoffice-kit` + `pdfjs-dist` 高保真渲染预览，支持按页码、段落或矩形区域框选打锚点，交给 CLI 修改源文件后自动重渲染前后对照；
- **Excel**：复用 `exceljs` 做轻量只读预览，支持按 `Sheet + 行列区域` 选区直接指令 AI 修改或重算公式。

### 3.5 极简定时任务（取消计划编排与事件驱动）
放弃复杂的低代码计划编排器和事件驱动触发机制，一条定时任务拆成「最小必填项 + 可选增量挂载」：
- **最小必填配置**：触发时间（Cron/周期）+ 选定引擎（Antigravity / Codex / Claude / Gemini）+ 任务指令（自然语言 Prompt）；
- **可选增量配置（按需附带，均非必填）**：
  - **思维导图**：当任务包含多步骤流程或节点级资料引用时附带，AI 按脑图分支逐步执行；
  - **项目内文档**：附带 `.md`、Office 等文件作为模板、参考底稿或目标文档；
  - **项目外文件 / 目录**：经用户显式选择的项目外参考文件或输出目录（通过 ACP `additionalDirectories` 与受控引用传入）；
- **执行与交付**：到点后由主进程调度器唤醒指定 ACP CLI，按所附增量配置传入上下文，执行完成后记录运行日志并推送交付通知（不再做文件/事件监听触发）。

### 3.6 标准插件与 MCP 生态（零 DSH 运行时，全面拥抱开放标准）

Veloom 坚持**纯原生轻量路线（不引入 DSH Cordis 运行时）**，但把开放标准的 **MCP、Agent Skills 与 Plugin 打包规范**做扎实，直接复用全行业开放生态：

| 开放标准层 | 协议 / 规范 | 在 Veloom 中的角色 |
| :--- | :--- | :--- |
| **引擎接入** | **ACP**（Agent Client Protocol） | 统一驱动 Antigravity / Gemini / Claude / Codex 官方 CLI |
| **工具与数据** | **MCP**（`mcp.json`）+ **MCP Apps**（交互式 UI 扩展） | 接入标准本地/远程 MCP Server，按项目或全局开关并透传给当前 ACP CLI；支持渲染 MCP Apps 交互视图 |
| **工作流技能** | **Agent Skills**（`agentskills.io` / `SKILL.md`） | 兼容标准 `SKILL.md` + `scripts/` + `references/` 目录（天然兼容本机 `~/.agents/skills/` 如钉钉技能套件） |
| **插件封装** | **Agent Plugins**（`plugin.json`） | 将 `skills/` + `mcp.json` + 可选配置打包成标准插件目录，支持一键启用/禁用、导入安装与卸载 |

#### 插件的两类形态（共用同一套标准契约）
1. **随包内置可选模块（Bundled Optional Plugins）**：随安装包自带、默认关闭、用户可在设置中一键开启（无需下载安装），例如：
   - **脉络（`plugins/context-loom`）**：个人三层长期记忆插件，**所有文件存放在用户自选的开放本地目录**（默认 `~/Documents/VeloomLoom`），纯 Markdown，用户随时可用任意工具查看、编辑或同步到 iCloud/钉盘。
     - **L3 总纲层 (`SUMMARY.md`)**：1–2 页高密度个人画像总纲（职责盘子、核心原则、决策偏好、沟通分寸、当前主线），开启后每次会话轻量自动注入；
     - **L2 索引层 (`INDEX.md`)**：50–100 份专题脉络目录（标题、标签、摘要、更新时间），供 CLI 精准路由；
     - **L1 专题层 (`notes/*.md`)**：50–100 份持续更新、合并、去重的专题脉络文档，由 AI 定期归并维护且变更可审阅回滚。
     - **精细化调用链**：`SUMMARY.md（先验总纲）→ INDEX.md（按需索引）→ 精准读取 1–3 份 notes/*.md（事实与口径）→ 做出贴合用户本人的判断与决策`。
   - **外部办公端口连接器（`plugins/connectors/*`）**：首期内置钉钉连接器（基于本机 `dws` CLI + 标准 Skill），后续按需扩展企微、飞书、Google Workspace、Microsoft Teams，配合极简定时任务实现增量跟进与「脉络」自动沉淀。
2. **外部标准插件与 MCP 管理**：在设置页提供干净的标准 **MCP Server 管理（stdio / HTTP 增删改、启停、连通性测试）** 与 **标准插件 / Skill 目录管理（安装、启停、卸载）**，对用户隐藏底层 JSON 繁琐细节，同时保持 100% 标准兼容。

---

## 4. 工程目录规划

```text
Veloom/
├── docs/
│   └── architecture.md        # 本架构总纲（唯一真源）
├── apps/
│   └── desktop/               # Electron 主进程、Preload IPC、SQLite 与双端打包
├── packages/
│   ├── acp-gateway/           # 统一 ACP Client、御三家注册表与会话生命周期管理
│   ├── context-loom/          # 「脉络」三层开放 Markdown 本地记忆引擎（L1/L2/L3）
│   ├── workspace-mcp/         # Veloom 内置本地 MCP Server（画布/选区/Diff/脉络桥接）
│   └── ui/                    # React 19 + Radix + CSS Variables 桌面端界面与画布
├── plugins/
│   ├── context-loom/          # 官方随包内置插件：脉络（开放本地目录 L1/L2/L3）
│   └── connectors/            # 官方随包内置插件：钉钉 dws / 企微 / 飞书 / Google / Teams
└── scripts/                   # M0 验证脚本、构建与打包脚本
```

---

## 5. 分阶段开发路线图

| 阶段 | 周期参考 | 核心目标与验收标准 |
| :--- | :--- | :--- |
| **M0：ACP + MCP 协议验证** | ✅ 已完成 | 已真机跑通统一 ACP Client 驱动本机 `agy acp` 与 `codex-acp` 双引擎，验证流式输出、思考、权限审批及反向调用 Veloom 本地 MCP 读写选区与回写草稿 |
| **M1：极简新壳 + 御三家切换 + 全流式时间线** | ✅ 已完成 | 1:1 复刻极简黑白外壳与左栏分组编排/搜索；底部右下角集成 `选供应商 → 选模型 → 选思考强度`；完整兼容各家 ACP 交错流式风格与实时进度 |
| **M2：定点协同画布 + 极简定时任务** | ✅ 已完成 | 落地 Markdown 阅读/源码视图、ReactFlow+Dagre 思维导图（分支锚点与一键新建）、Excel/CSV 选区预览、MCP `veloom_propose_edit` Diff 对比采纳闭环，以及支持可选挂载脑图/项目文档/项目外目录的纯 TS Cron 定时任务 |
| **M3：内置可选插件（脉络 + 办公端口）** | ✅ 已完成 | 落地随包内置可选开关与动态导航联动；上线「脉络」（开放本地目录 L1/L2/L3、自动会话先验注入、5 个 MCP 读写工具与三层阅读/编辑工作台）+ 首个「钉钉连接器（dws）」实时探活与一键定时增量整理模板 |

---

## 6. 待讨论功能提案

- [从「脉络」提取任务清单 + AI 一键执行](proposals/loom-task-list.md)（构思中，暂未开发）
