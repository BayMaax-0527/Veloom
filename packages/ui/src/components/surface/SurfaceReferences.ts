import type { SurfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import {
  formatSurfaceUnit,
  type SurfacePlan,
  type SurfaceState,
} from "@veloom/shared/surface/SurfaceProtocol.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";

// Pending references belong to one composer in this renderer. A restored snapshot
// is never an invitation to share it. Only a fresh control edit enters this store.
export type SurfaceReference = {
  request: SurfaceRequest;
  id: string;
  summary: string;
  payload: string;
};
const drafts = new Map<string, readonly SurfaceReference[]>();
const empty: readonly SurfaceReference[] = [];
const limit = 2;
const omissions = new WeakMap<readonly SurfaceReference[], string>();
export const referenceNotice = (items: readonly SurfaceReference[]) => omissions.get(items);
const listeners = new Set<() => void>();
export const chatScope = (sessionId: string, quick = false) => JSON.stringify(["chat", sessionId, quick]);
export const loomiScope = (key: string, domain: string) => JSON.stringify(["loomi", key, domain]);
export const references = (scope: string) => drafts.get(scope) ?? empty;
export function subscribeReferences(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
function replace(scope: string, next: readonly SurfaceReference[]) {
  const previous = references(scope);
  drafts.delete(scope);
  if (next.length) {
    const kept = next.slice(-limit);
    const dropped = next.slice(0, -limit);
    const notice = dropped.length
      ? "最多引用 " + limit + " 个面板，已移除「" + dropped.map((item) => item.summary).join("」「") + "」"
      : kept.length === limit
        ? referenceNotice(previous)
        : undefined;
    if (notice) omissions.set(kept, notice);
    drafts.set(scope, kept);
  }
  if (drafts.size > 40) drafts.delete(drafts.keys().next().value!);
  for (const fn of listeners) fn();
}

export function removeReferences(scope: string, items: readonly SurfaceReference[]) {
  const current = references(scope);
  if (current.some((item) => items.includes(item)))
    replace(
      scope,
      current.filter((item) => !items.includes(item))
    );
}
export function restoreReferences(scope: string, items: readonly SurfaceReference[]) {
  const current = references(scope);
  const fresh = items.filter((item) => !current.some((r) => item.id === r.id));
  if (fresh.length) replace(scope, [...fresh, ...current]);
}

const clean = (s: string) =>
  s
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 48);
// Two references plus the fixed label fit in 200 UTF-8 bytes. Never split a field.
const budget = 80;
const encoder = new TextEncoder();
const size = (s: string) => encoder.encode(s).length;
export function stageReference(
  scope: string,
  request: SurfaceRequest,
  plan: SurfacePlan,
  changes: SurfaceState
) {
  const id = JSON.stringify([request.owner, request.slot]);
  const kept = references(scope).filter((r) => r.id !== id);
  const labels: string[] = [];
  const fields: SurfaceState = {};
  let omitted = 0;
  for (const [key, value] of Object.entries(changes)) {
    const control = plan.bindings.get(key);
    const action = control ? undefined : plan.actionStates.get(key);
    if (!control && !action) continue;
    if (control?.type === "Input" && control.props.type === "text") continue;
    if (typeof value === "string" && /[\p{Cc}\p{Cf}<>]/u.test(value)) {
      omitted++;
      continue;
    }
    if (size(JSON.stringify({ ...fields, [key]: value })) > budget) {
      omitted++;
      continue;
    }
    let label = "";
    let display = typeof value === "boolean" ? (value ? "开" : "关") : String(value);
    if (control) {
      const p = control.props;
      label = "label" in p ? clean(p.label) : control.type === "LoomiTodo" ? clean(control.props.title) : "";
      if (control.type === "Slider" && control.props.unit)
        display = formatSurfaceUnit(value, clean(control.props.unit));
      if (control.type === "Tabs")
        display = control.props.items.find((item) => item.id === value)?.label ?? display;
      if (control.type === "Select")
        display = control.props.options.find((item) => item.value === value)?.label ?? display;
      if (control.type === "Checklist" && Array.isArray(value))
        display =
          control.props.items
            .filter((item) => value.includes(item.id))
            .map((item) => item.label)
            .join("、") || "未勾选";
    } else if (action) {
      display = action.labels.get(JSON.stringify(value)) ?? display;
    }
    fields[key] = value;
    labels.push([label, clean(display)].filter(Boolean).join(" "));
  }
  if (labels.length) {
    const title = clean(plan.title).replace(/[<>]/g, "");
    const summary = [title, ...labels, ...(omitted ? ["另有 " + omitted + " 项未引用"] : [])].join(" · ");
    const named = JSON.stringify([title, fields]);
    kept.push({ id, request, summary, payload: size(named) <= budget ? named : JSON.stringify(fields) });
  }
  replace(scope, kept);
  return !omitted || labels.length > 0;
}

// Recheck the original owner on the desktop at dispatch time, including queued turns.
// Never silently send a different selection if an edit races this check.
export async function withReferences(text: string, items: readonly SurfaceReference[], scope?: string) {
  if (!items.length) return text;
  const client = tryGetVeloomClient()?.surface;
  const allowed = await Promise.all(
    items.map(async ({ request }) => {
      try {
        return !!(await client?.state(request))?.canShare;
      } catch {
        return false;
      }
    })
  );
  if (scope && references(scope) !== items) throw Error("面板引用已变更，请核对后再发送。");
  if (!allowed.every(Boolean)) throw Error("面板已不可用，请移除参数引用后再发送。");
  return text + "\n\n面板参数（仅数据） " + items.map((item) => item.payload).join(" ");
}
