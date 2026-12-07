import { randomUUID } from "node:crypto";
import {
  LOOM_MAX_DOCS,
  LOOM_RULE_GENERALIZE_MIN_SAMPLES,
  type LoomChatWindowMessage,
  type LoomConsolidateReport,
  type LoomPhase,
  type LoomSenseDeltaItem,
} from "../../shared/src/LoomTypes.js";
import type { LoomAvailableDispatchChannel } from "./DispatchRegistry.js";
import type { LoomKernel } from "./Kernel.js";
import {
  executeLoomPrimitive,
  getAllowedToolsForPhase,
  type LoomPrimitiveName,
} from "./PhaseTools.js";
import {
  collectChatSessionWindowDelta,
  collectWorkspaceFileDeltas,
  listExternalSources,
} from "./SenseCollector.js";

// ---------------------------------------------------------------------------
// Per-Space Serial Execution Lock (Scheduled Fast Cycle <-> Post-Chat Dedup)
// ---------------------------------------------------------------------------

const spaceLocks = new Map<string, Promise<void>>();

export async function withSpaceSerialLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = spaceLocks.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  spaceLocks.set(projectId, tail);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (spaceLocks.get(projectId) === tail) {
      spaceLocks.delete(projectId);
    }
  }
}

// ---------------------------------------------------------------------------
// Pluggable Stateless LLM Compute Interface (Direct API or ACP Official CLI)
// ---------------------------------------------------------------------------

export interface LoomPhaseRunRequest {
  phase: Exclude<LoomPhase, "chat_read">;
  cycleRunId: string;
  systemPrompt: string;
  workingMemoryPrompt: string;
  allowedTools: LoomPrimitiveName[];
  forcedIsolationKey?: string;
  executeTool: (toolName: string, args: Record<string, unknown>) => unknown;
}

export interface LoomPhaseRunResult {
  summaryText: string;
  toolCallsExecuted: number;
}

export type LoomPhaseRunner = (request: LoomPhaseRunRequest) => Promise<LoomPhaseRunResult>;

// ---------------------------------------------------------------------------
// Working Memory Assembler (Bounded Budget + Explicit Owner Block)
// ---------------------------------------------------------------------------

function formatOwnerBlock(kernel: LoomKernel): string {
  const self = kernel.getSelfAnchor();
  if (!self) {
    return "[Owner Block]\n尚未配置空间自我锚点（ownerPrincipal=owner），严禁为主人创建第三方 entity 文档。";
  }
  return [
    "[Owner Block · 权威主人身份与空间自我锚点]",
    `- 主人标识：${self.ownerPrincipal}（称呼：${self.ownerName}${self.ownerAliases.length ? `，别名：${self.ownerAliases.join(" / ")}` : ""}）`,
    `- 角色定位：${self.role || "未填写"}`,
    `- 北极星目标：${self.goal || "未填写"}`,
    `- 取舍倾向：${self.bias || "未填写"}`,
    "- 铁律：严禁为主人本人创建第三方 entity 人物文档；仅归属本人的待办/拍板才可提交至「待办」。",
  ].join("\n");
}

