# 提案：Veloom 核心闭环与脉络神经内核（证据化语义图谱 → 审阅与预制草稿 → 授权经插件回发）

> **状态**：P0 核心主线设计方案（下一阶段优先推进，承接并收敛原 [loom-task-list.md](loom-task-list.md)）  
> **更新日期**：2026-12-02

---

## 1. 为什么这是 Veloom 的核心

普通 AI 工具要求用户“自己想起要做什么 → 翻资料 → 写 Prompt → 复制结果再贴回原软件”。  
Veloom 要反转这个方向：

1. **后台静默巡检与神经网蒸馏**：定期扫描用户授权的本地文档、文件、思维导图、近期对话与外部插件渠道（如钉钉、邮件、工单），在 **「脉络神经内核」** 中沉淀实体、结论与强类型因果/演化/归属关系。
2. **只把真正需要人的事推到台前**：区分“纯背景进展（静默入脉络）”与“需要你本人拍板或回复的事项（生成提醒与待办）”。
3. **子图编译式预制草稿**：AI 不再盲读一堆零散文本，而是依据脉络图谱精确裁剪出的最新生效结论、因果卡点、对方角色画像与你的历史口径，提前把回复正文、说明文档或修订草稿写好，并附清晰原件出处。
4. **审阅、授权、一键回发并反哺学习**：用户只需检查草稿、做真正属于自己的决策，点击一次授权，由对应 **插件** 发布回原途径；同时系统对比“AI 预制稿 vs 用户最终修改发送稿”的 Diff，反向蒸馏用户偏好，让草稿越用越准。

---

## 2. 脉络神经内核（Loom Neural Graph Kernel）

> **明确边界**：Veloom **不追求兼容 Obsidian 的文件格式或语法生态**（不背 `[[wikilinks]]`、`.obsidian/` 配置或手工维护双链的包袱），只借鉴其**交互式关系图谱可视化体验**。真正的内核是 **AI 在确定性代码规则内自动构建与维护的语义属性图谱**。

### 2.1 双层分离：机器真源 vs 人类投影

```mermaid
flowchart LR
  RAW["多源原始输入<br/>文档 · 导图 · 对话 · 钉钉/插件增量"]
  EV["证据原件层<br/>evidence_records (SQLite)"]
  KERNEL["脉络神经内核 (SQLite 强类型属性图)<br/>loom_nodes · loom_edges · user_preference_rules<br/>+ 确定性规则裁决器 (Guardrails)"]
  MD["人类阅读投影<br/>开放 Markdown (L3 / L2 / L1)"]
  GRAPH["关系图谱交互投影<br/>局部 1-2 跳邻域图 + 活跃聚类总览"]
  DRAFT["子图编译式草稿引擎<br/>4 块精准子图 → action_items 预制草稿"]

  RAW --> EV --> KERNEL
  KERNEL --> MD
  KERNEL --> GRAPH
  KERNEL --> DRAFT
  MD -.->|"人工纠偏 / human_locked"| KERNEL
  GRAPH -.->|"手动改归属 / 标废弃 / human_locked"| KERNEL
```

- **底层真源（本地 `node:sqlite`）**：所有实体节点、关系边、证据引用、时间戳、置信度、权重与人工锁定状态统一存于 SQLite，支持事务一致性、乐观并发与毫秒级子图遍历。
- **上层投影（开放 Markdown + 局部图谱）**：
  - 保留用户随时可见、可复制、可手工编辑的 L3/L2/L1 Markdown 投影；
  - 图谱视图以**「局部 1–2 跳上下文邻域图」**（打开某专题/某行动卡时只看直接相关的决定、阻塞、负责人与历史前身）和**「按活跃事项过滤的聚类图」**为主，不做不可读的千节点“毛线球”。

### 2.2 节点模型（`loom_nodes`）与 6 类核心关系原语（`loom_edges`）

