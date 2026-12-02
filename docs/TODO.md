# Veloom 开发待办与路线清单（TODO）

> **更新日期**：2026-12-02  
> **当前基线**：分支 `audit/project-review`，已合并第二轮全链路审计基线 `5ea5af7`（`typecheck`、`build`、`npm run test:audit` 8 套 49/49 项回归测试 + 3 套 Electron E2E 全绿）。  
> **唯一北极星**：`多源感知（文档/文件/导图/对话/授权插件定期巡检） → 脉络神经内核证据化蒸馏（6 类规则化语义关系） → 子图编译生成高信噪比待办、决策提醒与预制草稿 → 人工核对授权 → 通过对应「插件」发布回原途径 → 回执与改稿 Diff 反向反哺脉络`。

---

## 0. 开发守则（每次接续必读）

1. **核心优先**：所有新增能力先问“是否服务于蒸馏 → 脉络神经内核 → 预制草稿 → 授权插件发布主闭环”，避免向重型编辑器/BI/泛商店膨胀；不做 Obsidian 文件格式兼容，专注 AI 原生强类型关系图谱。
2. **合规底线**：用量统计与 CLI 集成**严禁**反代、抓包、偷读凭证或非官方配额接口；外部发布动作**必须** 100% 经过用户核对与明示点击授权（并保留 `dispatchAttemptId` 持久化与 `unknown` 回执核对恢复机制）。
3. **代码与测试红线**：100% TypeScript (ESM)、零 DSH 运行时；严禁修改 `/Users/baymax/HES/evercalc-next`；每次改动后必须保证：
   ```bash
   npm run typecheck && npm run build && npm run test:audit
   ```
4. **视觉一致性**：沿用已对齐的 `evercalc-next` 视觉系统（明暗双色、超椭圆圆角、`0.5px` 描边、`36px` 悬浮胶囊工具栏、`28px` 弹层）。

---

## 一、P0 — 贯通 Veloom 核心主闭环与脉络神经内核（M7，最高优先级）

详细架构、6 类关系原语、确定性规则护栏、改稿 Diff 学习飞轮与数据模型见：[docs/proposals/core-review-dispatch-loop.md](proposals/core-review-dispatch-loop.md)。

### P0-1：脉络神经内核（Loom Neural Graph Kernel，核心壁垒）
- [ ] **离线评测参照**：先评估并吸收 `codex/loom-evidence-study`（`79c97de`）的研究场景与评测基座，建立 `scripts/loom-eval/` 离线回放评测集（量化归属误判率、旧结论回潮率、噪音打扰率、冲突漏报率、草稿高采纳率）。
- [ ] **双层存储与 6 类强类型语义图谱（SQLite 真源 + Markdown/局部图谱投影）**：
  - [ ] 在本地 `node:sqlite` 新增 `evidence_records`、`loom_nodes`、`loom_edges`、`user_preference_rules` 表；
  - [ ] 实现 6 类核心关系原语：**演化**（`supersedes / refines / contradicts`）、**先后**（基于 `event_at` 的 `precedes / follows`）、**归属**（账号级 `owned_by / decided_by / involves`）、**主次**（`parent_of / part_of` + `salience_score` 时效衰减）、**因果与依赖**（`causes / blocks / depends_on`）、**口径与约束**（`governed_by`）。
- [ ] **确定性规则裁决器（Graph Arbiter Guardrails）**：
  - [ ] 落地 5 条代码级铁律：无 `evidence_id` 不立论、单调 `event_at` 防旧闻覆盖新决定、本人账号归属准入防他人任务误报、未解 `contradicts` 强制升级为决策卡、用户 `human_locked` 纠偏最高优先级。
- [ ] **交互式局部关系图谱视图（借鉴 Obsidian 视觉体验，不兼容其文件语法）**：
  - [ ] 在脉络工作台与行动卡旁提供「局部 1–2 跳上下文邻域图」与「活跃事项聚类总览图」，支持点击溯源原件、手工修正归属/标记方案已废弃并写入 `human_locked`。
