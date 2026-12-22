import { t } from "@veloom/shared/I18n.js";
import type { CoreRevision } from "../../../shared/src/LoomCoreTypes.js";

export type DocumentText = Pick<CoreRevision, "title" | "body">;
export type Choices = Partial<Record<number, "mine" | "latest">>;
interface Difference {
  index: number;
  label: string;
  original: string;
  mine?: string;
  latest?: string;
}
type Part = string | Difference | undefined;
export interface DocumentMerge {
  conflicts: Difference[];
  resolve(choices: Choices): DocumentText | undefined;
}

export const sameText = (a: DocumentText, b: DocumentText) => a.title === b.title && a.body === b.body;

export function reviewedHead(entries: CoreRevision[], base: CoreRevision, minimum: number) {
  const original = entries.find((r) => r.id === base.id && r.revision === base.revision);
  const head = entries.at(-1);
  if (
    !original ||
    !sameText(original, base) ||
    head?.id !== base.id ||
    head.revision <= base.revision ||
    head.revision < minimum
  ) {
    throw new Error(t("cc.merge.cannotVerify"));
  }
  return head;
}

// History exposes text, not the database's section IDs. Match only unambiguous,
// ordered anchors. Between them allow substitutions, pure deletion or insertion.
// Do not guess where a replacement belongs across a move or a mixed-length gap.
function align(base: string[], text: string) {
  const lines = text === "" ? [] : text.split("\n\n");
  const positions = new Map<string, number>();
  base.forEach((line, i) => positions.set(line, positions.has(line) ? -1 : i));
  const parts: (string | undefined)[] = [];
  const additions = new Map<number, string[]>();
  let start = 0,
    from = 0;
  for (let end = 0; end <= lines.length; end++) {
    const to = end === lines.length ? base.length : positions.get(lines[end]);
    if (to === undefined) continue;
    if (to < from) return;
    if (to === from && end > start) additions.set(from, lines.slice(start, end));
    else if (end > start && end - start !== to - from) return;
    for (let i = from; i < to; i++) parts[i] = end === start ? undefined : lines[start + i - from];
    if (to < base.length) parts[to] = base[to];
    start = end + 1;
    from = to + 1;
  }
  return { parts, additions };
}

export function planDocumentMerge(
  base: DocumentText,
  mine: DocumentText,
  latest: DocumentText,
  translateFn: typeof t = t
): DocumentMerge | undefined {
  const conflicts: Difference[] = [];
  function combine(label: string, original: string, local?: string, remote?: string): Part {
    if (local === remote || remote === original) return local;
    if (local === original) return remote;
    const part = { index: conflicts.length, label, original, mine: local, latest: remote };
    conflicts.push(part);
    return part;
  }
  const title = combine(translateFn("cc.merge.titleField"), base.title, mine.title, latest.title);
  const body: Part[] = [];
  if (mine.body === latest.body || latest.body === base.body) body.push(mine.body);
  else if (mine.body === base.body) body.push(latest.body);
  else {
    const source = base.body.split("\n\n");
    const a = align(source, mine.body);
    const b = align(source, latest.body);
    if (!a || !b) return;
    for (let i = 0; i <= source.length; i++) {
      const insert = a.additions.get(i);
      const other = b.additions.get(i);
      if (insert && other) {
        // A user can resolve competing insertions by explicitly including all
        // of the saved lines in the same order, without dropping their own.
        let matched = 0;
        for (const line of insert) if (line === other[matched]) matched++;
        if (matched !== other.length) return;
      }
      for (const line of insert ?? other ?? []) body.push(line);
      if (i < source.length)
        body.push(
          combine(translateFn("cc.merge.paragraphN", { index: i + 1 }), source[i], a.parts[i], b.parts[i])
        );
    }
  }
  return {
    conflicts,
    resolve(choices) {
      if (conflicts.some((c) => !choices[c.index])) return;
      const pick = (p: Part) => (typeof p === "object" ? p[choices[p.index]!] : p);
      return {
        title: pick(title)!,
        body: body
          .map(pick)
          .filter((p) => p !== undefined)
          .join("\n\n"),
      };
    },
  };
}

export function invalidMerge(text: DocumentText) {
  if (!text.title.trim()) return t("cc.merge.titleEmpty");
  if (text.title.trim().length > 200 || text.body.length > 120000) return t("cc.merge.contentTooLong");
}

// A successful stale save can include another writer's paragraphs. Rebase the
// keystrokes since dispatch before AutoSaveRegistry sends its next snapshot.
export function afterDocumentSave(sent: DocumentText, typed: DocumentText, saved: DocumentText) {
  if (sameText(sent, typed)) return saved;
  if (sameText(sent, saved)) return typed;
  const next = planDocumentMerge(sent, typed, saved)?.resolve({});
  if (next && !invalidMerge(next)) return next;
}
