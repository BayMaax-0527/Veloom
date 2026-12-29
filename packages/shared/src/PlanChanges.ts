import { diffArrays } from "diff";

/** Both the UI and the host derive indices from sealed strings. No client
 * offsets, edited text, recipients or commands belong in the selection. */
export interface PlanChange {
  index: number;
  section: string;
  before: string;
  after: string;
}

const sections = ["目标", "路径", "需决定", "风险"];
function outline(text: string) {
  const lines = text.split(/(?<=\n)/);
  if (lines.length !== sections.length) return;
  const rows = lines.map((line, i) => {
    const prefix = line.match(/^(?:\*\*)?(目标|路径|需决定|风险)(?:\*\*)?[\t ：:　]+/);
    if (!prefix || prefix[1] !== sections[i]) return undefined;
    const end = line.match(/\r?\n$/)?.[0] ?? "";
    return { start: prefix[0], body: line.slice(prefix[0].length, line.length - end.length), end };
  });
  return rows.every((r) => r && r.body.trim()) ? (rows as NonNullable<(typeof rows)[number]>[]) : undefined;
}

// Matching sentences are anchors. Within a changed run pair sentences in
// order, retaining punctuation and whitespace verbatim on either side.
export function planReview(before: string, after: string) {
  const changes: PlanChange[] = [];
  const parts: Array<string | PlanChange> = [];
  const add = (section: string, a: string, b: string) => {
    if (a === b) {
      parts.push(a);
      return;
    }
    const item = { index: changes.length, section, before: a, after: b };
    changes.push(item);
    parts.push(item);
  };
  const previous = outline(before),
    next = outline(after);
  if (previous && next) {
    previous.forEach((row, i) => {
      const section = sections[i],
        target = next[i];
      parts.push(row.start);
      const split = (s: string) => s.split(/(?<=[。！？；;])/);
      const a = split(row.body),
        b = split(target.body);
      if (a.length + b.length > 64) add(section, row.body, target.body);
      else {
        const diff = diffArrays(a, b);
        for (let n = 0; n < diff.length; n++) {
          const run = diff[n];
          if (!run.added && !run.removed) {
            parts.push(run.value.join(""));
            continue;
          }
          const old = run.removed ? run.value : [];
          const fresh = run.added ? run.value : diff[n + 1]?.added ? diff[++n].value : [];
          for (let k = 0; k < Math.max(old.length, fresh.length); k++)
            add(section, old[k] ?? "", fresh[k] ?? "");
        }
      }
      parts.push(row.end);
    });
  } else add("方案", before, after);
  return {
    changes,
    select(accept: number[]) {
      const selected = new Set(accept);
      if (selected.size !== accept.length || accept.some((n) => !Number.isInteger(n) || !changes[n])) return;
      const body = parts
        .map((item) =>
          typeof item === "string" ? item : selected.has(item.index) ? item.after : item.before
        )
        .join("");
      if (!body.trim() || body.length > 30000 || (previous && next && !outline(body))) return;
      return body;
    },
  };
}
