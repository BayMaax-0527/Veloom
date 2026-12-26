# Veloom Intelligent UI（Veloom Surface）架构与落地方案

> **已归档（Archived · 2026-12-26）**：本文为 Veloom Surface（原 Intelligent UI 调研与四阶段设计提案）的历史设计档案。核心能力已于 `v0.1.0-alpha.2`–`v0.2.0-alpha.1` 陆续落地，当前产品现状请以 [架构总纲](../architecture.md)、[开发待办与路线清单](../TODO.md) 及 [CHANGELOG](../../CHANGELOG.md) 为准。文中涉及 `Claude Code` 的历史调研提及已由仓库策略 [BlockedProviders.ts](../../packages/shared/src/BlockedProviders.ts) 全面废止，不再支持或接入。

**文档定位与基线**　本文为 Veloom 引入对话内嵌交互式界面（Intelligent UI）的架构总纲与工程设计文档，基于 2026 年 12 月 20 日仓库现状编写，与 [工程约定与铁则](../../AGENTS.md)、[工程架构](../architecture.md)、[Loomi 与常规对话共享执行方案](../LoomiAgentArchitecture.md) 及 [前端规范](../FrontendConventions.md) 配合阅读。除明确标注为现状或已验证路径的内容外，其余均为目标设计。

**核心结论**　不照搬 ChatGPT 的 DIL（Worker Reconciler），也不引入强绑定云端纠错或带默认遥测的外部 DSL；采用 **`@json-render/core` + `@json-render/react`（收口在 `@veloom/shared` 薄适配层之后）作为声明式引擎底座 + 复用 `HtmlPreviewCsp.ts` 的 `VeloomAppBlock` 作为离线沙箱逃生舱**，将现有 **18 类 Airy Modern 图表** 与 **Loomi 业务卡片** 统一收编为同一套 **`VeloomSurface` 组件目录**中的一等公民。