#### 核心节点类型（`node_type`）
- `entity`：人、组织、客户、项目、系统/模块（带规范化 `canonical_key` 与外部账号身份映射）；
- `topic`：跨时间持续演进的主题/工作线（映射到 L1 专题）；
- `fact` / `decision`：客观进展事实与已拍板结论（区分 `status: active | superseded | hypothesis | disputed`）；
- `commitment`：承诺、截止点或待办事项；
- `risk`：风险与阻塞点；
- `preference`：用户的口径规则、表达习惯、汇报结构与对外红线。

#### 6 类强类型关系原语（`relation_type`）

| 关系维度 | 边类型（Edge Types） | 语义作用与对草稿的直接价值 |
| :--- | :--- | :--- |
| **1. 演化（Evolution）** | `supersedes`、`refines`、`contradicts` | 清晰识别“哪个新方案替代了旧决定”“哪些口径仍在打架”，彻底杜绝 AI 拿过时结论起草回复 |
| **2. 先后（Temporal）** | `precedes`、`follows` | 严格锚定真实事件发生时间 `event_at`（而非采集时间 `captured_at`），准确还原事情来龙去脉 |
| **3. 归属（Ownership）** | `owned_by`、`decided_by`、`involves` | 绑定具体账号/实体身份，精确分清“我负责 / 他负责 / 我拍板 / 我知情”，避免把别人的任务错塞进我的待办 |
| **4. 主次（Salience）** | `parent_of`、`part_of`（+ `salience_score`、`urgency`、时效衰减） | 区分主线目标与枝节噪音；控制审阅中枢排序与草稿详略重点 |
| **5. 因果与依赖（Causality）** | `causes`、`blocks`、`depends_on` | 让 AI 真正看懂“为什么卡住了、卡在谁手里、顺延会产生什么连锁反应”，写出有洞察力的催办或风险汇报 |
| **6. 口径与约束（Policy）** | `governed_by` | 将特定沟通对象/项目/场景绑定到用户的 `preference` 节点（如“对外客户不透露内部排期”“向老板汇报先给结论再列三点数据”） |

每条边均携带结构化元数据：`evidence_ids[]`、`event_at`、`confidence (0~1)`、`status (active | superseded | retracted)`、`weight`、`human_locked (boolean)`。

### 2.3 确定性代码护栏（AI 在规则内推断，绝不放任幻觉）

AI 负责从多源文本中**提议（Propose）**节点与关系增量，但落库前必须经过确定性 TypeScript 规则裁决器（Graph Arbiter）校验：

1. **无证据不立论（Evidence-Mandatory）**：除用户手工录入外，任何新节点与新边必须关联至少一条有效 `evidence_id`；`confidence` 低于阈值的推断只允许以 `hypothesis` 态入库，不得直接作为既定事实写进外部草稿。
2. **时间单调护栏（Monotonic Event-Time Guard）**：如果一条旧 `event_at` 的补采记录、历史转发或晚到的会议纪要试图覆盖更新日期的生效决策，裁决器直接拒绝 `supersedes` 覆盖，改为挂接历史参考边，防止“旧闻覆盖新闻”。
3. **归属准入护栏（Account-Backed Ownership Guard）**：仅当 `owned_by` / `decided_by` 命中用户本人确定身份映射（如当前账号 `corpId:userId`、邮箱或显式别名表）时，才允许触发打断用户的 `todo` / `decision` 卡；其余进展只静默入脉络。
4. **冲突强制升级（Contradiction Escalation）**：当同一专题出现未裁决的 `contradicts` 边（例如两个权威来源给出相反结论或排期）时，禁止 AI 自行猜边起草外发，必须升级为「待拍板决策卡（`decision`）」并列举双方原件证据交由用户拍板。
5. **人工锁最高优先级（Human-Lock Precedence）**：用户在专题或图谱视图手工修改并锁定的节点状态、责任归属或口径规则（`human_locked = 1`），后续后台蒸馏不得静默覆写，仅可在检测到重大新证据冲突时发起提醒。

### 2.4 子图编译式草稿生成（Subgraph-Compiled Drafting）

