# 提案：Veloom 核心闭环（证据化蒸馏 → 审阅与预制草稿 → 授权经插件回发）

> **状态**：P0 核心主线设计草案（下一阶段优先推进，承接并收敛原 [loom-task-list.md](loom-task-list.md)）  
> **日期**：2026-12-01

---

## 1. 为什么这是 Veloom 的核心

普通 AI 工具要求用户“自己想起要做什么 → 翻资料 → 写 Prompt → 复制结果再贴回原软件”。  
Veloom 要反转这个方向：

1. **后台静默巡检与蒸馏**：定期扫描用户授权的本地文档、文件、思维导图、近期对话与外部插件渠道（如钉钉、邮件、工单），在 **「脉络」** 中沉淀并持续更新对用户处境和外界进展的理解。
2. **只把真正需要人的事推到台前**：区分“纯背景进展（静默入脉络）”与“需要你本人拍板或回复的事项（生成提醒与待办）”。
3. **草稿提前写好**：AI 基于脉络里的历史口径、风格偏好和原件证据，提前把回复正文、说明文档或修订草稿写好，附带清晰的原件出处。
4. **审阅、授权、一键回发**：用户只需检查草稿、做真正属于自己的决策，点击一次授权，由对应 **插件** 发布回原途径，并把发送回执写回脉络，形成闭环。

---

## 2. 核心数据模型（草案）

### 2.1 证据原件（`evidence_records`）
解决“同一件事跨群聊/工单/文档被反复转述”与“同名不同人误判归属”的问题：
- `id`: 唯一证据 ID
- `loomId`: 归属脉络 ID
- `sourceType`: `"project_doc" | "mindmap" | "chat" | "plugin_dingtalk" | "plugin_mcp" | "plugin_cli"`
- `sourceInstance`: 来源实例/账号（如钉钉 `corpId:userId`、项目路径）
- `externalRefId`: 原件唯一 ID（消息 ID / 待办 ID / 听记 ID / 文件路径 + revision）
- `ownerIdentity`: 明确的负责人/作者账号映射（不单靠姓名文本猜测）
- `eventAt` / `capturedAt`: 事件发生时间 vs 采集时间
- `excerpt`: 可回查原文摘录

### 2.2 行动与预制草稿卡（`action_items`）
用户每天在「审阅中枢」真正面对的核心对象：
- `id`: 行动卡 ID
- `loomId` / `projectId`: 关联脉络与可选项目
- `kind`: `"decision"`（待本人拍板） | `"todo"`（行动待办） | `"outbound_draft"`（待发外部草稿） | `"local_draft"`（本地文档/导图修订草稿）
- `status`: `"pending_review" | "approved_dispatching" | "dispatched" | "completed" | "dismissed" | "auto_resolved"`
- `title` / `summary`: 一句话背景与为何打断用户
- `decisionOptions?`: 待拍板时的清晰选项（如“A 方案 / B 方案 / 自定义”）
- `draftPayload`: 预制好的成稿内容（Markdown 文本、消息正文或结构化修订 Ops，支持用户原地修改）
- `evidenceIds`: 支撑该卡片的 `evidence_records` 列表（点击可核对原件）
- `dispatchTarget?`: 结构化回发目标（`pluginId`、`actionName`、人类可读目标描述如「钉钉群 · XX 项目群 / 接收人：张三」、结构化参数）
- `fingerprint`: 幂等去重指纹（同一事项被用户忽略或原渠道已解决后不再重复弹窗）

### 2.3 发布回执（`dispatch_receipts`）
- `id` / `actionItemId` / `pluginId` / `actionName`
- `dispatchAttemptId` 在发起调用前持久化，绑定 `actionItemId`、插件、实际接收对象和用户批准的草稿版本。修改目标或正文须重新核对授权。
- `approvedAt`: 用户点击明示授权的时间戳
- `executedAt` / `status`: `"succeeded" | "failed" | "unknown"`
- `externalReceiptId`: 外部插件返回的真实回执（如钉钉消息 ID / 创建的待办 ID / 本地文件新 revision）
- `loomBackfillNote`: 反哺写回脉络的专题路径

调用已发出但连接中断，或应用在回执落库前退出时，恢复为 `unknown`。支持服务端幂等键的插件沿用同一 `dispatchAttemptId` 核对或重试。其余插件先查询原途径；无法确定是否已送达时，卡片保留待核对状态，由用户查看原件后决定是否重新发送。已取得的回执可单独重试写入脉络。

---

## 3. 插件出站分发契约（Plugin Dispatch Contract）

为了保证「任何已授权插件都能接进回发闭环」，在统一插件标准上增加可选的 `dispatchActions` 声明：
1. **入站（Sense，可定时后台跑）**：只读拉取增量与游标（如钉钉 `dws` 采集听记/待办/群消息，本地文件变更扫描）。
2. **出站（Dispatch，严禁无人值守自动跑）**：
   - 必须提供 `preview(params)`：把技术参数渲染成普通人一眼能核对的**“发到哪里、发给谁、发什么内容”**卡片；
   - 必须经过用户显式点击「授权并发布」；
   - 执行后返回标准 `{ ok, receiptId?, summary, error? }`，供 Veloom 落库并反哺脉络。

---

## 4. 首期标杆闭环（M7 最小闭环范围）

首期不贪大求全，集中跑通 **2 条高价值标杆通道** 验证端到端体验：
1. **本地文档 / 思维导图闭环**：巡检项目文档变动 + 对话 → 蒸馏更新脉络 → 生成修订草稿卡 → 审阅中枢预览 Diff → 授权落盘 → 回写脉络。
2. **钉钉（`dws`）闭环**：定时增量巡检钉钉待办/听记/群聊 → 辨认原件与本人负责项 → 静默沉淀进展进脉络 + 仅对需要本人回复/跟进的事项生成**预制草稿** → 用户微调并点击「授权通过钉钉发送/建待办」 → 调本机 `dws` 执行 → 回执反哺脉络并自动完结该条提醒。