- [ ] **子图编译式蒸馏与预制草稿管线**：
  - [ ] 将单轮巡检/蒸馏增量输出收敛为 4 类产物：静默脉络图谱增量、自动消警信号、待办/决策卡、基于 4 块精准子图（生效真相 / 因果卡点 / 干系人画像 / 口径红线）编译生成的**预制草稿**。

### P0-2：「审阅中枢」与改稿 Diff 反向蒸馏学习飞轮
- [ ] 在本地 SQLite 新增 `action_items`（含 `aiDraftPayload`、`draftPayload`、`compiledNodeIds`、`evidenceIds`、`fingerprint`）与 `dispatch_receipts`（含持久化 `dispatchAttemptId` 与 `unknown` 恢复态）表。
- [ ] 构建极简高信噪比的「审阅中枢」视图（遵循 `evercalc-next` 列表 + 预览美学）：
  - [ ] 顶部状态胶囊筛选：`待处理 / 待发草稿 / 已发布 / 已忽略`；
  - [ ] 每张行动卡清晰展示：**发生了什么（附原件与脉络关系图谱出处）** → **需要你做什么取舍** → **AI 已为你预制好的草稿（支持就地编辑微调）** → **目标回发途径预览（通道、接收人/群/文件、将执行的插件动作）**；
  - [ ] 支持一键「转入对话继续改稿」「标记忽略（记录指纹并降权同类低价值来源）」「仅标记完成」。
- [ ] **改稿 Diff 反向蒸馏（Draft-Diff Reverse Distillation）**：
  - [ ] 用户修改草稿并批准发布后，后台轻量比对 `aiDraftPayload` vs 最终发送稿，提炼可复用风格/汇报结构/对外红线规则写入 `preference` 节点与 `governed_by` 边（对用户完全透明，可随时审阅、锁定或删除）。

### P0-3：用户明示授权 → 经原途径「插件」发布闭环（Approve & Dispatch）
- [ ] 定义统一的**插件出站分发契约（Plugin Dispatch Contract）**：声明插件支持的发布动作、目标预览字段、入参校验、幂等尝试号（`dispatchAttemptId`）与回执结构；修改目标或正文必须重新核对授权。
- [ ] 打通首批 2 个标杆出站通道（跑通完整端到端闭环）：
  - [ ] **本地文档 / 思维导图通道**：复现并统一现有版本化 Diff 草稿采纳，将审阅中枢里的文档/导图草稿一键落盘。
  - [ ] **钉钉 `dws` 插件通道**：将巡检钉钉生成的群回复/待办/文档草稿，在用户预览接收对象与正文并点击「授权发送」后，调用本机 `dws` CLI 发出，捕获返回回执 ID（断网/中断按 `unknown` 核对恢复）。
- [ ] **回执自动反哺脉络**：发布成功后记录 `dispatch_receipts`，自动将“已拍板结论 + 已发送事实 + 回执 ID”写回脉络神经内核及 L1 专题投影，并将该条行动卡自动归档为「已完成」。

---

## 二、P1 — 导航瘦身、轻量用量统计与统一插件市场（M8）

详细已对齐方案见：[docs/proposals/plugin-marketplace-and-light-usage.md](proposals/plugin-marketplace-and-light-usage.md)。

### P1-1：导航重整 & 轻量版「用量与统计」
- [ ] 从左侧主图标栏移除「用量与统计」，腾出位置给「插件」独立工作台（左栏图标数保持精简不膨胀）。
- [ ] 将「用量与统计」瘦身并移入设置弹层（4 组：`通用与外观 / 模型与引擎 / 后台与权限 / 用量与统计`）：
  - [ ] 保留完整后端 SQLite 账本与官方 CLI 探针；
  - [ ] 前端只围绕**已登录/已就绪 CLI 与已启用 API** 展示：时间范围切换 + 总用量与各引擎相对占比条 + 单行 CLI 状态摘要（可按需折叠展开详情，未安装/未启用项默认隐藏）。