**阅读入口**　[1. 调研结论与选型](#1-调研结论与技术路线终审) · [2. 现状盘点与代码卡点](#2-veloom-现状盘点与已确认卡点) · [3. 三层统一架构](#3-总体架构veloom-surface-三层统一模型) · [4. 声明式引擎与目录](#4-声明式引擎与-zod-4-组件目录layer-1--layer-2) · [5. 逃生舱与安全模型](#5-内联沙箱逃生舱-veloomappblocklayer-3) · [6. 动作桥与状态闭环](#6-统一动作桥状态持久化与模型反向感知) · [7. 模型侧引导](#7-模型侧引导与多引擎一致策略) · [8. 门禁合规](#8-工程门禁与安全合规清单) · [9. 分阶段落地与验收](#9-四阶段实施路径与验收矩阵)

## 1. 调研结论与技术路线终审

### 1.1 ChatGPT Intelligent UI 实现精要与已知短板

OpenAI 于 2026 年 10 月随 GPT-6 上线 Intelligent UI，并于 2026 年 12 月 18 日公开架构说明（未开源本体；Codex Desktop 仍在社区特性请求阶段 `openai/codex#56065`）。其核心思路是**“声明式原生组件目录为主 + 沙箱 HTML 作为逃生舱”**：

1. **输出格式（DIL）**：Markdown 正文 + 受限 JSX 原语标签（约 70 个组件，使用设计 Token）+ `{@body const [x, setX] = DIL.useState(...)}` 本地状态与 `{#if}`/`{#each}` 控制流。
2. **服务端流式重编译**：每 ~290ms 全量重编译，自动闭合未写完标签、按 Schema 剔除非法 props、抽离静态文本至 `constants` 表、为 `useState` 注入稳定 `key`、生成 `fallbackMarkdown`。
3. **沙箱 Worker + 原生渲染分离**：编译产物在 `sandbox="allow-scripts"` + `default-src 'none'` 的隐藏 iframe/Web Worker 中跑轻量 React-like Reconciler，只产出平台无关的 UI 操作指令（`CREATE`/`SET`/`PLACE`），主页面用自家设计系统原生渲染，交互全程 0 次模型调用。
4. **AppBlock 逃生舱**：目录覆盖不到的重交互（如 Web Audio、3D、小游戏）走独立沙箱 iframe，由宿主注入基础排版、主题 CSS 变量和自适应高度。

同时，社区实测暴露出 ChatGPT 方案的三个明显短板：**刷新页面后用户交互状态重置**、**模型无法感知用户在 UI 中调完的状态值（仅靠按钮硬拼 `issueNewTurn` 文本）**、**每次追问都重绘整张界面**。Veloom 作为本地桌面端有天然条件补齐这三点。

### 1.2 Veloom 的五条刚性约束

1. **三引擎并存，不能劫持底层流协议**：Veloom 同时驱动 Direct API、ACP CLI（`codex-acp` / Claude Code / Gemini CLI）和 Loomi（`LiteStateHost`）。ACP CLI 只输出标准 Markdown 流、调用 stdio MCP 并读取 `SKILL.md`，因此交互式 UI 协议**必须能通过标准 Markdown Fenced Block 传输**。
2. **现成技术栈精准对齐**：仓库根目录 `package.json` 已采用 **React 19.2 + Zod 4.0 + Vite 8.4 + Electron 44 + AGPL-3.0**，内置 `@radix-ui/react-dialog/switch/tabs`、`lucide-react`、`mdast-util-mdx-jsx`、`@modelcontextprotocol/sdk`。
3. **体积、供应链与 CSS `@layer` 门禁**：`scripts/CheckBundleBudget.ts` 限制前端 JS+CSS 总资产 ≤ 14 MiB、单 JS chunk ≤ 2 MiB、单 CSS chunk ≤ 850 KiB，且强制校验 CSS 顶部声明 `@layer tokens, base, vendor, components, themes, overrides;`；`scripts/CheckSupplyChain.ts` 审查依赖锁文件与开源许可。
4. **Host-Owned Airy Modern 视觉铁律**：`scripts/CheckVisualRules.ts` 禁止裸写 `#hex`/`rgba()`、禁止组件级 `[data-theme=...]` 补丁、禁止幽灵变量，强制三层 Token 单一真源与 39 项 WCAG AA 对比度。引入的 UI 引擎不得携带第三方皮肤。
5. **代码工程铁则**：单文件 ≤ 950 行、文件名严禁 `-` 且强制 PascalCase、禁止新增中文启发式正则（`CheckRegexBaseline.ts`）、单向依赖矩阵（`CheckArchRules.ts`）。

### 1.3 四条候选技术路线终审

| 候选路线 | 协议与运行时 | 优势 | 相对 Veloom 的硬伤 | 结论 |
|---|---|---|---|---|
| **A. 仿 ChatGPT DIL** | Markdown + JSX + JS，编译器 + Worker Reconciler | 表达力与原生质感平衡最佳 | 依赖 GPT-6 后训练判断力与 290ms 服务端重编译；多模型/ACP CLI 写 JS-in-JSX 出错率高；Worker 跨线程 diff 维护成本重 | **淘汰** |
| **B. CopilotKit (`OpenIntelligentUI`)** | AG-UI SSE 流协议 + Controlled 组件 + iframe | 原生组件与自由 HTML 双轨清晰 | 强绑定 SaaS 后端流协议与重运行时，无法兼容本地 ACP CLI 和 `LiteStateHost` | **淘汰** |
| **C. OpenUI (`@openuidev/lang-core`)** | OpenUI Lang 1.0 位置参数 DSL + `$var`/`@fn` | 紧凑行式语法（较 JSON 最高省 67% Token）、MIT、零 `eval` | 位置参数 DSL 偏离模型预训练分布（完整 Prompt ~8k tokens，Demo 依赖 Cloud Gateway 自动纠错）；默认带 `postinstall` 遥测；1.3.0 仍处早期演进期 | **仅借鉴状态表达式思路，不直接依赖** |
| **D. `@json-render/core` + `@json-render/react`（薄适配层）+ `VeloomAppBlock`** | 扁平 `root + elements` 图（JSONL / YAML 流式）+ `$state` + `@json-render/directives` + 原生 React 映射 | **原生匹配 React 19 + Zod 4**、Apache-2.0（兼容 AGPL-3.0）、零遥测、零 `eval`/Worker；100% 渲染 Veloom 自家组件，零侵入 `@layer`；支持 YAML 省 Token 与 MCP 生态 | 引入少量外部包，需过 `check:supply-chain` 与 `check:bundle` 并通过薄适配层隔离版本演进 | **最优解（采用）** |

> **演进保险**：通过 `packages/shared/src/surface/SurfaceProtocol.ts` 对 `@json-render/core` 做单点封装，仓库其余模块严禁直接 `import "@json-render/*"`。若未来需要 0 第三方运行时依赖，可在不改动任何组件与业务代码的前提下将核心解释器替换为自研实现。

## 2. Veloom 现状盘点与已确认卡点

逐文件核查当前代码库后，现有对话内可交互内容被割裂在三条独立管线中：

| 管线 | 现有核心文件 | 当前能力 | 现状局限 / 已确认卡点 |
|---|---|---|---|
| **常规对话 Markdown** | `packages/ui/src/components/MarkdownView.tsx`<br>`packages/ui/src/components/MessageTimeline.tsx` | `mdast` + `mdast-util-mdx-jsx` 解析；拦截 `veloom-chart` / `evercalc-content` 渲染为内联卡片；`html`/`svg` 提供“右栏预览”按钮 | `html`/`svg` 无法在对话流中直接内联交互；缺少通用声明式交互卡片协议与统一动作桥 |
| **18 类数据图表** | `packages/shared/src/ChartEngine.ts`（构建产物 `ChartEngine.js`）<br>`packages/ui/src/components/charts/VeloomChartCard.tsx`<br>`plugins/templates/charts/` | 18 类 Airy Modern 图表、Oklab 16 色确定性分配、流式骨架、Tooltip、数据表切换、SVG/2x PNG 导出、热点追问 `onAskAiAboutHotspot`、`.vchart` 画布、Word/PPT 栅格化 | 仅支持静态数据展示，无法与滑块/下拉框等参数控件实时联动重绘 |
| **Loomi 业务卡片** | `packages/ui/src/components/ProactiveAgentView.tsx`<br>`packages/ui/src/components/LoomiCards.tsx`<br>`packages/ui/src/components/LoomiRichCards.tsx`<br>`packages/shared/src/LoomLite.ts` | 7 类富业务卡（`MultiBrief`、单卡待办/草稿/Diff/方案选择、`LoomiDataTableCard`、`LoomiEventCard`、`LoomiArtifactCard`、`LoomiConfirmCard`、`LoomiMemoryCard`），强绑定 `LiteStateHost` 事务更新 | 1. **已确认卡点**：`ProactiveAgentView.tsx:212` 使用 `<MarkdownView passive content={turn.text} />`，而 `MarkdownView.tsx:440` 在 `passive` 模式下直接退回 `<pre><code>`，导致 Loomi 回复正文中的 `veloom-chart` 及未来交互块均无法渲染。<br>2. 卡片展示层强耦合 `AgentController` 与 `LiteCardView.facets`，常规对话无法复用，Loomi 也无法在单条回复中自由混排图表、滑块与业务卡片 |
| **右栏产物预览与 CSP** | `packages/ui/src/components/RightWorkbenchTypes.ts`<br>`packages/ui/src/components/RightWorkbenchArtifacts.tsx`<br>`packages/shared/src/HtmlPreviewCsp.ts` | `ArtifactPreviewLang = "html" \| "svg" \| "veloom-chart"`；严格的离线 `SRC_DOC_PREVIEW_CSP`（`connect-src 'none'`）与 `injectSrcDocCsp()` | `injectSrcDocCsp()` 尚未支持向内联 iframe 注入亮/暗主题 Token 与受限 `postMessage` 高度/动作桥；`ArtifactPreviewLang` 尚未覆盖 `veloom-ui` / `veloom-app` |

## 3. 总体架构：Veloom Surface 三层统一模型

将“常规对话图表”“Loomi 业务卡片”“通用交互组件”和“HTML/JS 沙箱小工具”统一抽象为 **`VeloomSurface`**，常规对话与 Loomi 共用同一套渲染管线、组件目录和动作桥。

### 3.1 端到端数据流

```text
  Direct API / ACP CLI (Codex, Claude, Gemini) / Loomi 前台回复
                            │
                  标准 Markdown 文本流
                            │
                            ▼
             MarkdownView (按 surfacePolicy 分发)
       ┌────────────────────┼────────────────────┐
       ▼                    ▼                    ▼
 ```veloom-chart       ```veloom-ui         ```veloom-app
 (语法糖: 单节点       (声明式 YAML/JSONL    (离线 CSP 沙箱
  VeloomChart)         扁平图 + $state)      HTML/CSS/JS)
       │                    │                    │
       └──────────┬─────────┘                    │
                  ▼                              ▼
        VeloomSurfaceCard                 VeloomAppBlock
   (流式解析 / 骨架 / 状态持久化)       (主题变量 / 自适应高度)
                  │                              │
                  ▼                              │
       VeloomSurfaceRegistry                     │
  ┌───────────────┴───────────────┐              │
  ▼                               ▼              │
Layer 1: 基础原语            Layer 2: 领域富组件   │
(Stack/Grid/Card/Metric      (VeloomChart 18类   │
 Slider/Switch/Select/Tabs    LoomiTodo/Event    │
 Input/Button/Checklist       LoomiDataTable     │
 Steps/DiffView/Badge)        LoomiDraft/Confirm │
                              LoomiMemory/Artifact)
                  │                              │
                  └──────────────┬───────────────┘
                                 ▼
                      VeloomUiActionBridge
   ┌──────────┬──────────┬──────────┬──────────┬──────────┐
   ▼          ▼          ▼          ▼          ▼          ▼
issueNewTurn prefill   runLoomiOp  promote   openWork  openFile/copy
 (附 stateDiff)        (LiteHost)  ToLoomi   bench
```

补充通路：**Loomi 宿主结构化卡片（`LiteCardView[]`）** 不必绕道 Markdown 文本，而是由 `LoomiTurnCards` 通过纯函数适配器直接映射为 **Bound 模式**的 Layer 2 组件实例，与正文中的 `veloom-ui`/`veloom-chart` 共用同一套展示组件、主题样式和 `VeloomUiActionBridge`。

### 3.2 三种 Fence 协议分工与向后兼容

| Fence 语言标识 | 用途与定位 | 适用场景占比 | 向后兼容策略 |
|---|---|---|---|
| ```` ```veloom-ui ```` | 声明式交互 UI（推荐 YAML 紧凑格式，兼容 JSON / JSONL SpecStream） | ~85% 交互场景（计算器、方案对比、参数联动图表、步骤教学、交互清单、多卡组合） | 全新协议；解析失败或流式未完成时自动显示结构化骨架/错误降级卡，正文始终可读 |
| ```` ```veloom-chart ````<br>（含 `evercalc-content`） | 18 类单图表快捷语法糖 | 纯数据可视化场景 | **100% 零破坏保留**；内部复用 `VeloomChartCard`，现有 `veloom-charts` MCP、`.vchart`、`.docx`/`.pptx` 栅格化链路不变 |
| ```` ```veloom-app ```` | 离线沙箱 HTML/CSS/JS 逃生舱 | ~15% 极限交互（Canvas/物理动画、算法可视化、3D、Web Audio、小游戏） | 复用 `HtmlPreviewCsp.ts` 严格离线 CSP；普通 ```` ```html ```` 仍保留代码块 + “右栏预览”行为，避免误把教学 HTML 片段直接执行 |

### 3.3 Monorepo 包边界与文件落点（严格遵循 PascalCase 与 ≤ 950 行铁则）

严格遵守 `scripts/CheckArchRules.ts` 单向依赖（`packages/shared` 不依赖 UI/Node/Electron；`packages/ui` 不依赖 Node/Electron）：

- **`packages/shared/src/surface/`**（纯 TypeScript，跨桌面/UI/MCP 共享）
  - `SurfaceTypes.ts`：Surface 实例标识、状态快照、`StateDiff`、动作枚举、渲染策略类型。
  - `SurfaceProtocol.ts`：对 `@json-render/core`（及 `@json-render/yaml`）的薄封装——提供 `parseSurfaceSpec()`、`parseStreamingSurface()`、`validateSurfaceSpec()`、`evaluateSurfaceState()`。
  - `SurfaceCatalog.ts`：基于 Zod 4 的 Layer 1 + Layer 2 统一组件 Schema 与 Prompt/JSON Schema 导出器。
  - `SurfaceStateDiff.ts`：计算用户交互后的 `$state` 增量摘要（`buildSurfaceStateDiff()`），限制 Token 预算并过滤敏感字段。
- **`packages/shared/src/HtmlPreviewCsp.ts`**（扩展现有文件）
  - 新增 `INLINE_APP_PREVIEW_CSP` 与 `injectInlineAppHtml()`（注入主题 CSS 变量 + 受限 `postMessage` 桥接脚本）。
- **`packages/ui/src/components/surface/`**（React 19 渲染层，所有样式均为 `.module.css`）
  - `VeloomUiActionBridge.ts`：统一动作桥接口 + `createChatActionBridge()` + `createLoomiActionBridge()`。
  - `VeloomSurfaceRegistry.tsx`：将 `SurfaceCatalog` 映射到 Layer 1 原语与 Layer 2 领域组件。
  - `VeloomSurfaceCard.tsx` + `VeloomSurfaceCard.module.css`：声明式 Surface 宿主容器（流式骨架、错误降级、源码切换、右栏弹出、状态防抖持久化）。
  - `VeloomAppBlock.tsx` + `VeloomAppBlock.module.css`：内联沙箱 iframe 容器（自适应高度、`postMessage` 来源校验、亮/暗主题同步、右栏弹出）。
  - `SurfaceStateContext.tsx`：前端会话级 Surface 状态存储与 `stateDiff` 收集器。
  - `primitives/`：按职责拆分的轻量原语模块（如 `SurfaceLayoutPrimitives.tsx`、`SurfaceInputPrimitives.tsx`、`SurfaceDataPrimitives.tsx` + `SurfacePrimitives.module.css`）。
  - `widgets/`：包装现有图表与解耦后的 Loomi 卡片（`SurfaceChartWidget.tsx`、`SurfaceTableWidget.tsx`、`SurfaceEventWidget.tsx`、`SurfaceConfirmWidget.tsx`、`SurfaceDraftWidget.tsx`、`SurfaceTodoWidget.tsx`）。
- **`plugins/templates/intelligent-ui/`**（内置按需 Skill，参考 `plugins/templates/charts/` 结构）
  - `skills/veloom-intelligent-ui/SKILL.md`：组件速查表、决策边界与 3 个典型范例。

## 4. 声明式引擎与 Zod 4 组件目录（Layer 1 + Layer 2）

### 4.1 协议格式选择：扁平元素图 + YAML/JSONL 双兼容

采用 `@json-render/core` 的扁平图模型（`root` + `elements` 映射 + `state` 初始值），相较深层嵌套 JSON 有三大优势：
1. **流式增量渲染**：每个顶层元素单独一行/一节到达即可校验并挂载，不必等全文闭合括号。
2. **局部错误隔离**：单个节点 props 校验失败仅降级该节点，不影响其余已渲染内容。
3. **支持 YAML 紧凑书写**：在 ```` ```veloom-ui ```` 中允许模型写 YAML（无引号键、无冗余括号，Token 较 JSON 节省 ~35–45%），同时完全兼容 JSON / JSONL SpecStream，解析器按首字符自动分流。

示例（参数滑块实时驱动 18 类图表）：

```yaml
# ```veloom-ui
state:
  principal: 100
  rate: 3.5
  years: 10
root: panel
elements:
  panel:
    type: Card
    props:
      title: 复利收益测算器
      subtitle: 拖动参数实时重算，零模型调用
    children: [controls, metrics, trend]
  controls:
    type: Grid
    props: { cols: 3, gap: md }
    children: [sPrincipal, sRate, sYears]
  sPrincipal:
    type: Slider
    props: { label: 本金(万), min: 10, max: 500, step: 10, bind: /principal }
  sRate:
    type: Slider
    props: { label: 年化(%), min: 1, max: 12, step: 0.5, bind: /rate }
  sYears:
    type: Slider
    props: { label: 年限(年), min: 1, max: 30, step: 1, bind: /years }
  metrics:
    type: MetricRow
    props:
      items:
        - label: 到期总额
          value: { $format: [currency, { $math: [powMul, { $state: /principal }, { $state: /rate }, { $state: /years }] }] }
  trend:
    type: VeloomChart
    props:
      title: 年度增长曲线
      chartType: line
      seriesExpr: { $math: [compoundSeries, { $state: /principal }, { $state: /rate }, { $state: /years }] }
```

### 4.2 Layer 1：基础原语目录（首批 16 个，严控精简）

所有原语复用 Veloom 现有 `@radix-ui/*`、`lucide-react` 与三层 CSS Token，**禁止接受任意 CSS 字符串或裸 Hex 颜色**，只接受语义枚举（如 `tone: "neutral" | "accent" | "success" | "warn" | "danger"`，`gap: "xs" | "sm" | "md" | "lg"`）：

| 分类 | 组件名 | 关键 Props（Zod 4 强校验） | 说明 |
|---|---|---|---|
| **布局** | `Stack` | `direction`, `gap`, `align`, `wrap` | 弹性堆叠容器 |
| | `Grid` | `cols` (`1..4`), `gap` | 响应式网格（窄屏自动折列） |
| | `Card` | `title`, `subtitle`, `badge`, `tone`, `collapsible` | 对齐 Airy Modern 卡片边框与圆角 |
| | `Tabs` | `items: [{ id, label }]`, `bind` | 复用 `@radix-ui/react-tabs` |
| **展示** | `Text` | `content`, `variant` (`body`\|`muted`\|`caption`\|`heading`), `tone` | 文本与动态插值 |
| | `MetricRow` | `items: [{ label, value, delta?, tone? }]` | KPI 指标卡组 |
| | `Badge` | `label`, `tone` | 语义状态胶囊 |
| | `Steps` | `steps: [{ title, detail, status }]`, `activeBind?` | 分步讲解/流程引导 |
| | `DiffView` | `before`, `after`, `mode` (`inline`\|`split`) | 复用仓库已有 `diff` 包 |
| **交互** | `Slider` | `label`, `min`, `max`, `step`, `unit?`, `bind` | 本地 `$state` 双向绑定 |
| | `Switch` | `label`, `description?`, `bind` | 复用 `@radix-ui/react-switch` |
| | `Select` | `label`, `options: [{ value, label }]`, `bind` | 单选下拉/分段选择 |
| | `Input` | `label`, `type` (`text`\|`number`), `placeholder?`, `bind` | 表单输入与 Zod 校验 |
| | `Checklist` | `items: [{ id, label, meta? }]`, `bind` | 本地可勾选清单 |
| | `Button` | `label`, `variant` (`primary`\|`soft`\|`ghost`\|`danger`), `onClick` | 触发 `setState` 或 `VeloomUiActionBridge` |
| | `Callout` | `title?`, `body`, `tone` | 风险/结论/依据提示条 |

**无 `eval` 表达式指令集**：采用 `@json-render/directives` 思路，仅开放纯函数白名单（`$state`、`$math`、`$format`、`$concat`、`$count`、`$if`、`$range`、`$map`），在渲染前由纯 TS 求值，彻底杜绝任意代码执行。

### 4.3 Layer 2：图表与 Loomi 卡片收编方案

#### 1. `VeloomChart`（融合现有 18 类图表）
- **组件签名**：包装现有 `VeloomChartCard.tsx`，支持静态 `block: FlexibleChartInput`（与 `veloom-chart` 完全一致）以及动态 `rows` 表达式求值；经 `prepareVeloomChartBlock()` 校验与 Oklab 配色计算后直接交由 `ChartEngine.js` 渲染 SVG。
- **性能保护**：当滑块高频拖动驱动图表重算时，在 `SurfaceChartWidget` 内部对 `renderVeloomChartScene` 做 `requestAnimationFrame` 合帧，确保 60fps 流畅度。
- **能力全继承**：悬浮 Tooltip、数据明细表、SVG/2x PNG 导出、点击热点触发 `actionBridge.issueNewTurn`、一键送右栏 `.vchart` 画布。

#### 2. `Loomi*` 领域卡片（Bound / Ephemeral 双模式解耦）
将 `LoomiRichCards.tsx` 与 `LoomiCards.tsx` 中的视觉层抽离至 `packages/ui/src/components/surface/widgets/`，所有组件遵循统一模式：

```ts
export type WidgetBindingMode =
  | { mode: "bound"; cardId: string; workId?: string; revision?: number }
  | { mode: "ephemeral"; surfaceId: string };
```

| 领域组件 | 复用来源 | Bound 模式行为（Loomi 宿主数据） | Ephemeral 模式行为（自由编排 / 常规对话） |
|---|---|---|---|
| `LoomiDataTable` | `LoomiDataTableCard` | 打开右栏完整表、复制 Markdown | 本地排序/筛选、复制、送右栏 |
| `LoomiEvent` | `LoomiEventCard` | 展示真实冲突与忙闲、点“提议改期”填 Loomi 输入框 | 多方案日程并排对比、支持“转入 Loomi 事项” |
| `LoomiTodo` | `SingleTurnCard` 待办态 | 勾选直接调 `agent.run({ op: "update", progress })`、修改截止日期/静音 | 本地勾选 + 一键“转为 Loomi 待办” |
| `LoomiDraft` | `SingleTurnCard` 草稿态 | 审阅、编辑、复制、进入受控发送流 | 草稿预览、复制、一键润色追问 |
| `LoomiConfirm` | `LoomiConfirmCard` | 绑定真实审阅票据与影响清单（不可由模型伪造已确认态） | 决策影响摘要卡、点击触发 `issueNewTurn` |
| `LoomiArtifact` | `LoomiArtifactCard` | 聚焦右栏文档/导图/HTML 产物 | 产物摘要卡、点击在右栏预览 |
| `LoomiMemory` | `LoomiMemoryCard` | 展示带 `citations` 依据的 `LiteFactView`、支持行内更正与撤销 | 只读引用展示 |

**安全边界铁律**：模型在 `veloom-ui` 中声明的 `Loomi*` 组件永远只能运行在 **`ephemeral` 模式**，绝不允许模型在文本中伪造 `mode: "bound"`、`verified: true` 或跳过 `ActionDelivery` 审批；真实写入/外发权限始终由宿主 `LiteStateHost` 和 `SecureIpc` 签发。

#### 3. 修复 `ProactiveAgentView.tsx` 的 `passive` 拦截
在 `packages/ui/src/components/MarkdownView.tsx` 中将原 `passive?: boolean` 拆解为更精确的上下文控制（保持 `passive: true` 向下兼容引用块等只读场景）：

```ts
export type MarkdownSurfacePolicy = "disabled" | "interactive";

interface RenderContext {
  passive?: boolean;
  /** 默认：passive 为 true 时 "disabled"，否则 "interactive"；Loomi 回复显式传 "interactive"。 */
  surfacePolicy?: MarkdownSurfacePolicy;
  actionBridge?: VeloomUiActionBridge;
  // ...现有字段保持不变
}
```

在 `ProactiveAgentView.tsx:212` 中，将 Loomi 助手气泡改为：
`<MarkdownView passive surfacePolicy="interactive" actionBridge={loomiBridge} content={turn.text} />`
这样既保留了 Loomi 气泡原有的链接/图片保护语义，又立即打通了 Loomi 正文对 `veloom-chart`、`veloom-ui`、`veloom-app` 的原生渲染。

## 5. 内联沙箱逃生舱 `VeloomAppBlock`（Layer 3）

针对 Canvas 物理模拟、算法动画、3D 场景、Web Audio 等声明式目录覆盖不到的需求，提供 ```` ```veloom-app ```` 内联沙箱卡片。

