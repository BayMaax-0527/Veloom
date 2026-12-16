import {
  GLOBAL_LOOM_ID,
  type LoomDocSummaryCard,
  type LoomSelfAnchor,
} from "../../../shared/src/LoomTypes.js";
import type {
  CoreDocument,
  CoreProposal,
  CoreRevision,
  CoreState,
  CoreProgress,
  SourceCoverage,
} from "../../../shared/src/LoomCoreTypes.js";
import {
  documentId,
  libraryTitle,
  safeCaption,
  sensitiveDocuments,
} from "../../../shared/src/LibraryAccess.js";

export { matterCaption } from "../../../shared/src/WelcomeGreetingHelpers.js";

export function isSensitiveMatter(doc: CoreDocument) {
  return !!doc.risk || !!doc.lookback?.risk || doc.proposals.some((p) => !!p.risk);
}

/** Readable catalog excerpts only. Original quotations and the editor remain verbatim. */
export function memoryExcerpt(body: string, size = 120) {
  const summary = body
    .slice(0, size * 3)
    .replace(/^\s*\|?[-:\s|]+\|?\s*$/gm, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*•]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
    .replace(/(\*\*|__|~~|\x60)(.+?)\1/g, "$2")
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(summary);
  return chars.length > size ? chars.slice(0, size).join("") + "…" : summary;
}

/** The editor must retain an authorized, deliberately emptied document so
 * history can restore it. Model attachments have stricter requirements. */
export function visibleLibrary(state: CoreState) {
  const sources = new Map<string, string>();
  for (const item of state.options.sources ?? []) {
    sources.set(item.source, sources.has(item.source) ? "" : item.domain);
  }
  function unique<T extends { id: string }>(items?: T[]) {
    if (!state.options.enabled || !items) return [];
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const item of items) {
      if (seen.has(item.id)) duplicates.add(item.id);
      seen.add(item.id);
    }
    return items.filter((item) => item.id && !duplicates.has(item.id));
  }
  const library = unique(state.library).filter(
    (d) =>
      documentId.test(d.id) &&
      d.status !== "restricted" &&
      d.evidence.every((e) => sources.get(e.source) === d.domain) &&
      (!d.retainedSources || d.retainedSources.every((s) => sources.get(s) === d.domain))
  );
  const domains = new Map(library.map((d) => [d.id, d.domain]));
  const matters = unique(state.matters).filter(
    (m) =>
      /^track:[a-f0-9]{32}$/.test(m.id) &&
      m.documentRefs.every((r) => domains.get(r.id) === m.domain) &&
      m.timeline.every((t) => domains.get(t.ref.id) === m.domain)
  );
  return { library, matters };
}

export function changedPreview(doc: CoreDocument) {
  return doc.proposals.some((p) => p.state === "changed");
}

export function verifiedSummary(doc: CoreDocument) {
  const completed = doc.verifiedActions;
  if (!completed?.length) return "";
  if (completed.length > 1) return completed.length + " 项签发结果已核验";
  return completed[0] === "patch" ? "文件修改已核验" : "已在已发送邮件中核验回复";
}
export function judgmentText(doc: CoreDocument) {
  const status = verifiedSummary(doc);
  const label = changedPreview(doc) ? "上次更新时的判断" : status ? "签发前判断" : "";
  return [status, label, doc.conclusion].filter(Boolean).join(" · ");
}

