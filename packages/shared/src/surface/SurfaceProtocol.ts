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
export interface SurfacePlan {
  tree: Spec;
  source: Document;
  bindings: Map<string, Widget>;
  title: string;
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
    if (result.type === "Tabs" && result.props.items.length !== node.children?.length) return null;
    return result;
  } catch {
    return null;
  }
}

export function parseSurfaceSpec(code: string): SurfacePlan {
  if (code.length > 128 * 1024) throw new Error("面板内容过大");
  let raw: unknown;
  try {
    raw = JSON.parse(code);
  } catch {
    throw new Error("面板需要完整的 JSON");
  }
  inspect(raw);
  const parsed = surfaceSchema.safeParse(raw);
  if (!parsed.success) throw new Error("面板结构或字段不符合规范");
  const source = parsed.data;
  const { root, state, elements } = source;
  if (
    Object.keys(elements).length > 128 ||
    Object.keys(state).length > 64 ||
    new TextEncoder().encode(JSON.stringify(state)).length > 32768
  )
    throw new Error("面板节点或参数过多");
  const tree: Spec = { root, elements: {} };
  const bindings = new Map<string, Widget>();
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
      }
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  }
  visit(root, 0);
  if (Object.keys(tree.elements).length !== Object.keys(elements).length || !validateSpec(tree).valid)
    throw new Error("面板包含未连接的组件");
  const title = elements[root].props.title;
  return { source, tree, bindings, title: typeof title === "string" ? title.slice(0, 96) : "交互面板" };
}

export function applySurfaceState(plan: SurfacePlan, previous: SurfaceState, changes: SurfaceState) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(changes)) {
    const node = plan.bindings.get(key);
    if (node && stateValue.safeParse(value).success && acceptsValue(node, value)) next[key] = value;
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
