import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
  type LoomChatWindowMessage,
  type LoomConsolidateReport,
  type LoomCycleProgress,
  type LoomDomainScope,
  type LoomPhase,
  type LoomSenseDeltaItem,
  type LoomSourceCheckpoint,
} from "../../shared/src/LoomTypes.js";
import type { LoomAvailableDispatchChannel } from "./DispatchRegistry.js";
import { finishCycle, readCycleReasonContext, readCycleUnits, receiveCycleInputs, type IntakeUnit } from "./FastCycleJournal.js";
import { sha256Hex } from "./Guardrails.js";
import type { LoomKernel } from "./Kernel.js";
import {
  assembleConsolidateWorkingMemory,
  assembleDistillWorkingMemory,
  assembleReasonWorkingMemory,
} from "./LoomPrompts.js";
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
import { persistPiggybackWelcomeGreetingFromSummary } from "./WelcomeGreeting.js";

export { assembleConsolidateWorkingMemory, assembleDistillWorkingMemory, assembleReasonWorkingMemory };

// ---------------------------------------------------------------------------
// Per-Space Serial Execution Lock (Scheduled Fast Cycle <-> Post-Chat Dedup)
// ---------------------------------------------------------------------------

const spaceLocks = new Map<string, Promise<void>>();
const heldSpaceLocks = new AsyncLocalStorage<Set<string>>();

export async function withSpaceSerialLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const held = heldSpaceLocks.getStore();
  if (held?.has(projectId)) {
    return fn();
  }
  const prev = spaceLocks.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  spaceLocks.set(projectId, tail);

  await prev;
  try {
    const nextHeld = new Set(held ?? []);
    nextHeld.add(projectId);
    return await heldSpaceLocks.run(nextHeld, fn);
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
  /** Optional real-time stage progress callback for UI transparency. */
  onProgress?: (progress: LoomCycleProgress) => void;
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
    const pendingUnits = cycleUnits.filter((u) => !u.distilled);
    let stage1DistillRuns = 0;
    for (const unit of cycleUnits) {
      if (unit.distilled) continue;
      const [evidence] = kernel.readEvidence([unit.evidence_id]);
      if (!evidence) throw new Error(`找不到待梳理的脉络依据：${unit.evidence_id}`);
      const delta: LoomSenseDeltaItem = { ...evidence, sourceKey: unit.source_key };
      input.onProgress?.({
        projectId: kernel.projectId,
        stage: "distill",
        current: stage1DistillRuns + 1,
        total: Math.max(1, pendingUnits.length),
        label: `正在梳理脉络 ${stage1DistillRuns + 1}/${Math.max(1, pendingUnits.length)} · ${evidence.sourceLocator.slice(0, 48)}`,
      });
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

    input.onProgress?.({
      projectId: kernel.projectId,
      stage: "reason",
      current: 1,
      total: 1,
      label: dueCyclicDocs.length > 0
        ? `正向推演与周期预热（已唤醒 ${dueCyclicDocs.length} 项周期脉络）…`
        : "正在沿线索星图正向推演待办与方案…",
    });

    const prompts = assembleReasonWorkingMemory({
      kernel,
      ...readCycleReasonContext(kernel, cycleRunId),
      availableDispatchChannels: input.availableDispatchChannels,
      dueCyclicDocs,
      cycleRunId,
    });
    const ctx = { phase: "reason" as const, cycleRunId };
    const reasonResult = await input.runner({
      ...ctx, ...prompts, allowedTools: getAllowedToolsForPhase("reason"),
      executeTool: (name, args) => executeLoomPrimitive(kernel, name, args, ctx),
    });
    const effects = finishCycle(kernel, cycleRunId);
    if (reasonResult?.summaryText) {
      persistPiggybackWelcomeGreetingFromSummary({
        kernel,
        summaryText: reasonResult.summaryText,
        now: new Date(nowIso),
      });
    }
    for (const item of dueCyclicDocs) {
      kernel.markCyclicDocTriggered(item.docId, item.cycleKey, nowIso);
      kernel.recordActivity({
        cycleRunId,
        triggerSource: input.triggerSource,
        kind: "cyclic_woken",
        title: `周期预热唤醒《${item.title}》`,
        detail: `周期 ${item.cycleKey}（距节点约 ${item.daysUntilAnchor} 天），已纳入推演`,
        docId: item.docId,
        createdAt: nowIso,
      });
    }
    kernel.recordActivity({
      cycleRunId,
      triggerSource: input.triggerSource,
      kind: "cycle_summary",
      title: input.triggerSource === "post_chat" ? "对话沉淀完成" : "脉络更新完成",
      detail: `处理新动态 ${intake.received} 条，更新文档 ${effects.touchedDocIds.length} 篇，生成待办建议 ${effects.submittedActionIds.length} 条`,
      docId: effects.touchedDocIds[0] ?? null,
      createdAt: nowIso,
    });
    input.onProgress?.({
      projectId: kernel.projectId,
      stage: "done",
      current: 1,
      total: 1,
      label: "脉络更新完成",
    });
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
    const diagnostics = kernel.analyzeGraphForConsolidation();
    const computeCorpusSig = () => {
      const docSig = kernel
        .listAllDocs()
        .map((d) => `${d.docId}:${d.updatedAt}:${d.bodyCharCount}`)
        .sort()
        .join("|");
      const linkSig = kernel
        .listDocLinks()
        .map((l) => `${l.linkId}:${l.updatedAt}:${l.strength}`)
        .sort()
        .join("|");
      return sha256Hex(`${docSig}#${linkSig}`);
    };
    const currentCorpusSig = computeCorpusSig();
    const lastConsolidatedSig = kernel.getIngestCursor("slow_gardener:last_corpus_sig")?.cursorValue ?? "";
    const hasFreshCrossSourceWork = diagnostics.hasActionableOpportunities && currentCorpusSig !== lastConsolidatedSig;

    const needsLlm =
      Boolean(params.runner) &&
      (preReport.staleDocsPendingRefresh.length > 0 ||
        preReport.generalizationReadyBuckets.length > 0 ||
        preReport.docCountAfter >= Math.floor(LOOM_MAX_DOCS * 0.85) ||
        totalCharsAfter >= Math.floor(LOOM_MAX_TOTAL_CHARS * 0.85) ||
        hasFreshCrossSourceWork);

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

    const { systemPrompt, workingMemoryPrompt } = assembleConsolidateWorkingMemory({
      kernel,
      preReport,
      totalCharsAfter,
      diagnostics,
    });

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
    kernel.setIngestCursor("slow_gardener:last_corpus_sig", computeCorpusSig());
    kernel.recordActivity({
      cycleRunId,
      triggerSource: "scheduled_slow",
      kind: "cycle_summary",
      title: "脉络整理归档完成",
      detail: `降冷 ${postReport.dormantCooledDocIds.length + preReport.dormantCooledDocIds.length} 篇，归并 ${postReport.mergedDocIds.length} 篇，重建聚落 ${postReport.clustersRebuilt} 个`,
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