### 5.1 离线零外联 CSP 与最小权限 Sandbox

在 `packages/shared/src/HtmlPreviewCsp.ts` 中新增 `injectInlineAppHtml(rawHtml, options)`：
- **iframe 属性**：严格限定 `sandbox="allow-scripts"`（**严禁添加 `allow-same-origin`、`allow-top-navigation`、`allow-popups`**，确保 iframe 处于 `null` 源，无法访问 Electron Preload、主窗口 DOM、IndexedDB 或 `localStorage`）。
- **CSP 策略**：沿用 `SRC_DOC_PREVIEW_CSP`：
  `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none';`
  完全离线执行，杜绝任何外部 CDN 拉取或静默数据外泄。

### 5.2 视觉融入与受限 `postMessage` 桥接

1. **主题变量同步**：宿主读取当前 `document.documentElement` 计算后的语义 Token（背景、卡片底色、主/次文字色、边框色、强调色、圆角、字体族），在 `<head>` 注入 `:root { --vl-bg: ...; --vl-surface: ...; --vl-text: ...; --vl-muted: ...; --vl-border: ...; --vl-accent: ...; }` 与轻量 CSS Reset；当用户切换 Veloom 亮/暗主题时，宿主通过 `iframe.contentWindow.postMessage({ type: "veloom:theme", tokens })` 实时热更新，无需重载 iframe。
2. **高度自适应**：注入脚本用 `ResizeObserver` 监听 `document.body`，防抖（50ms）上报 `{ type: "veloom:resize", height }`，宿主将容器高度平滑过渡到 `clamp(120px, height, 640px)`，超过 640px 自动出现内部滚动并提供右上角“右栏放大预览”按钮。
3. **白名单宿主动作**：沙箱内仅暴露 `window.veloomApp` 三个方法，父窗口监听 `message` 时**强制校验 `event.source === iframeRef.current?.contentWindow` 与 Zod 消息 Schema**：
   - `window.veloomApp.ask(prompt: string)` → 经宿主确认或直接回填/触发 `actionBridge.issueNewTurn`（单次调用频率限流，防恶意死循环刷屏）。
   - `window.veloomApp.copy(text: string)` → 调用宿主剪贴板并弹出 `FloatingToast`。
   - `window.veloomApp.openWorkbench()` → 将当前 HTML 推入右栏 `ArtifactPreviewTab`。
