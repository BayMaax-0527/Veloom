import { useState } from "react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";

const groups = {
  decision: {
    label: "待确认",
    match:
      /^(?:未决点|未决事项|待决事项|待定|待确认(?:事项)?|待决策|需(?:要)?(?:本人)?(?:决定|决策)(?:的事项|点|事项)?|决策(?:点|事项)?|关键决策)$/,
  },
  risk: { label: "风险", match: /^(?:(?:主要|关键|潜在)?风险(?:点|与应对|及应对)?|注意事项)$/ },
  goal: { label: "目标", match: /^(?:主要|核心|方案)?目标$/ },
  path: { label: "路径", match: /^(?:实施|执行|行动|推进|建议|实现)?(?:步骤|路径|计划)$/ },
  points: { label: "要点", match: /^(?:方案)?要点$/ },
};
type Group = keyof typeof groups;
const order = Object.keys(groups) as Group[];

function excerpt(text: string, limit: number) {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : text;
}

export type PlanRange = { start: number; end: number; text: string };
export const editorText = (text: string) => text.replace(/\r\n?/g, "\n");

// A textarea addresses LF-normalised UTF-16 offsets. Preserve existing CRLF/CR
// separators outside the edit, including mixed line endings in a hand-written plan.
export function replaceEditorText(saved: string, next: string) {
  if (!saved.includes("\r")) return next;
  const prior = editorText(saved);
  if (next === prior) return saved;
  let left = 0,
    right = 0;
  const limit = Math.min(prior.length, next.length);
  while (left < limit && prior[left] === next[left]) left++;
  while (right < limit - left && prior.at(-right - 1) === next.at(-right - 1)) right++;
  const original = (offset: number) => {
    let index = 0;
    for (let i = 0; i < offset; i++) index += saved.startsWith("\r\n", index) ? 2 : 1;
    return index;
  };
  const from = original(left),
    to = original(prior.length - right);
  const newline = saved.match(/\r\n?|\n/)![0];
  return (
    saved.slice(0, from) + next.slice(left, next.length - right).replace(/\n/g, newline) + saved.slice(to)
  );
}

// Offsets are measured before grouping. Identical phrases at different positions
// stay separate. Never build an edit by joining or searching the displayed excerpts.
export function planBranches(body: string) {
  const source = editorText(body);
  const rows: Record<Group, PlanRange[]> = { decision: [], risk: [], goal: [], path: [], points: [] };
  let current: Group = "points";
  const sections = /[\n；;]+|(?<=[。！？])(?=\s*(?:【|(?:\*\*)?[\p{Script=Han}]{1,14}(?:\*\*)?[：:]))/gu;
  function append(from: number, to: number) {
    const raw = source.slice(from, to);
    const line = raw
      .trim()
      .replace(/^#{1,6}\s*/, "")
      .replace(/^(?:[-+]\s+(?![\s\d])|[*•]\s+)/, "");
    if (!line) return;
    // A sign or number in prose is evidence. Only remove numbered headings we recognise.
    const heading = line.replace(/^(?:\d{1,2}[.、)]|[一二三四五六七八九十]、)\s*/, "");
    const title = heading.match(
      /^(?:\*\*)?(?:【([^】]{1,14})】[:：]?|([^:：\s]{1,14}?)(?:\*\*)?(?:[:：]|\s+[:：]?|$))(?:\*\*)?\s*(.*)$/u
    );
    const name = (title?.[1] || title?.[2] || "").trim();
    const key = order.find((k) => groups[k].match.test(name));
    if (key) current = key;
    else if (raw.trim().startsWith("#")) current = "points";
    const text = (key && title ? title[3] : line).trim();
    if (!text) return;
    const end = from + raw.trimEnd().length;
    rows[current].push({ start: end - text.length, end, text });
  }
  let from = 0;
  for (const match of source.matchAll(sections)) {
    append(from, match.index);
    from = match.index + match[0].length;
  }
  append(from, source.length);
  return order
    .filter((key) => rows[key].length)
    .map((key) => ({ key, label: groups[key].label, items: rows[key] }));
}

type Props = {
  doc: CoreDocument;
  proposal: CoreProposal;
  draft?: { revision: number; body: string };
  locate?: (range: PlanRange) => void;
  disabled?: boolean;
  standalone?: boolean;
};

function Branch({
  group,
  locate,
  disabled,
}: Pick<Props, "locate" | "disabled"> & {
  group: ReturnType<typeof planBranches>[number];
}) {
  const { key, label, items } = group;
  const [expanded, setExpanded] = useState(false);
  const count = key === "path" ? 3 : 2;
  return (
    <li className={"lc-plan-branch is-" + key}>
      <b>{label}</b>
      <ul>
        {items.slice(0, expanded ? items.length : count).map((item, i) => (
          <li key={item.start}>
            {locate ? (
              <button
                type="button"
                disabled={disabled}
                title={"编辑正文中的" + label + " · 第 " + (i + 1) + " 项"}
                style={{
                  display: "block",
                  textAlign: "left",
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                  maxHeight: "calc(6em + 10px)",
                  overflowY: "auto",
                }}
                onClick={() => locate(item)}
              >
                {item.text}
              </button>
            ) : (
              excerpt(item.text, 72)
            )}
          </li>
        ))}
        {items.length > count && (
          <li>
            {locate ? (
              <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                {expanded ? "收起" : "再看 " + (items.length - count) + " 项"}
              </button>
            ) : (
              <small>另有 {items.length - count} 项，详见正文</small>
            )}
          </li>
        )}
      </ul>
    </li>
  );
}

export function CorePlanMap({ doc, proposal, draft, locate, disabled, standalone }: Props) {
  const plan = doc.proposals.find((p) => p.id === proposal.id);
  if (
    !plan ||
    doc.status !== "current" ||
    plan.kind !== "plan" ||
    plan.state !== "preview" ||
    proposal.kind !== plan.kind ||
    proposal.state !== plan.state ||
    proposal.request !== plan.request ||
    proposal.target !== plan.target ||
    proposal.targetRef !== plan.targetRef ||
    proposal.body !== plan.body ||
    proposal.edited !== plan.edited ||
    proposal.title !== plan.title ||
    (draft && (draft.revision !== doc.revision || !locate))
  )
    return null;
  const tree = planBranches(draft?.body ?? plan.body);
  if (!tree.length) return null;
  const content = (
    <>
      {locate && <small>点选分支，在正文中编辑对应原文。</small>}
      <div className="lc-plan-tree">
        <b className="lc-plan-root">{excerpt(plan.title, 40)}</b>
        <ul className="lc-plan-branches">
          {tree.map((group) => (
            <Branch key={group.key} group={group} locate={locate} disabled={disabled} />
          ))}
        </ul>
      </div>
    </>
  );
  if (standalone) return <div className="lc-plan-map">{content}</div>;
  return (
    <details className="lc-plan-map">
      <summary>
        <b>方案导图</b> · v{doc.revision} · {draft ? "编辑中" : plan.edited ? "本人已修改" : "AI 建议"}
        {locate && !draft && <span className="lc-plan-text">查看正文</span>}
        {(doc.risk || plan.risk) && <span className="lc-warn">可能含敏感信息，请核对外发范围</span>}
      </summary>
      {content}
    </details>
  );
}