高质量草稿的关键不在“把更多文档塞进上下文”，而在**精准喂给模型最小充分的结构化子图**。在生成每张预制草稿前，由代码从 SQLite 确定性编译 4 块上下文：

1. **当前生效真相块**：沿 `topic` 提取 `status = active` 的事实与决定（自动剔除被 `supersedes` 淘汰的旧版），按 `event_at` 排好演进顺序；
2. **因果与卡点块**：沿 `causes` / `blocks` / `depends_on` 遍历 1–2 跳，明确前置依赖、根因与当前阻塞方；
3. **干系人与权责块**：沿 `owned_by` / `decided_by` / `involves` 解析目标收件人与本人的关系角色（上级 / 平级 / 下属 / 外部合作方）；
4. **口径与红线块**：沿 `governed_by` 拉取命中的用户表达风格、篇幅偏好与禁说红线。

### 2.5 让草稿越用越准的飞轮：改稿 Diff 反向蒸馏（Draft-Diff Learning Loop）

后期最核心的竞争力在于让 AI 预制的草稿**越来越贴合用户真实预期**，通过 4 条闭环反馈持续校准神经内核：

1. **改稿 Diff 反向蒸馏（核心机制）**：每次用户在审阅中枢修改 AI 预制草稿并点击「授权发布」后，系统保留 `(ai_draft_payload, approved_final_payload)` 对比。后台轻量蒸馏任务分析二者实质差异（如删掉客套话、调整信息顺序、隐去内部细节、改用更稳妥的措辞），将可复用的稳定规律提炼为候选 `preference` 节点与 `governed_by` 边（在脉络中对用户完全透明，可随时查看、锁定或删除）。
2. **原样/微调采纳正反馈**：若用户未改或仅极微调即批准发送，自动提升本次命中的口径边权重与相关主题的活跃置信度。
3. **忽略/消警负样本学习**：若用户点击「忽略提醒」，记录去重指纹并降低同类低信噪比来源/模式的 `salience_score`，逐步消除无效打扰。
4. **人工图谱纠偏固化**：用户在局部关系图谱或专题内修正“谁负责 / 哪个决定已作废”，立即写为 `human_locked` 事实并同步重算关联行动卡。

### 2.6 离线回归评测体系（把准确率做成可量化工程）

继承并扩展早期 `codex/loom-evidence-study` 的回归评测思路，为脉络神经内核建立离线回放评测集（`scripts/loom-eval/`），每次迭代提示词或规则裁决器必须对比 5 项硬指标：
- **归属误判率**：把他人任务错判为“我的待办”的比例；
- **旧结论回潮率**：过期消息/转发覆盖新决策的比例；
- **噪音打扰率**：纯背景进展错误生成弹窗/待办的比例；
- **冲突漏报率**：存在矛盾口径却未触发决策卡的比例；
- **草稿高采纳率**（核心北极星指标）：用户零修改或极少修改即可直接授权发出的草稿占比。

---

## 3. 证据、行动卡与发布回执数据模型（草案）

### 3.1 证据原件（`evidence_records`）
解决“同一件事跨群聊/工单/文档被反复转述”与“同名不同人误判归属”的问题：
- `id`: 唯一证据 ID
- `loomId`: 归属脉络 ID
- `sourceType`: `"project_doc" | "mindmap" | "chat" | "plugin_dingtalk" | "plugin_mcp" | "plugin_cli"`
- `sourceInstance`: 来源实例/账号（如钉钉 `corpId:userId`、项目路径）
- `externalRefId`: 原件唯一 ID（消息 ID / 待办 ID / 听记 ID / 文件路径 + revision）
- `ownerIdentity`: 明确的负责人/作者账号映射（不单靠姓名文本猜测）
- `eventAt` / `capturedAt`: 事件发生时间 vs 采集时间
- `excerpt`: 可回查原文摘录