4. **流式体验**：在 `isStreaming` 期间，```` ```veloom-app ```` 展示加载骨架与实时代码行数进度（避免半截 `<script>` 反复报错闪烁），闭合后立即挂载执行；同时支持“展开源码”与“下载独立 `.html`”。

### 5.3 右栏工作台联动扩展

在 `packages/ui/src/components/RightWorkbenchTypes.ts` 中扩展：
```ts
export type ArtifactPreviewLang = "html" | "svg" | "veloom-chart" | "veloom-ui" | "veloom-app";
```
`RightWorkbenchArtifacts.tsx` 中同步支持 `veloom-ui`（以全宽画布模式渲染 `VeloomSurfaceCard`，支持继续交互与“送回对话迭代”）和 `veloom-app`（全高沙箱预览）。

## 6. 统一动作桥、状态持久化与模型反向感知

### 6.1 `VeloomUiActionBridge` 统一契约

将目前分散在 `MarkdownView`、`VeloomChartCard`、`LoomiCards`、`RightWorkbenchArtifacts` 的回调统一收口为单一接口（定义于 `packages/ui/src/components/surface/VeloomUiActionBridge.ts`）：

```ts
export interface VeloomUiActionBridge {
  /** 发起新一轮对话（自动附带近期被修改过的 Surface stateDiff） */
  issueNewTurn(prompt: string, meta?: { sourceSurfaceId?: string }): void;
  /** 仅回填输入框并聚焦，不自动发送（如日程改期建议） */
  prefillComposer(text: string): void;
  /** 在右栏工作台打开放大预览 */
  openWorkbench(lang: ArtifactPreviewLang, code: string, title?: string): void;
  /** 打开本地文件或外部安全链接 */
  openLocalFile?(filePath: string, line?: number): void;
  openWebUrl?(url: string): void;
  /** 复制文本并触发 FloatingToast */
  copyText(text: string, toastMessage?: string): Promise<void>;
  /** 将临时卡片沉淀为 Loomi 长期事项（常规对话与 Loomi 均可用） */
  promoteToLoomiWork?(payload: { title: string; note?: string; dueAt?: number; domain?: "work" | "personal" }): Promise<void>;
  /** 仅 Bound 模式 Loomi 卡片可用的受控宿主写操作 */
  runLoomiOp?(request: LiteRequest): Promise<void>;
}
```

### 6.2 本地交互状态持久化（解决刷新丢状态）

- **确定性 Surface ID**：`${ownerScope}:${messageOrTurnId}:surface:${blockIndex}`。
- **存储位置**：
  - **常规对话**：存入现有会话持久化 metadata 的 `surfaceStates: Record<string, Record<string, unknown>>`（通过现有 `SecureIpc` 会话更新通道防抖 300ms 写回 SQLite，不新增裸 IPC 通道）。
  - **Loomi**：Bound 卡片状态继续由 `LiteStateHost` 原生事务表管理；Ephemeral 交互块的 `$state` 存入对应 `turn` 的轻量扩展快照。
- **容量守卫**：单个 Surface 状态快照上限 32 KiB，超出时仅保留基本类型与截断摘要并记录告警，确保满足 `bench:scale` 万级消息 SQLite WAL 延迟基准。

### 6.3 State-to-Model 增量回传（解决模型看不到用户操作）

1. Surface 挂载时记录 `initialState`；用户交互后实时维护 `currentState`。
2. 当用户在当前会话发起下一轮追问（或通过按钮触发 `issueNewTurn`）时，`SurfaceStateContext` 收集当前会话中最近 2 个存在变更的 Surface，调用 `buildSurfaceStateDiff(initialState, currentState)` 生成紧凑变更摘要（例如：`[交互面板「复利收益测算器」用户已调整参数: principal=200(原100), years=15(原10)]`），总长度硬上限 **≤ 200 tokens**。
3. 该摘要作为轻量结构化上下文注入本轮提示词（Direct API 走 system/user context 注记，ACP CLI 走本轮消息前置上下文块，Loomi 走 `LiteRequest.chat` 附加上下文），且提交后将该 diff 标记为已消费，避免重复注入污染后续轮次。

## 7. 模型侧引导与多引擎一致策略

为了在 Direct API、ACP CLI（Codex / Claude Code / Gemini CLI）和 Loomi 上获得一致的高质量输出，且不浪费常驻上下文：

1. **常驻微提示（≤ 200 tokens）**：仅注入决策边界，不塞全量组件文档：
   - 事实问答/简短解释 → 纯 Markdown；
   - 18 类单数据图表 → ```` ```veloom-chart ````；
   - 需要本地交互、参数试算、多方案对比、步骤讲解、图表联动或混排卡片 → 先加载 `veloom-intelligent-ui` Skill 后输出 ```` ```veloom-ui ````；
   - 物理/算法/Canvas/3D/音频/小游戏 → 输出自包含离线 ```` ```veloom-app ````。
