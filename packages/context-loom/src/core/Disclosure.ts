import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";

// A rule about a specific subject must not warn on unrelated work. Do not expose the
// private rule itself in the badge, and never let a heuristic mute a model warning.
export function disclosure(material: string, rules: string, general = true) {
  if (/机密|保密|敏感|内部专用|不得外传|禁止外发|实名|身份证号|银行卡号|薪酬|个人隐私/.test(material)) {
    return "依据中涉及保密要求或个人信息，转发前请核对受众与内容";
  }
  const applies = rules.split(/[，。；！\n]/).some(rule => {
    if (!/保密|实名|敏感|禁止|不发|机密|披露|公开|外发|外传|不准|隐私/.test(rule)) return false;
    const terms = rule.replace(/保密|实名|敏感|禁止|不发|机密|披露|公开|外发|外传|不准|隐私|不得|不可|不能|转发|所有|任何|材料|内容|信息|资料|发送|发给|对外/g," ");
    const words = terms.match(/[a-z\d]{3,}|[\u3400-\u9fff]{2,}/gi) ?? [];
    if (!words.length) return general || /所有|任何|全部|一律/.test(rule);
    return words.some(word => [...word].some((_, i) => i + 1 < word.length && material.includes(word.slice(i,i+2))));
  });
  return applies ? "依据涉及本人设置的披露规则，转发前请核对受众与内容" : "";
}

// View-only projection. Re-evaluate after a manual edit, restored version or withdrawal
// of the last card. A later draft cannot downgrade a warning attached to that draft.
export function markDisclosures(doc: CoreDocument, rules: string) {
  const material = [doc.title, doc.body, doc.conclusion, ...doc.evidence.flatMap(e => [e.title, e.quote])].join("\n");
  const risk = disclosure(material, rules);
  for (const p of doc.proposals) {
    if (!p.risk) p.risk = disclosure([p.title, p.why, p.body, ...p.options.flatMap(o => [o.text,o.impact])].join("\n"),
      rules, p.kind !== "patch") || risk;
  }
  doc.risk = risk || doc.proposals.find(p => p.risk)?.risk || "";
}