/** A projection for existing search, onboarding, composer, welcome cards and breadcrumbs. No file paths. */
export interface LoomWorkspaceSnapshot extends CoreState {
  docs: LoomDocSummaryCard[];
  libraryCards: LoomDocSummaryCard[];
  selfAnchor: LoomSelfAnchor | null;
  spaceDir: null;
  activities: [];
}
export function toSnapshot(state: CoreState): LoomWorkspaceSnapshot {
  const { library, matters } = visibleLibrary(state);
  const { name, role } = state.options.selection;
  const now = state.progress?.finishedAt ?? state.progress?.startedAt ?? "";
  const docs: LoomDocSummaryCard[] = state.documents
    .filter((d) => state.options.enabled && d.status === "current")
    .map((doc) => ({
      docId: doc.id,
      slug: doc.id,
      title: safeCaption(doc.title, "查看判断"),
      role: "matter",
      lifecycle: doc.unknowns.length ? "disputed" : "active",
      temperature: doc.proposals.length ? "hot" : "warm",
      cadence: "one_off",
      rhythm: null,
      sensitivity: isSensitiveMatter(doc) ? "confidential" : "internal",
      semanticSummary: changedPreview(doc) ? "旧预览已失效，需重新核实" : judgmentText(doc),
      eventAt: doc.createdAt,
      bodyCharCount: doc.body.length,
      semanticStale: changedPreview(doc),
      salienceScore: doc.proposals.length ? 1 : 0.4,
      tags: [doc.group, doc.period].filter(Boolean).map((v) => safeCaption(v, "敏感信息")),
      updatedAt: doc.createdAt,
    }));
  const privateDocs = sensitiveDocuments(library);
  const libraryCards: LoomDocSummaryCard[] = library.map((doc) => {
    const privateText = privateDocs.has(doc.id);
    return {
      docId: doc.id,
      slug: doc.id,
      title: libraryTitle(doc),
      role: doc.role,
      lifecycle: "active",
      temperature: doc.status === "history" ? "cold" : "warm",
      cadence: "one_off",
      rhythm: null,
      sensitivity: privateText ? "confidential" : "internal",
      semanticSummary: privateText ? "可能含敏感信息" : memoryExcerpt(doc.body, 100),
      eventAt: doc.createdAt,
      bodyCharCount: doc.body.length,
      semanticStale: doc.status === "pending",
      salienceScore: 0.4,
      tags: [doc.group, doc.period].filter(Boolean).map((v) => safeCaption(v, "敏感信息")),
      updatedAt: doc.createdAt,
    };
  });
  const selfAnchor =
    name && state.options.enabled
      ? {
          projectId: GLOBAL_LOOM_ID,
          ownerPrincipal: "",
          ownerName: name,
          ownerAliases: [],
          role,
          goal: "",
          bias: "",
          updatedAt: now,
        }
      : null;
  return {
    ...state,
    ...(state.library && { library }),
    ...(state.matters && { matters }),
    docs,
    libraryCards,
    selfAnchor,
    spaceDir: null,
    activities: [],
  };
}
export const stageText = {
  S0: "核对来源",
  S1: "梳理原件并更新文档",
  S2: "推演事项与待办",
  S3: "整理结果",
  S4: "保存进度",
};