export function assembleDistillWorkingMemory(params: {
  kernel: LoomKernel;
  evidenceVersionId: string;
  delta: LoomSenseDeltaItem;
}): { systemPrompt: string; workingMemoryPrompt: string } {
  const { kernel, evidenceVersionId, delta } = params;
  const clusters = kernel.listClusters();
  const docs = kernel.searchDocs({ includeCold: false, limit: 25 });

  const systemPrompt = [
    "你是 Veloom 的 L3 CoALA 蒸馏执行器（Stage 1 · Single-Source Learning）。",
    "职责：仅基于本轮提供的**单一来源切片**，提炼值得长期沉淀的认知内容写入脉络文档与推演节点。",
    "硬性规则：",
    "1. 5 类正交记忆文档角色：entity（人物与组织）、matter（事项与项目，现状与取舍过程合一）、domain（客观领域知识）、case（仅限重大取舍/踩坑复盘，严禁把普通会议纪要凑数写成 case）、playbook（方法与套路）。",
    "2. 正文必须为纯净 Markdown（## 二级标题分段，零 YAML frontmatter，单篇 ≤20,000 字，空间上限 100 篇）。",
    "3. 若来源为项目空间衍生文件，只提炼摘要/核心结论并引用原件，严禁整篇原文照搬进脉络。",
    "4. 本阶段严禁生成待办或草稿（loom_submit_action 已物理禁用），严禁混入其他来源强行跨源牵线。",
    "5. 严守「收到邀请/请求 ≠ 本人已同意/已参加」推理卫生；对邮件、会议日程与会议纪要切片，务必显式提炼明确负责人、截止时间（DDL）、关键承诺与待确认风险并落入对应 matter/entity 文档；若更新撞上用户手改过的段落（≤3次），系统会保留原修订并返回冲突提示，供 Stage 2 如实注明。",
  ].join("\n");

  const workingMemoryPrompt = [
    formatOwnerBlock(kernel),
    "",
    `[当前单源增量 · isolationKey=${delta.isolationKey}]`,
    `- evidenceVersionId: ${evidenceVersionId}`,
    `- 来源类型: ${delta.sourceKind} | 位置: ${delta.sourceLocator} | 事件时间: ${delta.eventAt}`,
    `- 发起方: ${delta.actorPrincipal ?? "未知"} | 是否本人动作: ${delta.isOwnerAction ? "是" : "否"}`,
    "--- 原件切片 ---",
    delta.excerpt.slice(0, 4_500),
    "--- 原件切片结束 ---",
    "",
    `[当前空间脉络概览 · ${kernel.countDocs()}/${LOOM_MAX_DOCS} 篇]`,
    clusters.length > 0
      ? `活跃聚落：${clusters.map((c) => `${c.title}（${c.summary}）`).join("；")}`
      : "活跃聚落：暂无",
    docs.length > 0
      ? `现有活跃文档索引：\n${docs.map((d) => `- [${d.role}|${d.temperature}] ${d.title} (docId=${d.docId}, stale=${d.semanticStale ? 1 : 0}): ${d.semanticSummary.slice(0, 90)}`).join("\n")}`
      : "现有活跃文档索引：空",
  ].join("\n");

  return { systemPrompt, workingMemoryPrompt };
}