2. **按需 Skill（`plugins/templates/intelligent-ui/skills/veloom-intelligent-ui/SKILL.md`）**：
   - 包含 16 个 Layer 1 原语 + 领域组件的紧凑签名表、禁用裸色/外部 CDN 的铁律、以及 3 个经验证的端到端范例（滑块联动图表、多方案对比卡、交互式清单）。
   - 与 `veloom-charts` Skill 采用完全相同的分发与安装机制，对 Direct API、ACP CLI 和 Loomi 全部透明生效。
3. **可选 MCP 校验与真实数据绑定（Stage 3/4 扩展）**：
   - 参考 `veloom_chart_render`，后续可按需提供 `veloom_ui_validate` stdio MCP 工具：校验模型生成的 `veloom-ui` Spec 是否符合 Zod 4 目录、并支持直接从本地 `.xlsx`/`.csv`/Loomi 查询结果绑定真实数据，防止模型在交互面板中手抄数字产生幻觉。

## 8. 工程门禁与安全合规清单

所有新增代码提交前必须 100% 通过 `AGENTS.md` 中的强制门禁：

| 门禁脚本 | 针对本方案的专项约束 |
|---|---|
| `npm run check:rules`（Iron / Visual / Arch / Regex / Biome / Docs） | 1. 全部新增代码文件采用 PascalCase（禁 `-`），单文件 ≤ 950 行。<br>2. 所有新增组件样式走 `.module.css`，禁止裸 `#hex`/`rgba()`、禁止组件内 `[data-theme=...]`、禁止 `--vl-palette-*` 泄漏，亮/暗对比度 ≥ 4.5:1。<br>3. `packages/ui` 严禁导入 Node/Electron；不新增运行时循环依赖；不绕过 `SecureIpc.ts` 注册 IPC。<br>4. **严禁新增任何中文启发式正则**（`CheckRegexBaseline.ts` 零反弹）。 |
| `npm run check:supply-chain` | 新增 `@json-render/core`、`@json-render/react`（及可选 `@json-render/yaml`）均为 Apache-2.0（兼容 AGPL-3.0），锁文件经 HTTPS 哈希校验，零 `postinstall` 遥测脚本。 |
| `npm run check:bundle` | `VeloomSurfaceCard` 与 `VeloomAppBlock` 通过动态 `import()` 按需分包（参考现有 `VeloomChartCard` 独立 chunk 模式），确保单 JS chunk 远低于 2 MiB、前端总资产低于 14 MiB，CSS 顶部保持标准 `@layer` 声明。 |
| `npm run test:e2e` & `visual:baseline` | 覆盖 0 CSP 违规、iframe `null` 源隔离验证、亮/暗双主题 BoundingBox 无溢出校验。 |

