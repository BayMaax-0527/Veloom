import { type Spec, validateSpec } from "@json-render/core";
import { z } from "zod";
import {
  acceptsValue,
  catalog,
  isSafeName,
  nameSchema,
  stateValue,
  type StateValue,
  type SurfaceState,
  type Widget,
} from "./SurfaceCatalog.js";
import { resolveSurfaceProps } from "./SurfaceExpressions.js";

export type { SurfaceState, StateValue, Widget };
const nodeSchema = z.strictObject({
  type: nameSchema,
  props: z.record(z.string(), z.unknown()).default({}),
  children: z.array(nameSchema).max(64).optional(),
});
const surfaceSchema = z.strictObject({
  version: z.literal(1).default(1),
  root: nameSchema,
  state: z.record(nameSchema, stateValue).default({}),
  elements: z.record(nameSchema, nodeSchema),
});
type Document = z.infer<typeof surfaceSchema>;
type Element = Document["elements"][string];
export interface SurfaceActionBinding {
  values: StateValue[];
  labels: Map<string, string>;
}
export interface SurfacePlan {
  tree: Spec;
  source: Document;
  bindings: Map<string, Widget>;
  actionStates: Map<string, SurfaceActionBinding>;
  title: string;
}

export function formatSurfaceUnit(value: StateValue, unit?: string): string {
  const text = String(value);
  if (!unit) return text;
  const trimmed = unit.trim();
  if (!trimmed) return text;
  return /^[%‰°′″]/.test(trimmed) ? text + trimmed : text + " " + trimmed;
}

const privileged = new Set([
  "prototype",
  "constructor",
  "__proto__",
  "verified",
  "cardId",
  "workId",
  "runLoomiOp",
  "ticket",
  "revision",
]);
function inspect(value: unknown, depth = 0) {
  if (depth > 24) throw new Error("面板嵌套过深");
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (privileged.has(key) || (key === "mode" && child === "bound"))
        throw new Error("面板不能声明宿主身份或执行权限");
      inspect(child, depth + 1);
    }
  }
}
const controls = new Set(["Slider", "Switch", "Tabs", "Select", "Checklist", "Input", "LoomiTodo", "Button"]);
export function resolveWidget(
  node: Element,
  state: SurfaceState,
  publishable: SurfaceState = state
): Widget | null {
  if (!Object.hasOwn(catalog, node.type)) return null;
  const type = node.type as keyof typeof catalog;
  try {
    // Bindings, action payloads and selectable values must remain static across edits.
    const outbound = type === "VeloomChart" || type.startsWith("Loomi");
    const props = controls.has(type)
      ? node.props
      : resolveSurfaceProps(node.props, outbound ? publishable : state);
    const parsed = catalog[type].safeParse(props);
    if (!parsed.success) return null;
    const result = { type, props: parsed.data } as Widget;
    if ("bind" in result.props && !acceptsValue(result, state[result.props.bind.slice(1)])) return null;
    if (
      result.type === "Button" &&
      result.props.onClick.type === "setState" &&
      !Object.hasOwn(state, result.props.onClick.bind.slice(1))
    )
      return null;
    if (result.type === "Tabs" && result.props.items.length !== node.children?.length) return null;
    return result;
  } catch {
    return null;
  }
}

function readSurface(code: string) {
  if (code.length > 128 * 1024) throw new Error("面板内容过大");
  let raw: unknown;
  try {
    raw = JSON.parse(code);
  } catch {
    throw new SyntaxError("面板需要完整的 JSON");
  }
  inspect(raw);
  const parsed = surfaceSchema.safeParse(raw);
  if (!parsed.success) throw new Error("面板结构或字段不符合规范");
  const source = parsed.data;
  const { state, elements } = source;
  if (
    Object.keys(elements).length > 128 ||
    Object.keys(state).length > 64 ||
    new TextEncoder().encode(JSON.stringify(state)).length > 32768
  )
    throw new Error("面板节点或参数过多");
  return source;
}

// A streaming preview is a static outline, never a renderer or a persistence owner.
export function surfaceOutline(code: string) {
  try {
    const { root, state, elements } = readSurface(code);
    if (!Object.hasOwn(elements, root)) return;
    const labels: string[] = [];
    for (const element of Object.values(elements)) {
      if (!controls.has(element.type)) continue;
      const control = resolveWidget(element, state);
      if (!control) continue;
      if (control.type === "Slider") {
        const { label, bind, unit } = control.props;
        labels.push(label + " " + state[bind.slice(1)] + (unit ?? ""));
      } else if (control.type === "Checklist") labels.push(control.props.items.length + " 项清单");
      else if (control.type === "Tabs") labels.push(control.props.items.map((t) => t.label).join(" / "));
      else if ("label" in control.props && control.type !== "Button") labels.push(control.props.label);
      if (labels.length === 6) break;
    }
    const title = elements[root].props.title;
    return {
      title: typeof title === "string" ? title.slice(0, 96) : "交互面板",
      labels,
      count: Object.keys(elements).length,
    };
  } catch {
    return;
  }
}

