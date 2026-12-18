import type { GlobalSearchItem } from "../../../packages/shared/src/CoreTypes.js";
import {
  accessibleLibrary,
  accessibleMatters,
  sensitiveDocuments,
  libraryTitle,
  paragraphTarget,
  privateText,
  safeCaption,
} from "../../../packages/shared/src/LibraryAccess.js";
import type { CoreState } from "../../../packages/shared/src/LoomCoreTypes.js";

const matches = (q: string, text: string) => text.toLowerCase().includes(q);
function excerpt(text: string, q: string) {
  const at = text.toLowerCase().indexOf(q);
  if (at < 0 || !q) return;
  const start = Math.max(0, at - 28);
  return (
    (start ? "…" : "") +
    text
      .slice(start, start + 120)
      .replace(/\s+/g, " ")
      .trim() +
    (text.length > start + 120 ? "…" : "")
  );
}

/** One authorized snapshot. Search the visible text, never raw evidence, saved edits,
 * remembered fragments, source locators, unfinished suggestions or a background model. */
export function searchCore(state: CoreState, query: string): GlobalSearchItem[] {
  const q = query.trim().toLowerCase();
  const results: GlobalSearchItem[] = [];
  const library = accessibleLibrary(state, "search");
  if (state.options.enabled) {
    const masked = sensitiveDocuments(library);
    const hits = library
      .filter((d) => !q || matches(q, d.title) || matches(q, d.body))
      .sort((a, b) => Number(matches(q, b.title)) - Number(matches(q, a.title)))
      .slice(0, 8);
    for (const doc of hits) {
      const p = q && doc.paragraphs.find((p) => matches(q, p.text));
      const status = doc.status === "history" ? " · 历史" : doc.status === "pending" ? " · 待核实" : "";
      results.push({
        id: "loom2:" + doc.id,
        targetId: doc.id,
        kind: "loom_note",
        title: libraryTitle(doc),
        subtitle: "脉络文档" + status + " · " + doc.body.length + " 字",
        domainScope: doc.domain,
        ...(p && {
          anchorId: paragraphTarget({ id: doc.id, anchor: p.id, revision: p.revision, digest: p.digest }),
          snippet: masked.has(doc.id) ? "可能含敏感信息" : excerpt(p.text, q),
        }),
      });
    }
    const matters = accessibleMatters(state, library).filter(
      (m) =>
        !q ||
        matches(q, m.title) ||
        matches(q, m.summary) ||
        matches(q, m.group) ||
        matches(q, m.topic) ||
        m.participants.some((p) => matches(q, p)) ||
        m.timeline.some((p) => matches(q, p.text))
    );
    for (const m of matters.slice(0, 6)) {
      results.push({
        id: "loom2:" + m.id,
        targetId: m.id,
        kind: "loom_note",
        title: safeCaption(m.title, "敏感事项"),
        subtitle: "脉络事项 · " + m.timeline.length + " 条进展",
        domainScope: m.domain,
      });
    }
    // Restored judgments have no active card. Only surface a matching
    // historical text on explicit search, never as another current task.
    if (q)
      for (const d of state.documents
        .filter(
          (d) =>
            /^backup:[a-f0-9]{32}$/.test(d.id) &&
            d.status === "history" &&
            !d.evidence.length &&
            !d.proposals.length &&
            (matches(q, d.title) || matches(q, d.body))
        )
        .slice(0, 4)) {
        results.push({
          id: "loom2:" + d.id,
          kind: "loom_note",
          targetId: d.id,
          domainScope: d.domain,
          title: safeCaption(d.title, "历史判断"),
          subtitle: "脉络 · 备份中的历史判断",
        });
      }
    // Old snapshots expose only saved judgments. Never present those as additional matters
    // alongside a library or resolve doc:/track: IDs through the compatibility list.
    if (state.library === undefined && state.matters === undefined) {
      const docs = state.documents.filter(
        (d) =>
          !/^(doc|track):/.test(d.id) &&
          d.status === "current" &&
          (!q || matches(q, d.title) || matches(q, d.body))
      );
      for (const doc of docs.slice(0, 8)) {
        results.push({
          id: "loom2:" + doc.id,
          kind: "loom_note",
          title: safeCaption(doc.title, "查看判断"),
          subtitle: "脉络 · 事项 · " + doc.body.length + " 字",
          targetId: doc.id,
        });
      }
    }
  }
  const actions = state.actions
    .filter((a) => a.status !== "deleted" && (state.options.enabled || a.origin === "user"))
    .filter((a) =>
      q
        ? [a.title, a.shortLabel, a.reasoningView.origin].some((field) => matches(q, field))
        : [
            "pending",
            "draft_saved",
            "plan_saved",
            "executing",
            "awaiting_review",
            "issued",
            "unknown",
          ].includes(a.status)
    );
  for (const a of actions.slice(0, 8)) {
    const domain = a.domainScope === "personal" ? "个人" : "工作";
    const status = a.status === "completed" || a.status === "completed_manually" ? " · 已完成" : "";
    const detail = a.reasoningView.origin || a.shortLabel;
    const masked = !!a.reasoningView.risks?.length || privateText(a.title + "\n" + detail);
    results.push({
      id: "todo:" + a.actionId,
      kind: "todo",
      title: safeCaption(a.title, "敏感待办"),
      subtitle: "决策待办" + status + " · " + domain + " · " + (masked ? "可能含敏感信息" : detail),
      targetId: a.actionId,
      domainScope: a.domainScope,
    });
  }
  return results;
}