### 3.2 行动与预制草稿卡（`action_items`）
用户每天在「审阅中枢」真正面对的核心对象：
- `id`: 行动卡 ID
- `loomId` / `projectId`: 关联脉络与可选项目
- `kind`: `"decision"`（待本人拍板） | `"todo"`（行动待办） | `"outbound_draft"`（待发外部草稿） | `"local_draft"`（本地文档/导图修订草稿）
- `status`: `"pending_review" | "approved_dispatching" | "dispatched" | "completed" | "dismissed" | "auto_resolved"`
- `title` / `summary`: 一句话背景与为何打断用户
- `decisionOptions?`: 待拍板时的清晰选项（如“A 方案 / B 方案 / 自定义”）
- `aiDraftPayload`: AI 初始预制草稿快照（用于发布后与最终稿做 Diff 反向蒸馏）
- `draftPayload`: 当前可编辑草稿内容（Markdown 文本、消息正文或结构化修订 Ops，支持用户原地修改）
- `compiledNodeIds` / `compiledEdgeIds`: 本次起草所依赖的神经内核子图引用（支持点击查看“为何这样写”）
- `evidenceIds`: 支撑该卡片的 `evidence_records` 列表（点击可核对原件）
- `dispatchTarget?`: 结构化回发目标（`pluginId`、`actionName`、人类可读目标描述如「钉钉群 · XX 项目群 / 接收人：张三」、结构化参数）
- `fingerprint`: 幂等去重指纹（同一事项被用户忽略或原渠道已解决后不再重复弹窗）

### 3.3 发布回执（`dispatch_receipts`）
- `id` / `actionItemId` / `pluginId` / `actionName`
- `dispatchAttemptId` 在发起调用前持久化，绑定 `actionItemId`、插件、实际接收对象和用户批准的草稿版本。修改目标或正文须重新核对授权。
- `approvedAt`: 用户点击明示授权的时间戳
- `executedAt` / `status`: `"succeeded" | "failed" | "unknown"`
- `externalReceiptId`: 外部插件返回的真实回执（如钉钉消息 ID / 创建的待办 ID / 本地文件新 revision）
- `loomBackfillNote`: 反哺写回脉络的专题路径

调用已发出但连接中断，或应用在回执落库前退出时，恢复为 `unknown`。支持服务端幂等键的插件沿用同一 `dispatchAttemptId` 核对或重试。其余插件先查询原途径；无法确定是否已送达时，卡片保留待核对状态，由用户查看原件后决定是否重新发送。已取得的回执可单独重试写入脉络。

---

## 4. 插件出站分发契约（Plugin Dispatch Contract）

为了保证「任何已授权插件都能接进回发闭环」，在统一插件标准上增加可选的 `dispatchActions` 声明：
1. **入站（Sense，可定时后台跑）**：只读拉取增量与游标（如钉钉 `dws` 采集听记/待办/群消息，本地文件变更扫描）。
2. **出站（Dispatch，严禁无人值守自动跑）**：
   - 必须提供 `preview(params)`：把技术参数渲染成普通人一眼能核对的**“发到哪里、发给谁、发什么内容”**卡片；
   - 必须经过用户显式点击「授权并发布」；
   - 执行后返回标准 `{ ok, receiptId?, summary, error? }`，供 Veloom 落库并反哺脉络。

---

## 5. 首期标杆闭环（M7 最小闭环范围）

首期不贪大求全，集中跑通 **2 条高价值标杆通道** 验证端到端体验：
1. **本地文档 / 思维导图闭环**：巡检项目文档变动 + 对话 → 经脉络神经内核蒸馏更新实体与 6 类关系 → 子图编译生成修订草稿卡 → 审阅中枢预览 Diff 与依据 → 授权落盘 → 回执与改稿 Diff 反哺脉络。
2. **钉钉（`dws`）闭环**：定时增量巡检钉钉待办/听记/群聊 → 辨认原件、时间序与本人负责项 → 静默沉淀演化/因果关系进脉络 + 仅对需要本人拍板或回复的事项生成**子图编译预制草稿** → 用户微调并点击「授权通过钉钉发送/建待办」 → 调本机 `dws` 执行 → 回执与改稿 Diff 反哺脉络并自动完结该条提醒。
