import type { CoreDocument } from "@veloom/shared/LoomCoreTypes.js";
import { findRedactions, redactionSummary } from "@veloom/shared/LoomRedaction.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

// A rule about a specific subject must not warn on unrelated work. Do not expose the
// private rule itself in the badge, and never let a heuristic mute a model warning.
export function disclosure(material: string, rules: string, general = true) {
  if (
    /机密|保密|敏感|内部专用|仅限内部|(?:禁止|不得|不宜|切勿)(?:外传|外发|转发|公开|披露)|(?:手机|电话|联系方式)[：:\s]*\+?[\d -]{6,}|实名|身份证号|银行卡号|薪酬|薪资|月薪|年薪|个人隐私/.test(
      material
    )
  ) {
    return "依据中涉及保密要求或个人信息，转发前请核对受众与内容";
  }
  const applies = rules.split(/[，。；！\n]/).some((rule) => {
    if (
      !includesAnyTerm(rule, [
        "保密",
        "实名",
        "敏感",
        "禁止",
        "不发",
        "机密",
        "披露",
        "公开",
        "外发",
        "外传",
        "不准",
        "隐私",
      ])
    )
      return false;
    const terms = rule.replace(
      /保密|实名|敏感|禁止|不发|机密|披露|公开|外发|外传|不准|隐私|不得|不可|不能|转发|所有|任何|材料|内容|信息|资料|发送|发给|对外/g,
      " "
    );
    const words = terms.match(/[a-z\d]{3,}|[\u3400-\u9fff]{2,}/gi) ?? [];
    if (!words.length) return general || includesAnyTerm(rule, ["所有", "任何", "全部", "一律"]);
    return words.some((word) =>
      [...word].some((_, i) => i + 1 < word.length && material.includes(word.slice(i, i + 2)))
    );
  });
  return applies ? "依据涉及本人设置的披露规则，转发前请核对受众与内容" : "";
}

// Inspect the displayed body separately. A sender, delivery address or message ID
// belongs to the envelope and must not mark every routine reply as sensitive.
export function bodyWarning(body: string) {
  const locations = findRedactions(body);
  if (locations.some((l) => l.kind === "个人薪酬")) return redactionSummary(locations) + "，请核对外发范围";
  const kinds = new Set(locations.map((item) => item.kind));
  return kinds.size ? "正文可能含" + [...kinds].join("、") + "，外发前请核对内容和收件人" : "";
}

// View-only projection. Re-evaluate after a manual edit, restored version or withdrawal
// of the last card. A later draft cannot downgrade a warning attached to that draft.
export function markDisclosures(doc: CoreDocument, rules: string) {
  const material = [
    doc.title,
    doc.body,
    doc.conclusion,
    ...doc.links.map((link) => link.why),
    ...doc.reasons,
    ...doc.unknowns,
    ...doc.decisions,
    ...(doc.insights?.map((item) => item.note) ?? []),
    ...doc.evidence.flatMap((e) => [e.title, e.quote]),
  ].join("\n");
  const risk = bodyWarning(doc.body) || disclosure(material, rules);
  for (const p of doc.proposals) {
    if (!p.risk)
      p.risk =
        bodyWarning(p.body) ||
        disclosure(
          [p.title, p.why, p.body, ...p.options.flatMap((o) => [o.text, o.impact])].join("\n"),
          rules,
          p.kind !== "patch"
        ) ||
        risk;
  }
  doc.risk = doc.risk || risk || doc.lookback?.risk || doc.proposals.find((p) => p.risk)?.risk || "";
}

const PROHIBIT_PREFIXES = ["严禁", "禁止", "不得", "不准", "不允许", "切勿", "不要"];
const PROHIBIT_VERBS = ["抄送给", "抄送", "发送给", "发给", "cc给", "cc", "向", "给"];
const PROHIBIT_SUFFIXES = ["发送邮件", "发邮件", "抄送邮件", "抄送", "发信", "发送", "发", ""];
const TARGET_MAIL_OR_DOMAIN_RE = /^(?:\*?@[a-z0-9.-]+\.[a-z]{2,}|[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)$/i;

function matchesProhibitedMailTarget(rule: string, address: string): boolean {
  const lowerRule = rule.toLowerCase();
  const addrAt = address.lastIndexOf("@");
  const addrDomain = addrAt >= 0 ? address.slice(addrAt + 1) : "";
  for (const prefix of PROHIBIT_PREFIXES) {
    if (!lowerRule.startsWith(prefix)) continue;
    const afterPrefix = lowerRule.slice(prefix.length);
    for (const verb of PROHIBIT_VERBS) {
      if (!afterPrefix.startsWith(verb)) continue;
      const afterVerb = afterPrefix.slice(verb.length);
      for (const suffix of PROHIBIT_SUFFIXES) {
        if (suffix && !afterVerb.endsWith(suffix)) continue;
        const candidate = suffix ? afterVerb.slice(0, -suffix.length) : afterVerb;
        if (!candidate || !TARGET_MAIL_OR_DOMAIN_RE.test(candidate)) continue;
        if (candidate.startsWith("@") || candidate.startsWith("*@")) {
          const blockedDomain = candidate.replace(/^\*?@/, "");
          if (addrDomain && (addrDomain === blockedDomain || addrDomain.endsWith("." + blockedDomain))) {
            return true;
          }
        } else if (candidate === address) {
          return true;
        }
      }
    }
  }
  return false;
}

// No model output, source text or inferred sensitivity can create an execution policy.
// Only complete directives in the owner's own settings qualify. Keep ambiguous conditions
// advisory, and match a quoted literal against the final subject/body, never the source.
export function ownerProhibitsMail(rules: string, recipient: string, subject: string, body: string) {
  const outbound = (subject + "\n" + body).normalize("NFKC");
  const address = recipient.toLowerCase();
  return rules
    .normalize("NFKC")
    .split(/[。;\n]/)
    .some((value) => {
      const clause = value.trim().replace(/[ \t]+/g, " ");
      const rule = clause.replace(/ /g, "");
      // Legacy owner rules also used the product name. Normalize it only
      // for the complete, unconditional policy grammar, never quoted text or addresses.
      const directive = rule.replace(/loomi/gi, "脉络");
      if (
        /^(?:本账号|本账户|脉络)?(?:(?:全部|任何|所有|一切)(?:内容|信息|资料|文件|邮件|数据|材料))?(?:一律)?(?:严禁|禁止|不得|不准|不允许)(?:通过脉络)?(?:外发|外传|对外发送|发送(?:任何|所有)?邮件|发邮件)$/.test(
          directive
        ) ||
        /^(?:严禁|禁止|不得|不准|不允许)(?:外发|外传|对外发送)(?:全部|任何|所有|一切)(?:内容|信息|资料|文件|邮件|数据|材料)$/.test(
          directive
        )
      )
        return true;
      if (matchesProhibitedMailTarget(rule, address)) return true;
      const quoted = clause.match(
        /^「([^「」]{2,100})」\s*(?:严禁|禁止|不得|不准|不允许)(?:外发|外传|对外发送)$/
      );
      return !!quoted && outbound.includes(quoted[1]);
    });
}