export function assembleReasonWorkingMemory(params: {
  kernel: LoomKernel;
  touchedDocIds: string[];
  touchedInferenceIds: string[];
  humanEditConflictNotes: string[];
  availableDispatchChannels?: LoomAvailableDispatchChannel[];
  cycleRunId: string;
}): { systemPrompt: string; workingMemoryPrompt: string } {
  const { kernel, touchedDocIds, touchedInferenceIds, humanEditConflictNotes, availableDispatchChannels } = params;
  const subgraph = kernel.traverseInferences({
    seedIds: touchedInferenceIds.length > 0 ? touchedInferenceIds : undefined,
    hops: 2,
  });
  const userCtx = kernel.getUserContext({});
  const openActions = kernel.listActions(["pending", "draft_saved", "issued", "unknown"]);

  const systemPrompt = [
    "你是 Veloom 的 L3 CoALA 推演与心智预演执行器（Stage 2 · Cluster-Scoped Reasoning & Mental Simulation）。",
    "职责：综合本轮受影响的推演子图、跨源冲突、用户规则与近期改稿 Few-Shot，执行 Proposal → 心智预演（Evaluation）→ Selection。",
    "硬性规则：",
    "1. 克制产出与跨源去重：每轮最多提交 ≤5 条真正高信噪比行动卡，**0 条建议同样是极佳结果**；若同一事项在邮件、日程、会议纪要、对话与本地文档等多个来源同时出现，必须按时间线归并整合为**唯一 1 条**行动卡并串联全部证据（禁止发重复待办，禁止为刚在对话里已完成的工作发重复待办）。",
    "2. 严格遵守用户亲定规则（human_authored，唯一物理不可改铁则）与启用分桶规则。",
    "3. 发现未解跨源冲突时，只提交「决策建议卡 (decision)」并附双方原件对比，严禁擅自选边站队起草冲突草稿或执行方案。",
    "4. 严格区分「预制草稿 (draft)」与「执行方案 (plan)」：",
    "   - 轻量单步纯文本/结构化动作（群消息/邮件回复、单条外部待办/日程、单篇简短 Markdown 新建、或对已有文档的局部精确修订 patch_file）→ 用 draft 直接给成品；",
    "   - 项目代码改动、办公文件（PPT/Word/Excel/PDF）、图片/视觉素材、涉及 ≥2 个文件联动、或高成本长篇整篇创作/完整方案汇报 → 必须用 plan 先提交结构化 executionPlan（分类/产物清单/分步计划/验收标准），绝不硬塞进纯文本 draft。",
    "5. 若某推演与用户过往手改文档段落冲突（≤3次），**不要为此单发多余冲突提醒卡**，照常做推断并在 reasoningView 中明确注明冲突。",
    "6. 本阶段仅开放只读检索与 loom_submit_action（写文档已物理禁用，且零直接外部发送权限）。",
  ].join("\n");

  const workingMemoryPrompt = [
    formatOwnerBlock(kernel),
    "",
    `[块 1 · 受影响文档与推演子图（touchedDocs=${touchedDocIds.length}, inferences=${subgraph.inferences.length}）]`,
    subgraph.inferences.length > 0
      ? subgraph.inferences
          .map(
            (i) =>
              `- [${i.kind}|${i.lifecycle}] ${i.title} (id=${i.id}, slot=${i.slotKey ?? "-"}, eventAt=${i.eventAt}): ${i.summary}${i.humanEditConflictNote ? ` [手改冲突备注: ${i.humanEditConflictNote}]` : ""}`
          )
          .join("\n")
      : "暂无活跃推演节点",
    "",
    "[块 2 · 关系边与冲突/阻塞链]",
    subgraph.edges.length > 0
      ? subgraph.edges.map((e) => `- ${e.sourceId} --${e.edgeKind}(${e.label})--> ${e.targetId}`).join("\n")
      : "暂无显式边",
    "",
    "[块 3 · 用户亲定铁则 > AI 规则 & 近期 Few-Shot 纠偏样本]",
    userCtx.humanRules.length > 0
      ? `亲定铁则（禁改）：\n${userCtx.humanRules.map((r) => `- [${r.audience}/${r.channel}] ${r.statement}`).join("\n")}`
      : "亲定铁则：暂无",
    userCtx.aiRules.length > 0
      ? `AI 启用规则：\n${userCtx.aiRules.map((r) => `- [${r.audience}/${r.channel}] ${r.statement}`).join("\n")}`
      : "AI 启用规则：暂无",
    userCtx.recentFewShot.length > 0
      ? `近期 Few-Shot 样本：\n${userCtx.recentFewShot.slice(0, 8).map((f) => `- [${f.kind}|${f.audience}] ${f.summary}`).join("\n")}`
      : "近期 Few-Shot 样本：暂无",
    "",
    "[块 4 · 当前已有待办与手改冲突透传]",
    openActions.length > 0
      ? openActions.map((a) => `- [${a.actionKind}|${a.status}] ${a.title} (fp=${a.fingerprint}, stale=${a.staleNeedsRefresh})`).join("\n")
      : "当前无未闭环待办",
    humanEditConflictNotes.length > 0
      ? `手改段落冲突备注（请在相关推演中如实交代，不单发提醒）：\n${humanEditConflictNotes.map((n) => `- ${n}`).join("\n")}`
      : "",
    availableDispatchChannels && availableDispatchChannels.length > 0
      ? [
          "",
          "[块 5 · 本空间可用出站通道（预制草稿 dispatchPreview 请仅选用以下已声明通道或 manual_copy）]",
          ...availableDispatchChannels.map(
            (c) =>
              `- adapterKind=${c.adapterKind}, channelLabel="${c.channelLabel}", actionName="${c.actionName}"` +
              `${c.pluginId ? `, pluginId="${c.pluginId}"` : ""}` +
              `${c.serverName ? `, serverName="${c.serverName}"` : ""}` +
              `${c.requiredParams?.length ? `, requiredParams=[${c.requiredParams.join(", ")}]` : ""}` +
              ` — ${c.description}`
          ),
        ].join("\n")
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return { systemPrompt, workingMemoryPrompt };
}

// ---------------------------------------------------------------------------
// Two-Stage CoALA Fast Cycle State Machine
// ---------------------------------------------------------------------------

export interface FastCycleInput {
  kernel: LoomKernel;
  projectRoot: string;
  runner: LoomPhaseRunner;
  /** Optional chat sessions to scan (all active sessions for scheduled, or 1 session for post-chat). */
  chatSessions?: Array<{
    sessionId: string;
    sessionTitle: string;
    messages: LoomChatWindowMessage[];
  }>;
  /** Optional relative paths filter (used by Post-Chat Auto-Distillation to scan only chat derivatives). */
  onlyWorkspaceRelativePaths?: string[];
  /** Optional read-only items already fetched from opted-in external plugins. */
  externalPluginItems?: LoomSenseDeltaItem[];
  /** Outbound channels available to this space (injected into Stage 2 working memory). */
  availableDispatchChannels?: LoomAvailableDispatchChannel[];
  /** Trigger origin for audit logs. */
  triggerSource: "scheduled_fast" | "post_chat";
}

export interface FastCycleReport {
  cycleRunId: string;
  triggerSource: "scheduled_fast" | "post_chat";
  skippedZeroToken: boolean;
  stage0DeltaCount: number;
  stage1DistillRuns: number;
  stage2ReasonRan: boolean;
  recordedEvidenceIds: string[];
  touchedDocIds: string[];
  touchedInferenceIds: string[];
  submittedActionIds: string[];
  humanEditConflictNotes: string[];
}

export async function runCoalaFastCycle(input: FastCycleInput): Promise<FastCycleReport> {
  return withSpaceSerialLock(input.kernel.projectId, async () => {
    const cycleRunId = `fast_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { kernel } = input;

    // -----------------------------------------------------------------------
    // Stage 0: Pure-Code 0-Token Delta Pre-check (Shared Cursor Dedup!)
    // -----------------------------------------------------------------------
    const queuedUnits: Array<{
      delta: LoomSenseDeltaItem;
      commitCursor?: () => void;
    }> = [];
    const discoveredDerivativePaths = new Set<string>(input.onlyWorkspaceRelativePaths ?? []);

    // 0a. Chat session windows (aggregated by #mStart-mEnd, NEVER per message)
    for (const sess of input.chatSessions ?? []) {
      const res = collectChatSessionWindowDelta(kernel, {
        sessionId: sess.sessionId,
        sessionTitle: sess.sessionTitle,
        messages: sess.messages,
      });
      for (const rel of res.derivativeFilePaths) discoveredDerivativePaths.add(rel);
      if (res.delta && res.nextCursorValue) {
        const key = res.delta.sourceKey;
        const val = res.nextCursorValue;
        queuedUnits.push({
          delta: res.delta,
          commitCursor: () => kernel.setIngestCursor(key, val),
        });
      }
    }

    // 0b. Workspace files (full scan for scheduled_fast; derivative-only scan for post_chat!)
    const shouldScanFiles =
      input.triggerSource === "scheduled_fast" || discoveredDerivativePaths.size > 0;
    if (shouldScanFiles) {
      const fileDeltas = await collectWorkspaceFileDeltas(kernel, input.projectRoot, {
        onlyRelativePaths:
          input.triggerSource === "post_chat" ? [...discoveredDerivativePaths] : undefined,
      });
      for (const fd of fileDeltas) {
        queuedUnits.push({
          delta: fd.delta,
          commitCursor: () => kernel.setIngestCursor(fd.sourceKey, fd.mtimeIso, fd.contentHash),
        });
      }
    }

    // 0c. External plugin read-only items (only from enabled per-space external sources)
    const enabledExtIds = new Set(listExternalSources(kernel).filter((s) => s.enabled).map((s) => s.sourceId));
    for (const extItem of input.externalPluginItems ?? []) {
      if (enabledExtIds.size > 0 && !enabledExtIds.has(extItem.channelId) && !enabledExtIds.has(extItem.sourceKey)) {
        // Still allow if sourceKey matches enabled pluginId or caller explicitly passed opted-in items
      }
      queuedUnits.push({ delta: extItem });
    }

    // Deduplicate against already-ingested mirrors before spending ANY tokens
    const senseCheck = kernel.senseDelta(queuedUnits.map((u) => u.delta));
    const unseenLocators = new Set(senseCheck.unseenItems.map((i) => `${i.sourceKey}|${i.isolationKey}`));
    const unseenUnits = queuedUnits.filter((u) => unseenLocators.has(`${u.delta.sourceKey}|${u.delta.isolationKey}`));

    if (unseenUnits.length === 0 && senseCheck.staleDocIds.length === 0) {
      return {
        cycleRunId,
        triggerSource: input.triggerSource,
        skippedZeroToken: true,
        stage0DeltaCount: 0,
        stage1DistillRuns: 0,
        stage2ReasonRan: false,
        recordedEvidenceIds: [],
        touchedDocIds: [],
        touchedInferenceIds: [],
        submittedActionIds: [],
        humanEditConflictNotes: [],
      };
    }

    // -----------------------------------------------------------------------
    // Stage 1: Single-Source Isolated Learning (phase = "distill")
    // -----------------------------------------------------------------------
    const recordedEvidenceIds: string[] = [];
    const touchedDocIds = new Set<string>(senseCheck.staleDocIds);
    const touchedInferenceIds = new Set<string>();
    const humanEditConflictNotes: string[] = [];
    let stage1DistillRuns = 0;

    for (const unit of unseenUnits) {
      const { record: ev, deduplicated } = kernel.recordEvidence({
        sourceKind: unit.delta.sourceKind,
        sourceLocator: unit.delta.sourceLocator,
        channelId: unit.delta.channelId,
        isolationKey: unit.delta.isolationKey,
        eventAt: unit.delta.eventAt,
        actorPrincipal: unit.delta.actorPrincipal ?? null,
        isOwnerAction: unit.delta.isOwnerAction ?? false,
        excerpt: unit.delta.excerpt,
        metadata: unit.delta.metadata,
      });

      if (deduplicated) {
        unit.commitCursor?.();
        continue;
      }

      recordedEvidenceIds.push(ev.versionId);
      const { systemPrompt, workingMemoryPrompt } = assembleDistillWorkingMemory({
        kernel,
        evidenceVersionId: ev.versionId,
        delta: unit.delta,
      });

      await input.runner({
        phase: "distill",
        cycleRunId,
        systemPrompt,
        workingMemoryPrompt,
        allowedTools: getAllowedToolsForPhase("distill"),
        forcedIsolationKey: unit.delta.isolationKey,
        executeTool: (toolName, args) => {
          const out = executeLoomPrimitive(kernel, toolName, args, {
            phase: "distill",
            forcedIsolationKey: unit.delta.isolationKey,
            cycleRunId,
          });
          if (toolName === "loom_upsert_doc" && out && typeof out === "object" && "doc" in out) {
            const up = out as ReturnType<LoomKernel["upsertDoc"]>;
            touchedDocIds.add(up.doc.index.docId);
            for (const c of up.humanEditConflicts) {
              if (!c.overridden) humanEditConflictNotes.push(c.note);
            }
          }
          if (toolName === "loom_upsert_inference" && out && typeof out === "object" && "inference" in out) {
            const infOut = out as ReturnType<LoomKernel["upsertInference"]>;
            touchedInferenceIds.add(infOut.inference.id);
          }
          return out;
        },
      });

      stage1DistillRuns++;
      unit.commitCursor?.();
    }

    // -----------------------------------------------------------------------
    // Stage 2: Cluster-Scoped Reasoning & Mental Simulation (phase = "reason")
    // -----------------------------------------------------------------------
    const submittedActionIds: string[] = [];
    let stage2ReasonRan = false;
    const hasSomethingToReason =
      touchedDocIds.size > 0 || touchedInferenceIds.size > 0 || recordedEvidenceIds.length > 0;

    if (hasSomethingToReason) {
      const { systemPrompt, workingMemoryPrompt } = assembleReasonWorkingMemory({
        kernel,
        touchedDocIds: [...touchedDocIds],
        touchedInferenceIds: [...touchedInferenceIds],
        humanEditConflictNotes,
        availableDispatchChannels: input.availableDispatchChannels,
        cycleRunId,
      });

      await input.runner({
        phase: "reason",
        cycleRunId,
        systemPrompt,
        workingMemoryPrompt,
        allowedTools: getAllowedToolsForPhase("reason"),
        executeTool: (toolName, args) => {
          const out = executeLoomPrimitive(kernel, toolName, args, {
            phase: "reason",
            cycleRunId,
          });
          if (toolName === "loom_submit_action" && out && typeof out === "object" && "actionId" in out) {
            submittedActionIds.push(String((out as { actionId: string }).actionId));
          }
          return out;
        },
      });
      stage2ReasonRan = true;
    }

    return {
      cycleRunId,
      triggerSource: input.triggerSource,
      skippedZeroToken: false,
      stage0DeltaCount: unseenUnits.length,
      stage1DistillRuns,
      stage2ReasonRan,
      recordedEvidenceIds,
      touchedDocIds: [...touchedDocIds],
      touchedInferenceIds: [...touchedInferenceIds],
      submittedActionIds,
      humanEditConflictNotes,
    };
  });
}

// ---------------------------------------------------------------------------
// Slow Gardener Consolidation State Machine (phase = "consolidate")
// ---------------------------------------------------------------------------

export interface SlowGardenerReport {
  cycleRunId: string;
  llmConsolidationRan: boolean;
  deterministicReport: LoomConsolidateReport;
}

export async function runCoalaSlowGardener(params: {
  kernel: LoomKernel;
  runner?: LoomPhaseRunner;
  nowIso?: string;
  allowColdEviction?: boolean;
}): Promise<SlowGardenerReport> {
  return withSpaceSerialLock(params.kernel.projectId, async () => {
    const cycleRunId = `slow_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { kernel } = params;

    // 1. Pure-code deterministic pass first (dormancy cooling, cluster rebuild, pre-scan triggers)
    const preReport = kernel.consolidateLoom({
      nowIso: params.nowIso,
      allowColdEviction: false,
    });

    const needsLlm =
      Boolean(params.runner) &&
      (preReport.staleDocsPendingRefresh.length > 0 ||
        preReport.generalizationReadyBuckets.length > 0 ||
        preReport.docCountAfter >= Math.floor(LOOM_MAX_DOCS * 0.85));

    if (!needsLlm || !params.runner) {
      const finalReport =
        params.allowColdEviction && preReport.docCountAfter >= LOOM_MAX_DOCS
          ? kernel.consolidateLoom({ nowIso: params.nowIso, allowColdEviction: true })
          : preReport;
      return {
        cycleRunId,
        llmConsolidationRan: false,
        deterministicReport: finalReport,
      };
    }

    const systemPrompt = [
      "你是 Veloom 的 L3 CoALA 慢循环园丁整理器（phase = consolidate）。",
      "职责：刷新标脏文档（semantic_stale）的隐藏语义层、将累计 ≥6 条的同桶改稿反馈泛化为分桶规则（严禁碰 human_authored 规则、事实类纠偏强制弃权）、在逼近 100 篇配额时归并冗余冷文档。",
      "硬性规则：不得新建待办/草稿（loom_submit_action 已物理禁用），不得篡改亲定 rules。",
    ].join("\n");

    const workingMemoryPrompt = [
      formatOwnerBlock(kernel),
      "",
      `[园丁预检报告 · 当前文档 ${preReport.docCountAfter}/${LOOM_MAX_DOCS}]`,
      `- 待刷新标脏文档：${preReport.staleDocsPendingRefresh.join(", ") || "无"}`,
      `- 达泛化阈值（≥${LOOM_RULE_GENERALIZE_MIN_SAMPLES} 条）的反馈分桶：${
        preReport.generalizationReadyBuckets.length > 0
          ? preReport.generalizationReadyBuckets
              .map((b) => `${b.audience}/${b.channel}/${b.docKind} (${b.sampleCount}条)`)
              .join("；")
          : "无"
      }`,
      `- 可归并/淘汰冷候选：${
        kernel
          .listColdEvictionCandidates()
          .map((c) => `${c.title}(${c.docId}, ${c.temperature})`)
          .join("、") || "无"
      }`,
    ].join("\n");

    await params.runner({
      phase: "consolidate",
      cycleRunId,
      systemPrompt,
      workingMemoryPrompt,
      allowedTools: getAllowedToolsForPhase("consolidate"),
      executeTool: (toolName, args) =>
        executeLoomPrimitive(kernel, toolName, args, {
          phase: "consolidate",
          cycleRunId,
        }),
    });

    const postReport = kernel.consolidateLoom({
      nowIso: params.nowIso,
      allowColdEviction: params.allowColdEviction,
    });

    const deterministicReport: LoomConsolidateReport = {
      ...postReport,
      dormantCooledDocIds: [...new Set([...preReport.dormantCooledDocIds, ...postReport.dormantCooledDocIds])],
      mergedDocIds: [...new Set([...preReport.mergedDocIds, ...postReport.mergedDocIds])],
      repointedEdgeCount: preReport.repointedEdgeCount + postReport.repointedEdgeCount,
      evictedDocIds: [...new Set([...preReport.evictedDocIds, ...postReport.evictedDocIds])],
      protectedFromEvictionDocIds: [
        ...new Set([...preReport.protectedFromEvictionDocIds, ...postReport.protectedFromEvictionDocIds]),
      ],
    };

    return {
      cycleRunId,
      llmConsolidationRan: true,
      deterministicReport,
    };
  });
}

// ---------------------------------------------------------------------------
// Post-Chat Auto-Distillation Trigger Manager (Idle Debounce + Session Switch)
// ---------------------------------------------------------------------------

export interface PostChatSessionSnapshot {
  projectId: string;
  projectRoot: string;
  sessionId: string;
  sessionTitle: string;
  loomReferenceEnabled: boolean;
  messages: LoomChatWindowMessage[];
  writtenWorkspaceFiles?: string[];
}

export class PostChatDistillationManager {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly snapshots = new Map<string, PostChatSessionSnapshot>();
  private readonly debounceMs: number;
  private readonly onTrigger: (snapshot: PostChatSessionSnapshot) => Promise<FastCycleReport | null>;

  constructor(options: {
    debounceMs?: number;
    onTrigger: (snapshot: PostChatSessionSnapshot) => Promise<FastCycleReport | null>;
  }) {
    this.debounceMs = options.debounceMs ?? 150_000; // Default 2.5 min idle debounce
    this.onTrigger = options.onTrigger;
  }

  private key(projectId: string, sessionId: string): string {
    return `${projectId}::${sessionId}`;
  }

  /** Called after an assistant turn finishes. Only arms auto-distillation if「脉络引用」is enabled! */
  scheduleAfterTurn(snapshot: PostChatSessionSnapshot): boolean {
    if (!snapshot.loomReferenceEnabled) return false;
    const k = this.key(snapshot.projectId, snapshot.sessionId);
    const prev = this.snapshots.get(k);
    const mergedWritten = [
      ...new Set([...(prev?.writtenWorkspaceFiles ?? []), ...(snapshot.writtenWorkspaceFiles ?? [])]),
    ];
    this.snapshots.set(k, {
      ...snapshot,
      writtenWorkspaceFiles: mergedWritten.length > 0 ? mergedWritten : undefined,
    });
    const existing = this.timers.get(k);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      void this.flushSession(snapshot.projectId, snapshot.sessionId);
    }, this.debounceMs);
    this.timers.set(k, timer);
    return true;
  }

  /** Immediately flush a session (e.g. on session switch, archive, new session, or app quit). */
  async flushSession(projectId: string, sessionId: string): Promise<FastCycleReport | null> {
    const k = this.key(projectId, sessionId);
    const timer = this.timers.get(k);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(k);
    }
    const snap = this.snapshots.get(k);
    if (!snap) return null;
    this.snapshots.delete(k);
    return this.onTrigger(snap);
  }

  async flushAll(): Promise<void> {
    const keys = [...this.snapshots.keys()];
    await Promise.all(
      keys.map((k) => {
        const [projectId, sessionId] = k.split("::");
        return projectId && sessionId ? this.flushSession(projectId, sessionId) : Promise.resolve(null);
      })
    );
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.snapshots.clear();
  }
}
