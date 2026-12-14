import { date } from "./Contracts.js";
import type { Observation } from "./Evidence.js";
import { limits, paragraphText, type Content } from "./LibraryStorage.js";
import { confirmedRole } from "./MemoryRecall.js";

const quoted = /[“”"'‘’「」『』`>]|原话|原文|曾说|引用|转述|假设|如果|假如|例如|举例|是否|拟任|[?？]/;

const standingTitle = /(?:负责人|总监|经理|主管|主任|部长|组长|院长|Lead|Manager|Director|Head)$/i;

// Require both the old statement and the effective change on this page. Only
// date the old clause. The new appointment keeps its own independent citation.
export function markPastRoles(parts: Content[], facts: Observation[], at: string) {
  if (!parts.some((p) => p.human)) return;
  const visible = new Set(parts.flatMap((p) => p.refs));
  const changes = facts.flatMap((f) => {
    if (!visible.has(f.view.id) || quoted.test(f.view.quote)) return [];
    const job = confirmedRole(f.view, f.original, at);
    if (!job || !standingTitle.test(job.job)) return [];
    const afterTakeover = f.view.quote.split(job.name + "接替")[1];
    const zhOld = afterTakeover?.match(
      /^([\p{Script=Han}]{2,8})(?:[，,。；;\s]|担任|出任|负责|一职|$)/u
    )?.[1];
    const enOld = f.view.quote
      .match(
        new RegExp(
          `${job.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+(?:succeeded|replaced)\\s+([A-Z][A-Za-z .'-]{1,30})(?:[,.;\\s]|as\\b|$)`
        )
      )?.[1]
      ?.trim();
    const old = zhOld || enOld;
    if (!old || old === job.name) return [];
    return [{ f, job, old }];
  });
  for (const { f, job, old } of changes) {
    const { topic, period, group } = f.claim;
    if (changes.some((other) => other.job.slot === job.slot && other.job.name !== job.name)) continue;
    const subject = job.job.endsWith("负责人") ? job.job.slice(0, -3) : "";
    const variants = [
      old + "担任" + job.job,
      old + "是" + job.job,
      ...(subject ? [old + "负责" + subject] : []),
      `${old} is ${job.job}`,
      `${old} served as ${job.job}`,
    ];
    for (const p of parts) {
      if (!p.human || quoted.test(p.text) || p.refs.includes(f.view.id) || p.text.startsWith("本人更正："))
        continue;
      const clause = variants.find(
        (s) => p.text.startsWith(s) && (!p.text[s.length] || /[，,。；;\n]/.test(p.text[s.length]))
      );
      if (
        !clause ||
        !facts.some(
          (prior) =>
            p.refs.includes(prior.view.id) &&
            prior.claim.topic === topic &&
            prior.claim.period === period &&
            prior.claim.group === group &&
            prior.original.domain === f.original.domain &&
            date(prior.view.when) <= date(f.view.when) &&
            variants.some((s) => prior.view.quote.includes(s))
        )
      )
        continue;
      if (paragraphText(parts).length + 2 <= limits.volume) p.text = "此前" + p.text;
    }
  }
}