### P1-2：左侧栏「插件」工作台 & 统一官方市场（方案 B）
- [ ] 左侧栏新增 **「插件」** 宽屏工作台（替代原设置弹层中的插件页），左侧动态呈现：
  - [ ] `已安装`（支持按引擎过滤：「全部 / Antigravity 可用 / Codex 可用 / 直连 API 可用」）
  - [ ] 已装官方 CLI 供应商市场：`Codex 官方市场`（分市场并发调 `codex plugin list --marketplace ... --available --json` + 走代理 + 超时保护）、`钉钉 (dws)`（`dws skill search / plugin`）、`Antigravity (agy)`（已装管理 + 标识/Git/目录安装）、`Claude / Gemini`（检测到本机已装后自动出现）
  - [ ] `开放标准市场`（Official MCP Registry 实时检索 + 支持用户添加自定义公开 Git `marketplace.json` 源）
- [ ] **跨引擎统一桥接 + 按当前引擎严格隐藏不兼容项**：
  - [ ] 标准 `SKILL.md` / 标准 MCP / 本机 CLI 只需装一次，Veloom 自动登记物理路径并桥接注入给其他 ACP / 直连 API 引擎；
  - [ ] 依赖特定厂商闭源宿主或专有 OAuth 的插件（如 `agy` 托管 `gmail`、`codex-app-tools`），在切到不支持的引擎时**直接不显示、不注入**。
- [ ] **原地主按钮状态机 + 内置独立登录窗口自动接续**：
  - [ ] 插件详情页顶部主按钮原地流转：`安装`（直接后台执行，无多余确认弹窗）→ `安装中…` → `登录` / `配置` / `已就绪`；一键支持更新、启停与联动卸载清理。
  - [ ] 点击 `登录` 时唤起 Veloom **内置独立安全登录窗口**（`BrowserWindow` + `persist:veloom-plugin-auth` 持久化分区 + 顶部提供「改用系统浏览器打开」兜底逃生按钮）。
  - [ ] 三重状态监控保证接续：CLI 进程/本地 OAuth 回调监听 + 窗口存活期 2~3 秒轻量只读探活 + 关窗/回焦复检；一旦检测到登录或配置就绪，自动关闭登录窗、按钮翻绿并热更新跨引擎桥接。

---

## 三、P2 — 扩展巡检/回发触角与工程收尾（M9+）

- [ ] **更多官方巡检与回发插件模板**：Gmail / 邮箱（IMAP 或官方 MCP/CLI）、日历、GitHub Issues/PR、飞书/企微连接器，复用同一套证据采集与出站草稿契约。
- [ ] **对话内联图片块渲染**：支持 ACP 返回的 `image` 块直接在对话流渲染并一键存进项目空间。
- [ ] **应用打包与图标分发**：macOS `.dmg` 签名/图标与开机自启打包态验证。
- [ ] **分支收口**：待 M7/M8 稳定后将 `audit/project-review` 快进合回 `main`，并清理已归档的临时实验 worktree。

---

## 四、已完成的基线记录（归档）

- [x] M0–M3：多引擎 ACP + 直连 API、空间预览与 Diff 修订、Cron 定时任务、多套脉络与钉钉 `dws` 采集
- [x] M4：ChatGPT/Codex 代码审计 15 项高危修复与回归测试（`scripts/audit-regression.test.ts` 15/15 PASS）
- [x] M5：图片/视频官方原生入口、空间/脉络/定时任务深化、统一插件体系（Skill + MCP + CLI）
- [x] M6：`evercalc-next` 终版视觉 1:1 对齐、剩余 P0 设置项（跳过媒体设置）、100% 合规官方 CLI 用量统计底座
- [x] M6.5：第二轮全链路集成审计修复（用量核算与多币种、定时外部 MCP 严格中继与 ACP 守卫、脉络并发锁与无损保存、钉钉分页与断点可恢复分片、文件批量移动原子预检、媒体按来源 webview 绑定项目；`npm run test:audit` 49/49 PASS + 3 套 Electron E2E PASS）
- [x] Git 基线提交：`audit/project-review @ 5ea5af7`
