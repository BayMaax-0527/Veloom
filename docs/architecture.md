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
| **脉络（Context Loom）** | 认知大脑（核心） | 开放本地 Markdown 三层记忆（L3 总纲 / L2 索引 / L1 专题 + 证据溯源），记录「我是谁、我负责什么、外界当前结论是什么」 |
| **定期巡检与蒸馏** | 后台引擎（核心） | 基于 Cron 与游标增量巡检授权插件及本地资产变动，低噪音蒸馏更新脉络，自动消警已解决事项 |
| **审阅与预制草稿中枢** | 核心交付面（规划 P0） | 汇总待拍板决策、待办提醒与预制草稿（附原件依据），支持就地微调并一键授权通过原途径插件发回 |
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
  LOOM["脉络引擎 (packages/context-loom)<br/>开放目录 L3/L2/L1 · 待办扫描 · 证据化蒸馏与归并(P0)"]
  PLUGINS["统一插件层 (plugins/ + packages/config-store)<br/>Skill 集群 · MCP 服务 · 本机 CLI · 官方 CLI 市场桥接(P1)"]

  UI <-->|"Preload IPC"| DESKTOP
  DESKTOP <-->|"统一流式事件 & 权限审批"| ACP
  ACP <-->|"标准 ACP (stdio)"| CLI["官方 CLI 进程<br/>agy · codex · gemini · claude"]
  CLI <-->|"标准 MCP"| MCP
  MCP <--> DESKTOP
  DESKTOP <--> LOOM
  PLUGINS <--> DESKTOP
```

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
│   ├── database.ts                              # SQLite 持久化（项目/会话/消息 FTS/定时任务/用量账本）
│   ├── scheduler.ts                             # 定时任务调度器（唯一槽位防重入与崩溃恢复）
│   ├── cron.ts                                  # 严格 Cron 校验与槽位计算（cron-parser）
│   ├── dingtalk.ts                              # 钉钉 dws 官方 CLI 探测与游标增量采集
│   ├── task-permissions.ts                      # 定时任务最小权限边界
│   ├── scheduled-context.ts                     # 定时任务受控外部参考文件读取
│   ├── workspace-tools.ts                       # 直连 API 通道工作区与外部 MCP 工具集
│   ├── turn-events.ts                           # ACP / API 统一事件流适配
│   ├── media-session.ts                         # 媒体分区、OAuth 放行、下载归档与 Range 流式协议
│   ├── office-preview.ts / spreadsheet.ts       # Office 与表格预览
├── packages/
│   ├── shared/src/                              # 共享类型、时间线、版本化安全文件/草稿/状态落盘
│   ├── acp-gateway/src/                         # ACP Client、官方 CLI 探活/诊断、直连 API 与外部 MCP 桥
│   ├── config-store/src/                        # 串行原子配置存储、钥匙串加密、偏好设置与统一插件注册表
│   ├── context-loom/src/                        # 脉络 L3/L2/L1 读写、检索、索引重建与待办扫描
│   ├── workspace-mcp/src/                       # Veloom 内置本地 MCP Server
│   └── ui/src/                                  # React 19 前端组件与 theme.css 设计系统
├── plugins/
│   ├── context-loom/                            # 内置插件：脉络（Context Loom）
│   └── connectors/dingtalk/                     # 内置连接器：钉钉（dws）
└── scripts/
    ├── build.ts                                 # 后端打包脚本
    ├── audit-regression.test.ts                 # 15 项审计回归测试套件（必须始终全绿）
    └── m0-verify.ts                             # M0 协议验证脚本
```

---

## 5. 已完成里程碑回顾（当前基线：`audit/project-review @ 7bd9417`）

| 里程碑 | 状态 | 落地内容 |
| :--- | :--- | :--- |
| **M0–M3：协议底座、画布、定时任务与初始脉络** | ✅ 已完成 | 统一 ACP 网关（4 家官方 CLI）+ 直连 API 双通道；Markdown/思维导图/PDF/Word/PPT/表格预览与定点 Diff 修订；Cron 定时任务；多套「脉络」L3/L2/L1 与钉钉 `dws` 游标采集 |
| **M4：代码审计加固（15 项回归）** | ✅ 已完成 | 乐观锁原子保存、防 symlink 逃逸、草稿分文件版本化、`BEGIN IMMEDIATE` 重试事务、定时任务最小权限与崩溃恢复、配置串行原子落盘与钥匙串加密（`scripts/audit-regression.test.ts` 15/15 通过） |
| **M5：图片/视频原生官方入口 + 五模块深化 + 统一插件** | ✅ 已完成 | 左栏「图片」（Google + Codex）与「视频」（Google）无地址栏保活入口与自动归档；空间排序/网格/批量移动/一键蒸馏；脉络总览/标签/待办扫描/6 模板 AI 驱动；Skill + MCP + 本机 CLI 统一为插件体系 |
| **M6：视觉对齐 `evercalc-next` + P0 设置 + 官方 CLI 统计底座** | ✅ 已完成 | 全套中性微蓝灰明暗双主题、超椭圆圆角、胶囊工具栏、居中 28px 弹层设置；3 态主题、正文字号/代码字号、发送键、默认引擎/模型、系统/手动/直连代理、CLI 路径与测试、托盘/通知/细粒度权限；100% 合规官方 CLI 探测与 SQLite 用量账本 |

下一阶段（**M7 核心闭环贯通**、**M8 导航瘦身与统一插件市场**）的详细任务与优先级请见 **[docs/TODO.md](docs/TODO.md)**。