## 9. 四阶段实施路径与验收矩阵

### 9.1 四阶段实施顺序

| 阶段 | 核心交付内容 | 涉及主要文件 | 预计工作量 |
|---|---|---|---|
| **Stage 1：底座打通与内联逃生舱** | 1. `MarkdownView` 拆分 `surfacePolicy`，解除 `ProactiveAgentView.tsx:212` 对 Loomi 正文交互块的误拦截。<br>2. 扩展 `HtmlPreviewCsp.ts`，落地 `VeloomAppBlock`（离线 CSP + 主题变量热同步 + 自适应高度 + 受限 `postMessage` + 右栏弹出）。<br>3. 抽象 `VeloomUiActionBridge` 并接入 `MessageTimeline`、`ProactiveAgentView` 与 `RightWorkbenchArtifacts`。 | `HtmlPreviewCsp.ts`<br>`MarkdownView.tsx`<br>`ProactiveAgentView.tsx`<br>`RightWorkbenchTypes.ts`<br>`RightWorkbenchArtifacts.tsx`<br>`VeloomAppBlock.tsx`<br>`VeloomUiActionBridge.ts` | 3–4 天 |
| **Stage 2：声明式 Surface 核心与图表联动** | 1. 引入 `@json-render/core` + `@json-render/react`（及 `@json-render/yaml`），封装 `SurfaceProtocol.ts` 与 `SurfaceCatalog.ts`（Zod 4）。<br>2. 实现 Layer 1 的 16 个原语与 `VeloomSurfaceCard`（流式增量渲染、骨架、错误降级、按需分包）。<br>3. 将 `VeloomChartCard` 注册为 `VeloomChart`，跑通“滑块/下拉框 → `$state` → 18 类图表毫秒级重绘”。<br>4. 交付 `veloom-intelligent-ui` Skill。 | `packages/shared/src/surface/*`<br>`packages/ui/src/components/surface/*`<br>`plugins/templates/intelligent-ui/*` | 5–7 天 |
| **Stage 3：Loomi 卡片收编与双向融合** | 1. 将 `LoomiRichCards.tsx` 与 `LoomiCards.tsx` 视觉层抽离至 `surface/widgets/`，实现 Bound / Ephemeral 双模式。<br>2. 常规对话支持渲染 Ephemeral 业务卡片并一键 `promoteToLoomiWork`。<br>3. Loomi 回复支持在单轮内自由混排图表、参数控件与业务卡片，同时保持宿主 `LiteStateHost` 事务与审阅边界零松动。 | `LoomiCards.tsx`<br>`LoomiRichCards.tsx`<br>`surface/widgets/*`<br>`ProactiveAgentView.tsx` | 4–5 天 |
| **Stage 4：桌面端状态闭环与全量验收** | 1. 接入会话级 `$state` 本地防抖持久化（切会话/重启恢复）。<br>2. 接入追问时的 `stateDiff` 增量上下文回传（≤ 200 tokens）。<br>3. 补齐 Vitest、回归审计、Electron E2E、视觉基线与压测门禁。 | `SurfaceStateContext.tsx`<br>`SurfaceStateDiff.ts`<br>会话与 `LiteStateHost` 持久化接入<br>`scripts/*Regression.test.ts` | 3 天 |