export function parseSurfaceSpec(code: string): SurfacePlan {
  const source = readSurface(code);
  const { root, state, elements } = source;
  const tree: Spec = { root, elements: {} };
  const bindings = new Map<string, Widget>();
  const actionStates = new Map<string, SurfaceActionBinding>();
  const buttonActions: Array<{ field: string; value: StateValue; label: string }> = [];
  let charts = 0;
  function visit(id: string, depth: number) {
    if (!isSafeName(id) || depth > 12 || Object.hasOwn(tree.elements, id) || !Object.hasOwn(elements, id))
      throw new Error("面板存在循环、重复或失效的组件引用");
    const node = elements[id];
    if (node.type === "VeloomChart" && ++charts > 6) throw new Error("单个面板最多展示 6 张图表");
    // Only trusted keys reach the third-party renderer. It owns layout traversal, never authority.
    tree.elements[id] = { type: "SurfaceNode", props: { id }, children: node.children };
    if (controls.has(node.type)) {
      const control = resolveWidget(node, state);
      if (control && "bind" in control.props) {
        const field = control.props.bind.slice(1);
        if (bindings.has(field)) throw new Error("每个参数只能由一个输入控件修改");
        bindings.set(field, control);
      } else if (control?.type === "Button" && control.props.onClick.type === "setState") {
        buttonActions.push({
          field: control.props.onClick.bind.slice(1),
          value: control.props.onClick.value,
          label: control.props.label,
        });
      }
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  }
  visit(root, 0);
  if (Object.keys(tree.elements).length !== Object.keys(elements).length || !validateSpec(tree).valid)
    throw new Error("面板包含未连接的组件");
  for (const act of buttonActions) {
    if (bindings.has(act.field) || !Object.hasOwn(state, act.field)) continue;
    let entry = actionStates.get(act.field);
    if (!entry) {
      entry = { values: [state[act.field]!], labels: new Map() };
      actionStates.set(act.field, entry);
    }
    const serialized = JSON.stringify(act.value);
    if (!entry.values.some((v) => JSON.stringify(v) === serialized)) entry.values.push(act.value);
    if (!entry.labels.has(serialized)) entry.labels.set(serialized, act.label);
  }
  const title = elements[root].props.title;
  return {
    source,
    tree,
    bindings,
    actionStates,
    title: typeof title === "string" ? title.slice(0, 96) : "交互面板",
  };
}

// Only for closed Markdown fences. A missing or repeated final brace is
// unambiguous if the entire remaining document passes strict validation.
// Never edit fields, values, expressions or the original model output.
export function parseSurfaceReply(code: string) {
  try {
    return { plan: parseSurfaceSpec(code), completed: false };
  } catch (original) {
    if (original instanceof SyntaxError && code.trimEnd().endsWith("}")) {
      for (const candidate of [code + "}", code.trimEnd().slice(0, -1)]) {
        try {
          const plan = parseSurfaceSpec(candidate);
          const state = plan.source.state;
          const shared = shareableSurfaceState(plan, state);
          if (Object.values(plan.source.elements).every((node) => resolveWidget(node, state, shared)))
            return { plan, completed: true };
        } catch {
          /* Preserve the original diagnostic and source. */
        }
      }
    }
    throw original;
  }
}

// Retain at most one validated result per node, scoped to one panel instance.
// State values are immutable. Both branches of a conditional are dependencies.
export function createWidgetResolver(node: Element) {
  const names = new Set<string>();
  function collect(value: unknown) {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if ((key === "$state" || key === "bind") && typeof child === "string" && child.startsWith("/"))
        names.add(child.slice(1));
      else collect(child);
    }
  }
  collect(node.props);
  const keys = [...names];
  let cached: { values: unknown[]; result: Widget | null } | undefined;
  return (state: SurfaceState, shared: SurfaceState) => {
    const values = keys.flatMap((key) => [state[key], shared[key]]);
    if (cached && values.every((value, i) => Object.is(value, cached?.values[i]))) return cached.result;
    cached = { values, result: resolveWidget(node, state, shared) };
    return cached.result;
  };
}

function acceptsActionValue(binding: SurfaceActionBinding, value: StateValue | undefined) {
  if (value === undefined) return false;
  const serialized = JSON.stringify(value);
  return binding.values.some((allowed) => JSON.stringify(allowed) === serialized);
}

export function applySurfaceState(plan: SurfacePlan, previous: SurfaceState, changes: SurfaceState) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(changes)) {
    if (!stateValue.safeParse(value).success) continue;
    const node = plan.bindings.get(key);
    if (node) {
      if (acceptsValue(node, value)) next[key] = value;
      continue;
    }
    const action = plan.actionStates.get(key);
    if (action && acceptsActionValue(action, value)) next[key] = value;
  }
  return new TextEncoder().encode(JSON.stringify(next)).length <= 32768 ? next : previous;
}

// Only local display widgets can read free text. Chart hotspots and suggested
// tasks may be shared, so their expressions cannot read volatile input.
export function shareableSurfaceState(plan: SurfacePlan, state: SurfaceState) {
  const result = { ...state };
  for (const [key, node] of plan.bindings) {
    if (node.type === "Input" && node.props.type === "text") delete result[key];
  }
  return result;
}
export function surfaceSnapshot(plan: SurfacePlan, state: SurfaceState) {
  const result: SurfaceState = {};
  for (const [key, node] of plan.bindings) {
    if (node.type === "Input" && node.props.type === "text") continue;
    const value = state[key];
    if (acceptsValue(node, value) && JSON.stringify(value) !== JSON.stringify(plan.source.state[key]))
      result[key] = value;
  }
  for (const [key, action] of plan.actionStates) {
    const value = state[key];
    if (acceptsActionValue(action, value) && JSON.stringify(value) !== JSON.stringify(plan.source.state[key]))
      result[key] = value;
  }
  return result;
}

export function buildSurfaceStateDiff(plan: SurfacePlan, state: SurfaceState) {
  const changes = surfaceSnapshot(plan, state);
  const fields: SurfaceState = {};
  let omitted = 0;
  for (const [key, value] of Object.entries(changes)) {
    if (new TextEncoder().encode(JSON.stringify({ ...fields, [key]: value })).length > 180) {
      omitted++;
      continue;
    }
    fields[key] = value;
  }
  return { fields, omitted };
}
