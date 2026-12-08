import { randomUUID } from "node:crypto";
import {
  LOOM_MAX_DOC_CHARS,
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
  LOOM_RULE_GENERALIZE_MIN_SAMPLES,
  type LoomChatWindowMessage,
  type LoomConsolidateReport,
  type LoomDomainScope,
  type LoomPhase,
  type LoomSenseDeltaItem,
  type LoomSourceCheckpoint,
} from "../../shared/src/LoomTypes.js";
import type { LoomAvailableDispatchChannel } from "./DispatchRegistry.js";
import { finishCycle, readCycleReasonContext, readCycleUnits, receiveCycleInputs, type IntakeUnit } from "./FastCycleJournal.js";
import type { LoomKernel } from "./Kernel.js";
import { formatRhythmSummary, type DueCyclicDoc } from "./KernelCadence.js";
import { DOC_LINK_KIND_LABEL } from "./KernelDocLinks.js";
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
  images?: Array<{ mimeType: string; dataBase64: string }>;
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
  const docs = kernel.searchDocs({ includeCold: false, limit: 40 });
  const totalChars = kernel.countTotalDocChars();

  const systemPrompt = [
    "你是 Veloom 的 L3 CoALA 蒸馏执行器（Stage 1 · Single-Source Learning）。",
    "职责：仅基于本轮提供的**单一来源切片**，提炼值得长期沉淀的认知内容写入脉络文档、文档线索关联与推演节点。",
    "硬性规则：",
    "1. 5 类正交记忆文档角色：entity（人物与组织）、matter（持续推进的事项与项目）、domain（客观领域知识）、case（重大取舍/踩坑复盘，严禁把普通例会凑数写成 case）、playbook（可复用的方法、口径、打法与套路）。",
    `2. 容量边界：正文必须为纯净 Markdown（## 二级标题分段，零 YAML frontmatter），单篇防爆上限 ${LOOM_MAX_DOC_CHARS.toLocaleString()} 字，全库上限 ${LOOM_MAX_DOCS} 篇且总字数 ≤ ${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字。`,
    "3. **脉络与产出严格分离铁则**：单期周报（如 W48/W49 周报）、月报正文、汇报 PPT 原文、会议逐字稿等属于「产出」或原始记录，**严禁直接作为独立脉络文档入库**；仅允许从中提炼可复用的口径打法（playbook）、踩坑优化项（case）、人物关注点（entity）与真正需要推进的业务事项（matter）。",
    "4. **滚动常青写法 & 防重查重**：新建非人物文档前务必先调用 `loom_search_docs` 查重，能归并入旧文档绝不另起炉灶；更新已有文档时，正文主体永远直接覆盖为**当下唯一最新真相**（禁止不断在文末堆叠按月流水账），仅在出现重大判断翻转或组织变更时于文末用极简 `## 关键演变` 留 1–2 行转折原因。人物的真名、英文名与花名请沉淀进同一篇 `entity` 文档的 `entityKeys` 别名列表。",
    "5. **正向线索编织（克制强关联）**：当两篇脉络文档之间存在明确的归属、负责、前置依赖、制约冲突、复盘警示或周期沿袭关系时，调用 `loom_link_docs` 建立强语义线索边（每篇克制保留 2–5 条核心强关系，禁止画空泛的“一般相关”噪音边）。",
    "6. **生命节律与高敏标注**：按实际性质标注 `cadence`：`evergreen`（常青滚动，如核心人物/方法/长期职责）、`one_off`（一次性阶段项目）或 `cyclic`（明确具备周/月/季/半年/年度复现特征的业务规律，如周报口径、半年度人才盘点、年度预算，并填写 `rhythm` 周期与预热天数；不要把一次性事件臆测为周期）。涉及薪酬、绩效评级、人事变动/裁员酝酿或私人隐私等高敏背景，请标注 `sensitivity: 'confidential'`（可供内部推理理解，严禁外泄到对外草稿）。",
    "7. 脉络以完整独立个体视角统一沉淀，不在记忆层人为割裂工作与个人；本阶段严禁生成待办或草稿（loom_submit_action 已物理禁用），并严守「收到邀请/请求 ≠ 本人已同意/已参加」推理卫生。",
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
    `[当前脉络容量 · ${kernel.countDocs()}/${LOOM_MAX_DOCS} 篇 · ${totalChars.toLocaleString()}/${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字]`,
    clusters.length > 0
      ? `活跃聚落：${clusters.map((c) => `${c.title}（${c.summary}）`).join("；")}`
      : "活跃聚落：暂无",
    docs.length > 0
      ? `现有活跃文档索引（前 ${docs.length} 篇，新建前请先查重）：\n${docs.map((d) => `- [${d.role}|${d.temperature}|${d.cadence}${d.sensitivity === "confidential" ? "|高敏" : ""}] ${d.title} (docId=${d.docId}, stale=${d.semanticStale ? 1 : 0}): ${d.semanticSummary.slice(0, 80)}`).join("\n")}`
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
  dueCyclicDocs?: DueCyclicDoc[];
  cycleRunId: string;
}): { systemPrompt: string; workingMemoryPrompt: string } {
  const { kernel, touchedDocIds, touchedInferenceIds, humanEditConflictNotes, availableDispatchChannels, dueCyclicDocs = [] } = params;
  const seedDocIds = [...new Set([...touchedDocIds, ...dueCyclicDocs.map((d) => d.docId)])];
  const docNeighbors = kernel.getDocLinkNeighbors(seedDocIds, 1, 10);
  const allRelevantDocIds = [...new Set([...seedDocIds, ...docNeighbors.neighborDocIds])];
  const subgraph = kernel.traverseInferences({
    seedIds: touchedInferenceIds.length > 0 ? touchedInferenceIds : undefined,
    hops: 2,
  });
  const userCtx = kernel.getUserContext({});
  const openActions = kernel.listActions(["pending", "draft_saved", "issued", "unknown"]);
  const docTitleById = new Map<string, string>();
  const docLines = allRelevantDocIds.flatMap((id) => {
    const doc = kernel.readDoc(id, "semantic");
    if (!doc) return [];
    docTitleById.set(id, doc.index.title);
    const isNeighbor = !seedDocIds.includes(id);
    const sens = doc.semantics.sensitivity === "confidential" ? "[高敏·禁外发引用]" : "";
    const tag = isNeighbor ? "[1跳关联线索]" : "[本轮触发文档]";
    return [`- ${tag}${sens} ${doc.index.title} (${doc.index.role}, docId=${id}): ${doc.semantics.semanticSummary.slice(0, 220)}`];
  });

  const systemPrompt = [
    "你是 Veloom 的 L3 CoALA 推演与心智预演执行器（Stage 2 · Cluster-Scoped Reasoning & Mental Simulation）。",
    "职责：综合本轮受影响的文档及其星图线索邻居、周期预热信号、推演子图、用户规则与近期改稿 Few-Shot，正向推演并提前准备好高信噪比的待办、决策建议、草稿或执行方案。",
    "硬性规则：",
    "1. 克制产出与跨源去重：每轮最多提交 ≤5 条真正高信噪比行动卡，**0 条建议同样是极佳结果**；同一事项跨来源出现须归并为唯一 1 条行动卡（禁止重复发待办，禁止为刚完成的事项重复发待办）。",
    "2. 严格遵守用户亲定规则（human_authored，物理不可改铁则）与启用分桶规则。",
    "3. 发现未解跨源冲突时，只提交「决策建议卡 (decision)」并附双方原件对比，严禁擅自选边站队起草冲突草稿或执行方案。",
    "4. 严格区分「预制草稿 (draft)」与「执行方案 (plan)」：",
    "   - 轻量单步纯文本/结构化动作（群消息/邮件回复、周报/月报初稿、单条外部待办/日程、局部精确修订 patch_file）→ 用 draft 直接给成品；",
    "   - 项目代码改动、办公文件（PPT/Word/Excel/PDF）、图片/视觉素材、涉及 ≥2 个文件联动、或高成本长篇/完整方案（如半年度人才盘点启动方案）→ 必须用 plan 提交结构化 executionPlan。",
    "5. 若某推演与用户过往手改文档段落冲突（≤3次），**不要为此单发多余冲突提醒卡**，照常做推断并在 reasoningView 中明确注明冲突。",
    "6. **高敏防外泄与外发隔离铁则**：标记为 `[高敏·禁外发引用]` 的脉络文档（如薪酬、绩效评级、人事变动、私人隐私）仅供你内部理解背景与生成仅限本人查看的待办/决策，**严禁将其具体事实直接引用或泄露到任何对外发送的 draft（邮件/群消息）或公开 plan 文本中**；选择外发通道时须严格遵守账号与对象匹配（工作/个人外发通道不混用）。",
    "7. 本阶段仅开放只读检索与 loom_submit_action（写文档已物理禁用，且零直接外部发送权限）。",
  ].join("\n");

  const workingMemoryPrompt = [
    formatOwnerBlock(kernel),
    ...(dueCyclicDocs.length > 0
      ? [
          "",
          `[周期节律预热唤醒（${dueCyclicDocs.length} 项进入提前准备窗口）]`,
          ...dueCyclicDocs.map(
            (d) =>
              `- 《${d.title}》(docId=${d.docId}, ${d.role}) · ${formatRhythmSummary("cyclic", d.rhythm)} · 周期=${d.cycleKey}（距节点约 ${d.daysUntilAnchor} 天）。请结合其下方关联线索（相关负责人、过往复盘、方法口径与近期进展），判断是否应提前准备本期启动方案、草稿或待办。`
          ),
        ]
      : []),
    "",
    `[块 1 · 本轮触发文档、1 跳线索邻居与推演子图（touchedDocs=${touchedDocIds.length}, totalDocs=${allRelevantDocIds.length}, inferences=${subgraph.inferences.length}）]`,
    ...docLines,
    subgraph.inferences.length > 0
      ? subgraph.inferences
          .map(
            (i) =>
              `- [${i.kind}|${i.lifecycle}] ${i.title} (id=${i.id}, slot=${i.slotKey ?? "-"}, eventAt=${i.eventAt}): ${i.summary}${i.humanEditConflictNote ? ` [手改冲突备注: ${i.humanEditConflictNote}]` : ""}`
          )
          .join("\n")
      : "暂无活跃推演节点",
    "",
    "[块 2 · 文档线索关联网与推演关系边]",
    docNeighbors.links.length > 0
      ? docNeighbors.links
          .map(
            (l) =>
              `- 《${docTitleById.get(l.sourceDocId) ?? l.sourceDocId}》 --${l.label || DOC_LINK_KIND_LABEL[l.linkKind]}(${l.linkKind})--> 《${docTitleById.get(l.targetDocId) ?? l.targetDocId}》`
          )
          .join("\n")
      : "暂无显式文档线索边",
    subgraph.edges.length > 0
      ? subgraph.edges.map((e) => `- ${e.sourceId} --${e.edgeKind}(${e.label})--> ${e.targetId}`).join("\n")
      : "",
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

export interface FastCycleWorkspaceSource {
  projectId: string;
  name: string;
  path: string;
  domainScope: LoomDomainScope;
  scopeInstruction?: string;
}

export function listOptedInWorkspaceSources(
  kernel: LoomKernel,
  projects: readonly { id: string; name: string; path: string }[]
): FastCycleWorkspaceSource[] {
  const sources = listExternalSources(kernel).filter((source) => source.sourceType === "workspace");
  return projects.flatMap((project) => {
    const source = sources.find((entry) => entry.sourceId === `workspace:${project.id}`)
      ?? sources.find((entry) => entry.pluginId === project.path);
    return source?.enabled
      ? [{ projectId: project.id, name: project.name, path: project.path, domainScope: source.domainScope ?? "work", scopeInstruction: source.scopeInstruction }]
      : [];
  });
}

export interface FastCycleInput {
  kernel: LoomKernel;
  projectRoot?: string;
  /** Opted-in workspace folders to scan incrementally into the unified personal Loom. */
  workspaceSources?: FastCycleWorkspaceSource[];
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
  /** Optional desktop-layer loader for multimodal images attached to a single evidence slice. */
  loadEvidenceImages?: (evidence: import("../../shared/src/LoomTypes.js").LoomEvidenceRecord) => Promise<Array<{ mimeType: string; dataBase64: string }>>;
  /** Optional explicit clock ISO timestamp (used by temporal cyclic wakeup & tests). */
  nowIso?: string;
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
  wokenCyclicDocIds?: string[];
  recordedEvidenceIds: string[];
  touchedDocIds: string[];
  touchedInferenceIds: string[];
  submittedActionIds: string[];
  humanEditConflictNotes: string[];
}

export async function runCoalaFastCycle(input: FastCycleInput): Promise<FastCycleReport> {
  return withSpaceSerialLock(input.kernel.projectId, async () => {
    const { kernel } = input;
    const units: IntakeUnit[] = [];
    const cursorOnly: LoomSourceCheckpoint[] = [];
    const derivativePaths = new Set<string>(input.onlyWorkspaceRelativePaths ?? []);
    const batchSeen = new Set<string>();
    const sessions = [...(input.chatSessions ?? [])];
    // Anchor existing numeric cursors before looking at their copied messages in new branches.
    const legacySessions = new Set(sessions.filter((s) => /^\d+$/.test(
      kernel.getIngestCursor(`chat_session:${s.sessionId}`)?.cursorValue ?? ""
    )).map((s) => s.sessionId));
    sessions.sort((a, b) => Number(legacySessions.has(b.sessionId)) - Number(legacySessions.has(a.sessionId)));
    for (const session of sessions) {
      const found = collectChatSessionWindowDelta(kernel, session, batchSeen);
      for (const path of found.derivativeFilePaths) derivativePaths.add(path);
      if (!found.nextCursorValue) continue;
      const checkpoint = { sourceKey: `chat_session:${session.sessionId}`, cursorValue: found.nextCursorValue };
      if (found.delta) units.push({ delta: found.delta, checkpoint });
      else cursorOnly.push(checkpoint);
    }
    if (input.workspaceSources !== undefined) {
      const scheduled = input.triggerSource === "scheduled_fast";
      for (const ws of input.workspaceSources) {
        if (!scheduled && (!derivativePaths.size || ws.path !== input.projectRoot)) continue;
        const files = await collectWorkspaceFileDeltas(kernel, ws.path, {
          onlyRelativePaths: scheduled ? undefined : [...derivativePaths],
          workspaceId: ws.projectId,
          workspaceName: ws.name,
          domainScope: ws.domainScope,
          scopeInstruction: ws.scopeInstruction,
        });
        for (const file of files) {
          units.push({
            delta: file.delta,
            checkpoint: { sourceKey: file.sourceKey, cursorValue: file.nextCursorValue, contentHash: file.contentHash },
          });
        }
      }
    } else if ((input.triggerSource === "scheduled_fast" || derivativePaths.size) && input.projectRoot) {
      const files = await collectWorkspaceFileDeltas(kernel, input.projectRoot, {
        onlyRelativePaths: input.triggerSource === "post_chat" ? [...derivativePaths] : undefined,
      });
      for (const file of files) {
        units.push({
          delta: file.delta,
          checkpoint: { sourceKey: file.sourceKey, cursorValue: file.nextCursorValue, contentHash: file.contentHash },
        });
      }
    }
    for (const delta of input.externalPluginItems ?? []) units.push({ delta });
    const nowIso = input.nowIso ?? new Date().toISOString();
    const dueCyclicDocs = kernel.findDueCyclicDocs(nowIso);
    if (dueCyclicDocs.length > 0) {
      kernel.warmDueCyclicDocs(dueCyclicDocs, nowIso);
    }
    const staleDocIds = [...new Set([...kernel.senseDelta().staleDocIds, ...dueCyclicDocs.map((d) => d.docId)])];
    const intake = receiveCycleInputs(kernel, `fast_${randomUUID().replace(/-/g, "").slice(0, 12)}`, units,
      cursorOnly, staleDocIds);
    const cycleRunId = intake.cycleId;
    if (!intake.active) {
      return {
        cycleRunId, triggerSource: input.triggerSource, skippedZeroToken: true, stage0DeltaCount: 0,
        stage1DistillRuns: 0, stage2ReasonRan: false, wokenCyclicDocIds: [], recordedEvidenceIds: [], touchedDocIds: [],
        touchedInferenceIds: [], submittedActionIds: [], humanEditConflictNotes: [],
      };
    }

    const cycleUnits = readCycleUnits(kernel, cycleRunId);
    let stage1DistillRuns = 0;
    for (const unit of cycleUnits) {
      if (unit.distilled) continue;
      const [evidence] = kernel.readEvidence([unit.evidence_id]);
      if (!evidence) throw new Error(`找不到待蒸馏的证据：${unit.evidence_id}`);
      const delta: LoomSenseDeltaItem = { ...evidence, sourceKey: unit.source_key };
      const prompts = assembleDistillWorkingMemory({ kernel, evidenceVersionId: unit.evidence_id, delta });
      const images = await input.loadEvidenceImages?.(evidence);
      const ctx = { phase: "distill" as const, cycleRunId, forcedIsolationKey: delta.isolationKey };
      await input.runner({
        ...ctx, ...prompts, images: images?.length ? images : undefined, allowedTools: getAllowedToolsForPhase("distill"),
        executeTool: (name, args) => executeLoomPrimitive(kernel, name, args, ctx),
      });
      kernel.db.prepare("UPDATE loom_fast_units SET distilled = 1 WHERE project_id = ? AND evidence_id = ?")
        .run(kernel.projectId, unit.evidence_id);
      stage1DistillRuns++;
    }

    const prompts = assembleReasonWorkingMemory({
      kernel,
      ...readCycleReasonContext(kernel, cycleRunId),
      availableDispatchChannels: input.availableDispatchChannels,
      dueCyclicDocs,
      cycleRunId,
    });
    const ctx = { phase: "reason" as const, cycleRunId };
    await input.runner({
      ...ctx, ...prompts, allowedTools: getAllowedToolsForPhase("reason"),
      executeTool: (name, args) => executeLoomPrimitive(kernel, name, args, ctx),
    });
    const effects = finishCycle(kernel, cycleRunId);
    for (const item of dueCyclicDocs) {
      kernel.markCyclicDocTriggered(item.docId, item.cycleKey, nowIso);
    }
    return {
      cycleRunId, triggerSource: input.triggerSource, skippedZeroToken: false, stage0DeltaCount: intake.received,
      stage1DistillRuns, stage2ReasonRan: true, wokenCyclicDocIds: dueCyclicDocs.map((d) => d.docId),
      recordedEvidenceIds: cycleUnits.map((unit) => unit.evidence_id), ...effects,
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

    const totalCharsAfter = preReport.totalCharsAfter ?? kernel.countTotalDocChars();
    const needsLlm =
      Boolean(params.runner) &&
      (preReport.staleDocsPendingRefresh.length > 0 ||
        preReport.generalizationReadyBuckets.length > 0 ||
        preReport.docCountAfter >= Math.floor(LOOM_MAX_DOCS * 0.85) ||
        totalCharsAfter >= Math.floor(LOOM_MAX_TOTAL_CHARS * 0.85));

    if (!needsLlm || !params.runner) {
      const finalReport =
        params.allowColdEviction &&
        (preReport.docCountAfter >= LOOM_MAX_DOCS || totalCharsAfter > LOOM_MAX_TOTAL_CHARS)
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
      `职责：刷新标脏文档（semantic_stale）的隐藏语义层、将累计 ≥6 条的同桶改稿反馈泛化为分桶规则（严禁碰 human_authored 规则、事实类纠偏强制弃权）、维护强语义文档线索边（loom_link_docs）、在逼近 ${LOOM_MAX_DOCS} 篇或 ${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字配额时归并冗余的一次性冷文档（严禁淘汰常青/周期文档）。`,
      "硬性规则：不得新建待办/草稿（loom_submit_action 已物理禁用），不得篡改亲定 rules。",
    ].join("\n");

    const workingMemoryPrompt = [
      formatOwnerBlock(kernel),
      "",
      `[园丁预检报告 · 当前容量 ${preReport.docCountAfter}/${LOOM_MAX_DOCS} 篇 · ${totalCharsAfter.toLocaleString()}/${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字]`,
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