### 9.2 验收矩阵

| 编号 | 验证场景 | 必查通过标准 |
|---|---|---|
| **S01** | 流式输出 `veloom-ui`（半截未闭合 YAML/JSONL） | 流式期间平滑渲染已到达节点或骨架，无白屏/报错闪屏；局部节点 props 非法时仅降级该节点，其余 UI 与正文完整可读 |
| **S02** | 参数控件联动 18 类图表 | 拖动 `<Slider>` / 切换 `<Select>` 实时重绘 `VeloomChart`（Oklab 配色与亮/暗主题正确），网络抓包确认 **0 次模型调用** |
| **S03** | 既有 `veloom-chart` 向下兼容 | 常规对话与 Loomi 正文中 ```` ```veloom-chart ```` 均正常渲染；`.vchart` 工作台画布与 Word/PPT 2x PNG 栅格化全部通过既有回归测试 |
| **S04** | `VeloomAppBlock` 安全隔离 | 构造尝试 `fetch()`、`window.parent`、`localStorage`、外链图片的恶意 `veloom-app`；Electron E2E 验证全部被 CSP / `sandbox="allow-scripts"` 拦截且宿主 0 报错 |
| **S05** | `VeloomAppBlock` 视觉与桥接 | 切换亮/暗主题时 iframe 主题变量实时更新无重载；高度随内容自适应且 ≤ 640px；点击 `veloomApp.ask()` 正确触发 `issueNewTurn` |
| **S06** | Loomi `passive` 解除与安全边界 | Loomi 回复正文可渲染图表、`veloom-ui` 和 `veloom-app`；同时原引用块 `passive: true` 仍严格禁用外部资源加载与脚本 |
| **S07** | Loomi 卡片 Bound / Ephemeral 双模式 | Bound 模式待办勾选、日程改期、记忆更正正确写入 `LiteStateHost`；模型在 `veloom-ui` 中伪造 `mode: "bound"` 或 `verified: true` 时被 Schema 强拒并降级 |
| **S08** | 常规对话卡片沉淀至 Loomi | 在常规对话生成的 Ephemeral 卡片上点击“转入 Loomi 事项”，`LiteStateHost` 新增对应工作项且数据一致 |
| **S09** | 本地状态持久化 | 调整 `veloom-ui` 滑块与勾选清单后，切换会话或重启 Electron，重新打开该消息时所有控件值与交互状态完整恢复 |
| **S10** | State-to-Model 增量回传 | 调整滑块后直接文字追问“按这个参数写总结”，校验发给模型的上下文携带 ≤ 200 tokens 的准确 `stateDiff`，且下一轮不再重复携带已消费 diff |
| **S11** | 三引擎一致运行 | 分别在 Direct API、ACP CLI（如 `codex-acp`）与 Loomi 中加载 `veloom-intelligent-ui` Skill 执行同一交互测算任务，均能稳定渲染可交互界面 |
| **S12** | 全量工程门禁 | `check:rules`、`check:supply-chain`、`format:check`、`lint`、`typecheck`、`build`、`check:bundle`、`test:ui`、`test:e2e`、`visual:baseline`、`test:audit` 全部通过 |