function formatElapsedSeconds(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${mins} 分 ${rem} 秒`;
  }
  return `${sec} 秒`;
}

export function progressText(p: CoreProgress, nowMs?: number) {
  switch (p.status) {
    case "running": {
      const active = p.activeCalls ?? [];
      if (active.length > 0) {
        const modelLabel = active.length === 1 ? active[0]!.model || "模型" : `${active.length} 个并发模型`;
        const meta: string[] = [];
        if (p.calls.length > 0) meta.push(`已完成 ${p.calls.length} 次`);
        if (nowMs !== undefined) {
          const earliest = active.reduce((min, item) => {
            const ts = Date.parse(item.startedAt);
            return Number.isFinite(ts) ? Math.min(min, ts) : min;
          }, Number.POSITIVE_INFINITY);
          if (Number.isFinite(earliest)) {
            const sec = Math.max(0, Math.floor((nowMs - earliest) / 1000));
            if (sec >= 1) meta.push(`已等待 ${formatElapsedSeconds(sec)}`);
          }
        }
        return `${stageText[p.stage]} · 正在调用 ${modelLabel}${meta.length ? `（${meta.join(" · ")}）` : ""}`;
      }
      if (p.stage === "S0") return "正在核对来源…";
      if (p.calls.length > 0) return `${stageText[p.stage]} · 已完成 ${p.calls.length} 次模型调用`;
      return `${stageText[p.stage]}…`;
    }
    case "cancelled":
      return "已停止，保留已完成部分";
    case "failed":
      return p.issues[0] || "未能完成本次更新";
    case "interrupted":
      return "上次更新中断，可以继续";
    case "partial":
      return "本次更新未完成，可查看详情并继续";
    case "completed":
      return p.calls.length === 0 ? "已检查，没有需要重新判断的变化" : "更新完成";
  }
}

const order = { critical: 0, high: 1, normal: 2 };
export const priorityLabel = { critical: "紧急", high: "重要", normal: "" };

export function currentSuggestions(doc: CoreDocument) {
  return doc.status !== "current"
    ? []
    : doc.proposals
        .filter((p) => p.state !== "changed")
        .sort((a, b) => order[a.priority] - order[b.priority]);
}

export function panoramaOrder(doc: CoreDocument) {
  const primary = currentSuggestions(doc)[0];
  return primary ? order[primary.priority] : 3;
}

export function pendingJudgment(doc: CoreDocument) {
  if (doc.status === "pending") return "依据已变，待重新核实";
  if (doc.status !== "current") return "";
  if (changedPreview(doc)) return "旧预览已失效";
  const { pendingStage } = doc;
  if (pendingStage === "S3" || !doc.conclusion.trim()) return "判断尚未完成";
  if (
    pendingStage === "S4" ||
    doc.proposals.some(
      (p) => p.state === "pending" && ["draft", "document", "plan", "patch"].includes(p.kind)
    )
  ) {
    return "预览尚未完成";
  }
  return "";
}

export function progressWarning(
  state: Pick<CoreState, "coverage" | "progress" | "documents"> & {
    options?: Pick<CoreState["options"], "scopeIssue">;
  },
  label: "判断" | "事项" = "事项"
) {
  const { progress, coverage, documents } = state;
  const unread = coverage.filter((s) => !s.paused && (s.status !== "complete" || s.gaps.length || s.next));
  const blocks = coverage
    .filter((s) => !s.paused)
    .reduce((n, s) => n + Math.max(0, s.blocks - s.processed), 0);
  const pending = documents.filter((d) => pendingJudgment(d)).length;
  const parts: string[] = [];
  if (progress && !["running", "completed", "partial"].includes(progress.status))
    parts.push(progressText(progress));
  if (unread.length) {
    const labels = unread
      .slice(0, 2)
      .map((s) => s.label)
      .join("、");
    const suffix = unread.length > 2 ? "等 " + unread.length + " 处" : "";
    parts.push(labels + suffix + (unread.every((s) => s.status === "pending") ? "尚未读取" : "未完整读取"));
  }
  if (blocks) parts.push(blocks + " 段未归纳");
  if (pending) parts.push(pending + (label === "事项" ? " 个事项" : " 项判断") + "待核实或重试");
  if (state.options?.scopeIssue) parts.push(state.options.scopeIssue);
  if (progress?.status === "partial" && !parts.length)
    parts.push(progress.issues[0] || progressText(progress));
  return parts.join("，");
}

export function hasSourceGap(s: SourceCoverage) {
  return !s.paused && (s.status !== "complete" || !!s.gaps.length || !!s.next || s.processed < s.blocks);
}

const BACKLOG_CONTINUATION_PHRASES = [
  "达到本轮调用上限",
  "已达本轮调用上限",
  "已达本轮归纳限额",
  "已达本轮关联限额",
  "尚有未读取的分页",
  "还有较早的速记待归纳",
  "存在未签收或未归纳的材料",
  "达到本轮时间上限",
  "分页超出范围，稍后继续",
] as const;

export const MAX_AUTO_CONTINUATION_ROUNDS = 5;

export function isBacklogContinuationIssue(issue: string): boolean {
  return BACKLOG_CONTINUATION_PHRASES.some((phrase) => issue.includes(phrase));
}

export function shouldAutoContinueBacklog(progress: CoreProgress | undefined): boolean {
  if (!progress || progress.status !== "partial" || progress.issues.length === 0) return false;
  if (!progress.issues.every(isBacklogContinuationIssue)) return false;
  const madeModelProgress = progress.calls.some((c) => !c.error);
  const madeReadProgress = Boolean(progress.sources?.some((s) => s.pages > 0 && s.status !== "failed"));
  return madeModelProgress || madeReadProgress;
}

export function continuableSources(state: Pick<CoreState, "coverage">): string[] {
  return state.coverage.filter(hasSourceGap).map((c) => c.source);
}

/** Compare an edit only with the matching draft for the same target. Old snapshots may lack the first AI text. */
export function previewChange(entries: CoreRevision[], index: number) {
  const edit = entries[index]?.editedPreview;
  if (!edit) return;
  const { before } = edit;
  const prior = entries
    .slice(0, index)
    .reverse()
    .find((v) => v.editedPreview?.id === edit.id && v.editedPreview.target === edit.target);
  return { ...edit, before: before ?? prior?.editedPreview?.body };
}

export type RequestTicket = { key: string; id: string };
export function requestFor<T extends { id: string; revision: number }>(
  ticket: { current: RequestTicket | null },
  change: T
) {
  const key = JSON.stringify(change);
  if (key !== ticket.current?.key) ticket.current = { key, id: crypto.randomUUID() };
  return { ...change, requestId: ticket.current.id };
}

export function editablePreview(proposal: CoreProposal) {
  return proposal.state === "preview" && ["plan", "document", "draft"].includes(proposal.kind);
}
