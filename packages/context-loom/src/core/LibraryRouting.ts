import type { LibraryDraft } from "./LibraryDraft.js";
import type { CoreDatabase } from "./Database.js";
import { normal } from "./LibraryClaims.js";
import { loadParts, manifest, type Entry, type StoredClaim } from "./LibraryStorage.js";

// Compare explicit headings and independently attested terms. Ordinary words such
// as "通知" and a common organization or reporting period cannot merge two topics.
const tidy = (s: string) =>
  normal(s)
    .replace(/\s+/g, "")
    .replace(
      /(?:管理办法|实施细则|管理制度|管理规定|管理规范|注意事项|通告|说明|通知|规则|制度|政策|流程|规定|办法|细则|标准|要求|补充|条例|公告|方案|报告|纪要)$/,
      ""
    );
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
export function terminology(text: string) {
  const terms = new Set<string>();
  for (const item of segmenter.segment(normal(text))) {
    const term = item.segment;
    if (
      !item.isWordLike ||
      term.length < 2 ||
      /^\d+$/.test(term) ||
      /^(?:公司|部门|最近|季度|年度|请于|进展|相关|本批|本人|我们|这个|记录|要求|内容|处理|管理|申请|确认|完成|需要|按照|本次|原则|包括|日期|人员|项目|问题|目前|可以|已经|第一|关于|通知|政策|制度|规则|办法|事宜|工作|文件|说明|规定)$/.test(
        term
      )
    )
      continue;
    terms.add(term);
  }
  return terms;
}
function context(text: string, group: string, period: string) {
  for (const label of [period, group]) if (label) text = text.replaceAll(label, "");
  return normal(text).replace(/[*#]/g, "");
}

export function routeToExisting(
  db: CoreDatabase,
  drafts: LibraryDraft[],
  prior: Entry[],
  proof: Map<string, StoredClaim>
) {
  const active = prior.filter((h) => h.state === "current" && !h.held);
  const indexes = active
    .map((h) => {
      const v = manifest(db, h);
      const title = context(v.title, v.group, "");
      return { slot: h.slot, v, title, parts: loadParts(db, v).filter((p) => !p.pattern) };
    })
    .filter((x) => x.v.role === "domain");
  const result = new Map<string, LibraryDraft>();
  for (const draft of drafts) {
    let dest = draft.slot;
    if (draft.role === "domain" && !active.some((h) => h.slot === dest)) {
      const claim = proof.get(draft.parts[0]?.refs[0]?.ref);
      if (claim) {
        const {
          label: { period, group, topic, domain },
        } = claim;
        const source = context(draft.parts.map((p) => p.text).join("\n"), group, period);
        const core = tidy(topic);
        const targetTerms = terminology(source);
        const scores = new Map<string, number>();
        for (const entry of indexes) {
          if (entry.v.domain !== domain || normal(entry.v.group) !== normal(group)) continue;
          const anchor = tidy(entry.v.topic);
          const mentions = entry.parts.some(
            (p) => p.id === draft.parts[0].key || normal(p.topic ?? "") === normal(topic)
          );
          const explicit =
            entry.title.length >= 3 &&
            (source.includes("《" + entry.title + "》") ||
              entry.title === normal(topic) ||
              entry.title === normal(draft.title));
          const related = entry.parts.some((p) => {
            const previous = context(p.text, group, p.period ?? "");
            const common = [...terminology(previous)].filter((t) => targetTerms.has(t));
            return (
              (core.length >= 2 && previous.includes(core) && (core.length >= 4 || common.length >= 2)) ||
              (anchor.length >= 2 && source.includes(anchor) && common.length >= 2)
            );
          });
          const score = mentions
            ? 4
            : explicit
              ? 3
              : core.length >= 3 && core === anchor
                ? 2
                : related
                  ? 1
                  : 0;
          if (score) scores.set(entry.slot, Math.max(score, scores.get(entry.slot) ?? 0));
        }
        const ranked = [...scores].sort((a, b) => b[1] - a[1]);
        if (ranked.length && ranked[0][1] !== ranked[1]?.[1]) dest = ranked[0][0];
      }
    }
    const previous = result.get(dest);
    if (previous) {
      previous.priority = Math.max(previous.priority, draft.priority);
      previous.parts.push(...draft.parts);
    } else result.set(dest, { ...draft, slot: dest, parts: [...draft.parts] });
  }
  return [...result.values()];
}
