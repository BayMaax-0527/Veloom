import { GLOBAL_LOOM_ID, type LoomDocSummaryCard, type LoomSelfAnchor } from "../../../shared/src/LoomTypes.js";
import type { CoreDocument, CoreProposal, CoreRevision, CoreState, CoreProgress, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";

export { matterCaption } from "../../../shared/src/WelcomeGreetingHelpers.js";

export function isSensitiveMatter(doc: CoreDocument) {
  return !!doc.risk || !!doc.lookback?.risk || doc.proposals.some(p => !!p.risk);
}

export function changedPreview(doc: CoreDocument) {
  return doc.proposals.some(p => p.state === "changed");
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
  selfAnchor: LoomSelfAnchor | null;
  spaceDir: null;
  activities: [];
}
export function toSnapshot(state: CoreState): LoomWorkspaceSnapshot {
  const { name, role } = state.options.selection;
  const now = state.progress?.finishedAt ?? state.progress?.startedAt ?? "";
  const docs: LoomDocSummaryCard[] = state.documents.filter(d => d.status === "current").map(doc => ({
    docId: doc.id, slug: doc.id, title: doc.title, role: "matter", lifecycle: doc.unknowns.length ? "disputed" : "active",
    temperature: doc.proposals.length ? "hot" : "warm", cadence: "one_off", rhythm: null,
    sensitivity: isSensitiveMatter(doc) ? "confidential" : "internal",
    semanticSummary: changedPreview(doc) ? "旧预览已失效，需重新核实" : judgmentText(doc), eventAt: doc.createdAt,
    bodyCharCount: doc.body.length, semanticStale: changedPreview(doc), salienceScore: doc.proposals.length ? 1 : 0.4,
    tags: [doc.group, doc.period].filter(Boolean), updatedAt: doc.createdAt,
  }));
  const selfAnchor = name && state.options.enabled ? {
    projectId: GLOBAL_LOOM_ID, ownerPrincipal: "", ownerName: name, ownerAliases: [], role,
    goal: "", bias: "", updatedAt: now,
  } : null;
  return { ...state, docs, selfAnchor, spaceDir: null, activities: [] };
}
export const stageText = { S0: "核对来源", S1: "逐段读原件", S2: "关联事项", S3: "判断责任与进展", S4: "准备预览" };
export function progressText(p: CoreProgress) {
  switch (p.status) {
    case "running": return stageText[p.stage] + " · " + p.calls.length + " 次模型调用";
    case "cancelled": return "已停止，保留已完成部分";
    case "failed": return p.issues[0] || "未能完成本次更新";
    case "interrupted": return "上次更新中断，可以继续";
    case "partial": return "本次更新未完成，可查看详情并继续";
    case "completed": return p.calls.length === 0 ? "已检查，没有需要重新判断的变化" : "更新完成";
  }
}

const order = { critical: 0, high: 1, normal: 2 };
export const priorityLabel = { critical: "紧急", high: "重要", normal: "" };

export function currentSuggestions(doc: CoreDocument) {
  return doc.status !== "current" ? [] : doc.proposals
    .filter(p => p.state !== "changed").sort((a, b) => order[a.priority] - order[b.priority]);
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
  if (pendingStage === "S4" || doc.proposals.some(p => p.state === "pending" && ["draft", "document", "plan", "patch"].includes(p.kind))) {
    return "预览尚未完成";
  }
  return "";
}

export function progressWarning(state: Pick<CoreState, "coverage" | "progress" | "documents"> & { options?: Pick<CoreState["options"], "scopeIssue"> }) {
  const { progress, coverage, documents } = state;
  const unread = coverage.filter(s => !s.paused && (s.status !== "complete" || s.gaps.length || s.next));
  const blocks = coverage.filter(s=>!s.paused).reduce((n,s) => n + Math.max(0, s.blocks - s.processed), 0);
  const pending = documents.filter(d => pendingJudgment(d)).length;
  const parts: string[] = [];
  if (progress && !["running", "completed", "partial"].includes(progress.status)) parts.push(progressText(progress));
  if (unread.length) {
    const labels = unread.slice(0, 2).map(s => s.label).join("、");
    const suffix = unread.length > 2 ? "等 " + unread.length + " 处" : "";
    parts.push(labels + suffix + (unread.every(s => s.status === "pending") ? "尚未读取" : "未完整读取"));
  }
  if (blocks) parts.push(blocks + " 段未归纳");
  if (pending) parts.push(pending + " 个事项待核实或重试");
  if (state.options?.scopeIssue) parts.push(state.options.scopeIssue);
  if (progress?.status === "partial" && !parts.length) parts.push(progress.issues[0] || progressText(progress));
  return parts.join("，");
}

export function hasSourceGap(s: SourceCoverage) {
  return !s.paused && (s.status !== "complete" || !!s.gaps.length || !!s.next || s.processed < s.blocks);
}

/** Compare an edit only with the matching draft for the same target. Old snapshots may lack the first AI text. */
export function previewChange(entries: CoreRevision[], index: number) {
  const edit = entries[index]?.editedPreview;
  if (!edit) return;
  const { before } = edit;
  const prior = entries.slice(0, index).reverse().find(v =>
    v.editedPreview?.id === edit.id && v.editedPreview.target === edit.target);
  return { ...edit, before: before ?? prior?.editedPreview?.body };
}

export type RequestTicket = { key: string; id: string };
export function requestFor<T extends { id: string; revision: number }>(ticket: { current: RequestTicket | null }, change: T) {
  const key = JSON.stringify(change);
  if (key !== ticket.current?.key) ticket.current = { key, id: crypto.randomUUID() };
  return { ...change, requestId: ticket.current.id };
}

export function editablePreview(proposal: CoreProposal) {
  return proposal.state === "preview" && ["plan", "document", "draft"].includes(proposal.kind);
}
