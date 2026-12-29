import { randomUUID } from "node:crypto";
import type { CoreEdit } from "@veloom/shared/LoomCoreTypes.js";
import { check, type Section, type StoredRevision } from "./Contracts.js";

function changes(base: Section[], body: string) {
  const values = body.split("\n\n");
  const reserved = new Set<string>();
  // Reserve direct matches before assigning moved or repeated paragraphs to remaining anchors.
  const result = values.map((text, i) => {
    if (base[i]?.text !== text) return undefined;
    reserved.add(base[i].id);
    return base[i];
  });
  const moves = new Map<string, Section[]>();
  for (const part of base.toReversed())
    if (!reserved.has(part.id)) {
      if (!moves.has(part.text)) moves.set(part.text, []);
      moves.get(part.text)!.push(part);
    }
  for (let i = 0; i < result.length; i++)
    if (!result[i]) {
      const moved = moves.get(values[i])?.pop();
      if (moved) {
        reserved.add(moved.id);
        result[i] = moved;
      }
    }
  const modified = base.filter((old) => !reserved.has(old.id));
  const sections = result.map((part, i) => {
    if (part) return part;
    const old = base[i] && !reserved.has(base[i].id) ? base[i] : null;
    if (old) reserved.add(old.id);
    return { id: old?.id ?? randomUUID(), text: values[i], refs: old?.refs ?? [], human: true };
  });
  return { sections, modified };
}

const paragraphConflict = "同一段已有新版本，请对比差异后再保存。输入已保留";
const orderConflict = "段落顺序或插入位置冲突，请对比差异后再保存。输入已保留";
const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

function combine(base: Section[], current: Section[], incoming: Section[]) {
  const anchors = new Set(base.map((s) => s.id));
  const saved = new Map(current.map((s) => [s.id, s]));
  const submitted = new Map(incoming.map((s) => [s.id, s]));
  const kept = new Map<string, Section>();
  for (const original of base) {
    const head = saved.get(original.id);
    const next = submitted.get(original.id);
    if (!head || !next) {
      // A deletion wins only when the other writer did not edit the deleted paragraph.
      check(
        (!head || head.text === original.text) && (!next || next.text === original.text),
        paragraphConflict
      );
      continue;
    }
    if (next.text === original.text || next.text === head.text) kept.set(head.id, head);
    else {
      check(head.text === original.text, paragraphConflict);
      kept.set(next.id, next);
    }
  }
  // Resolve moves separately from edits. Both sides may move the same anchors in the same order.
  const sequence = (parts: Section[]) => parts.filter((s) => kept.has(s.id)).map((s) => s.id);
  const before = [...kept.keys()];
  const latest = sequence(current);
  const desired = sequence(incoming);
  const order = sameOrder(before, desired) ? latest : desired;
  check(sameOrder(latest, before) || sameOrder(latest, order), orderConflict);
  const positions = new Map(order.map((id, i) => [id, i]));
  const slots = new Map<number, Section[]>();
  for (const parts of [current, incoming]) {
    let left = -1;
    let additions: Section[] = [];
    const closeGap = (right: number) => {
      if (additions.length) {
        // Keep each insertion between its original neighbors. Never move it to the tail on a stale save.
        check(right === left + 1, orderConflict);
        const prior = slots.get(right);
        if (prior)
          check(
            prior.length === additions.length && prior.every((s, i) => s.text === additions[i].text),
            orderConflict
          );
        else slots.set(right, additions);
        additions = [];
      }
      left = right;
    };
    for (const part of parts) {
      if (!anchors.has(part.id)) additions.push(part);
      else if (kept.has(part.id)) closeGap(positions.get(part.id)!);
    }
    closeGap(order.length);
  }
  return order
    .flatMap((id, i) => [...(slots.get(i) ?? []), kept.get(id)!])
    .concat(slots.get(order.length) ?? []);
}

type Version = Pick<StoredRevision, "title" | "sections" | "body" | "revision">;
export function merge(base: Version, head: Version, input: CoreEdit) {
  const titleChanged = input.title !== base.title;
  const title = titleChanged ? input.title : head.title;
  check(!titleChanged || head.title === base.title || head.title === title, paragraphConflict);
  if (input.body === base.body || input.body === head.body)
    return { title, sections: head.sections, modified: [] };
  const { sections, modified } =
    input.id.startsWith("doc:") && !input.body
      ? { sections: [], modified: base.sections }
      : changes(base.sections, input.body);
  if (base.revision === head.revision) return { title, sections, modified };
  return { title, sections: combine(base.sections, head.sections, sections), modified };
}
