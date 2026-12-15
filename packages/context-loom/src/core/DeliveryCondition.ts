import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { StoredOriginal } from "./Contracts.js";

// A scheduled reminder requires an affirmative pending state for the sole
// approved addressee. An empty search, an email request or an AI assertion is
// insufficient. The exact roster edition is re-read at both host checks.
export function pendingSubmission(
  doc: CoreDocument,
  p: CoreProposal,
  target: StoredOriginal,
  inputs: StoredOriginal[]
) {
  if (
    p.kind !== "draft" ||
    !target.mail?.direct ||
    !doc.period ||
    !doc.group ||
    doc.topic.length < 2 ||
    /[\p{Cc}@]/u.test(doc.topic) ||
    !/请.{0,16}(?:提交|补交|报送|补充)/.test(p.body)
  )
    return;
  const matches: string[] = [];
  const address = target.actor.toLowerCase();
  for (const o of inputs) {
    if (
      o.category !== "workspace" ||
      !/\.(?:md|txt|csv|tsv|rst)$/i.test(o.object) ||
      ![doc.period, doc.group, doc.topic].every((s) => o.text.includes(s))
    )
      continue;
    const records = o.text
      .split(/[。；;！？\r\n]/)
      .map((s) => s.trim())
      .filter((s) => s.toLowerCase().includes(address));
    for (const text of records) {
      const email = /[\w.+%-]+@[\w.-]+/gi;
      const ids = text.match(email);
      if (
        ids?.length !== 1 ||
        ids[0].toLowerCase() !== address ||
        !doc.evidence.some((e) => e.origin === o.id && p.refs.includes(e.id) && e.quote.includes(text))
      )
        return;
      // Match complete roster/table rows, allowing leading Name/Dept columns before the sole email address.
      const norm = text.replace(email, "@").replace(/[\s，,:：|<>]/g, "");
      const m =
        /(?:^|[\p{Script=Han}a-zA-Z0-9._-]{1,32})@(?:尚未|还未|未)(?:提交|上交|报送|交齐|交)([\p{Script=Han}a-zA-Z0-9]{2,48})$/u.exec(
          norm
        );
      if (
        !m ||
        !m[1].includes(doc.topic) ||
        !p.body.includes(m[1]) ||
        /如|拟|可能|已|但是|撤销|取消|待核|免交|无需|退回/.test(m[1])
      )
        return;
      matches.push(m[1]);
    }
  }
  const emailRe = /[\w.+%-]+@[\w.-]+/gi;
  if (
    matches.length !== 1 ||
    doc.evidence.some((e) => {
      if (
        e.origin === target.id ||
        !/已(?:经)?(?:补交|提交|报送|收到|交齐)|停止催|免交|无需再交|取消/.test(e.quote)
      )
        return false;
      const mentioned = (e.quote.match(emailRe) ?? []).map((s) => s.toLowerCase());
      if (mentioned.length > 0) return mentioned.includes(address);
      return /(?:停止催|免交|无需再交|取消)/.test(e.quote) && e.quote.includes(matches[0]);
    })
  )
    return;
  return matches[0];
}
