import { followUpExpectationSchema } from "../LoomFollowUp.js";
import { z } from "zod";
import { CHART_FIELD_TYPES, veloomChartDefinitionSchema } from "../charts/ChartSchema.js";

export const isSafeName = (name: string) =>
  /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name) && !Object.hasOwn(Object.prototype, name) && name !== "prototype";
export const nameSchema = z.string().refine(isSafeName);
export const stateValue = z.union([
  z.number().finite(),
  z.boolean(),
  z.string().max(1000),
  z.array(z.string().max(96)).max(64),
]);
export type StateValue = z.infer<typeof stateValue>;
export type SurfaceState = Record<string, StateValue>;
const text = z.string().max(4096);
const label = z.string().trim().min(1).max(160);
const TONE_ALIASES: Record<string, "neutral" | "accent" | "success" | "warn" | "danger"> = {
  neutral: "neutral",
  default: "neutral",
  muted: "neutral",
  secondary: "neutral",
  gray: "neutral",
  accent: "accent",
  info: "accent",
  primary: "accent",
  blue: "accent",
  success: "success",
  ok: "success",
  positive: "success",
  green: "success",
  warn: "warn",
  warning: "warn",
  caution: "warn",
  amber: "warn",
  yellow: "warn",
  danger: "danger",
  error: "danger",
  critical: "danger",
  negative: "danger",
  red: "danger",
};
const tone = z.preprocess((raw) => {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string") {
    const normalized = TONE_ALIASES[raw.trim().toLowerCase()];
    if (normalized) return normalized;
  }
  return raw;
}, z.enum(["neutral", "accent", "success", "warn", "danger"]).optional());
const gap = z.enum(["xs", "sm", "md", "lg"]).optional();
const scalar = z.union([text, z.number(), z.boolean()]);
const bind = z.string().refine((s) => s.startsWith("/") && isSafeName(s.slice(1)));
const item = z.strictObject({ id: nameSchema, label, meta: text.optional() });
const items = z
  .array(item)
  .min(1)
  .max(64)
  .refine((all) => new Set(all.map((x) => x.id)).size === all.length);
const choice = z.strictObject({ value: z.string().min(1).max(96), label });
const card = { title: label, body: text.optional() };
const action = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("setState"), bind, value: stateValue }),
  z.strictObject({ type: z.literal("prefill"), text: label }),
  z.strictObject({ type: z.literal("reset") }),
]);
const rows = z
  .array(z.record(z.string().max(96), z.union([scalar, z.null()])))
  .min(1)
  .max(1000);
const chartFields = z
  .array(
    z.strictObject({
      id: label,
      name: label.optional(),
      type: z.enum(CHART_FIELD_TYPES).optional(),
      unitLabel: label.optional(),
    })
  )
  .max(64);
const chart = z
  .strictObject({
    id: label.optional(),
    description: text.optional(),
    title: label,
    subtitle: text.optional(),
    sourceNote: text.optional(),
    definition: veloomChartDefinitionSchema,
    rows: rows.optional(),
    fields: chartFields.optional(),
    data: z
      .strictObject({
        fields: chartFields.optional(),
        rows,
        issues: z.array(z.record(label, text)).max(64).optional(),
      })
      .optional(),
  })
  .refine((c) => !!(c.rows || c.data));
export const catalog = {
  Stack: z.strictObject({
    direction: z.enum(["row", "column"]).optional(),
    gap,
    align: z.enum(["start", "center", "end", "stretch"]).optional(),
    wrap: z.boolean().optional(),
  }),
  Grid: z.strictObject({ cols: z.number().int().min(1).max(4), gap }),
  Card: z.strictObject({
    title: label.optional(),
    subtitle: text.optional(),
    badge: label.optional(),
    tone,
    collapsible: z.boolean().optional(),
  }),
  Tabs: z.strictObject({ items, bind }),
  Text: z.strictObject({
    content: scalar,
    variant: z.enum(["body", "muted", "caption", "heading"]).optional(),
    tone,
  }),
  MetricRow: z.strictObject({
    items: z
      .array(
        z.preprocess(
          (raw) => {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
            const obj = raw as Record<string, unknown>;
            const next: Record<string, unknown> = { ...obj };
            if (next.delta === null || next.delta === "") delete next.delta;
            if (next.delta === undefined) {
              const alias = next.sublabel ?? next.subtitle ?? next.note ?? next.hint;
              if (alias !== undefined && alias !== null && alias !== "") next.delta = alias;
            }
            delete next.sublabel;
            delete next.subtitle;
            delete next.note;
            delete next.hint;
            if (typeof next.unit === "string" && next.unit.trim()) {
              const u = next.unit.trim();
              if (typeof next.value === "number" || typeof next.value === "string") {
                const vStr = String(next.value);
                if (!vStr.endsWith(u)) {
                  next.value = /^[%‰°′″]/.test(u) ? `${vStr}${u}` : `${vStr} ${u}`;
                }
              }
            }
            delete next.unit;
            return next;
          },
          z.strictObject({ label, value: scalar, delta: scalar.optional(), tone })
        )
      )
      .min(1)
      .max(12),
  }),
  Badge: z.strictObject({ label, tone }),
  Steps: z.strictObject({
    steps: z
      .array(z.strictObject({ title: label, detail: text.optional(), status: label.optional() }))
      .min(1)
      .max(32),
    activeBind: bind.optional(),
  }),
  DiffView: z.strictObject({ before: text, after: text, mode: z.enum(["inline", "split"]).optional() }),
  Slider: z
    .strictObject({
      label,
      min: z.number(),
      max: z.number(),
      step: z.number().positive().default(1),
      unit: label.optional(),
      bind,
    })
    .refine((p) => p.max > p.min && (p.max - p.min) / p.step <= 1000000),
  Switch: z.strictObject({ label, description: text.optional(), bind }),
  Select: z.strictObject({
    label,
    options: z
      .array(choice)
      .min(1)
      .max(64)
      .refine((all) => new Set(all.map((x) => x.value)).size === all.length),
    bind,
  }),
  Input: z.strictObject({
    label,
    type: z.enum(["text", "number"]).default("text"),
    placeholder: label.optional(),
    bind,
  }),
  Checklist: z.strictObject({ items, bind }),
  Button: z.strictObject({
    label,
    variant: z.enum(["primary", "soft", "ghost", "danger"]).optional(),
    onClick: action,
  }),
  Callout: z.preprocess(
    (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
      const obj = raw as Record<string, unknown>;
      const next: Record<string, unknown> = { ...obj };
      if (next.body === undefined && next.content !== undefined) {
        next.body = next.content;
      }
      delete next.content;
      if (typeof next.body === "number" || typeof next.body === "boolean") {
        next.body = String(next.body);
      }
      return next;
    },
    z.strictObject({ title: label.optional(), body: text, tone })
  ),
  VeloomChart: z.union([
    chart,
    z.strictObject({ block: chart }),
    z.strictObject({
      title: label,
      chartType: z.literal("line"),
      seriesExpr: rows,
      yLabel: label.optional(),
    }),
  ]),
  LoomiDataTable: z.strictObject({
    title: label,
    columns: z
      .array(z.strictObject({ key: nameSchema, label }))
      .min(1)
      .max(16),
    rows,
  }),
  LoomiTodo: z.strictObject({ ...card, bind }),
  LoomiEvent: z.strictObject({
    ...card,
    time: label,
    location: label.optional(),
    startIso: label.optional(),
    endIso: label.optional(),
    calendarId: label.optional(),
    allDay: z.boolean().optional(),
  }),
  LoomiDraft: z.strictObject({
    title: label,
    body: text,
    to: label.optional(),
    cc: z.array(label).max(10).optional(),
    account: label.optional(),
    inReplyTo: label.optional(),
    followUpExpectation: followUpExpectationSchema.optional(),
  }),
  LoomiConfirm: z.strictObject({ ...card, impacts: z.array(label).max(12) }),
  LoomiArtifact: z.strictObject({ title: label, body: text }),
  LoomiMemory: z.strictObject({ title: label, body: text, source: label.optional() }),
};
export type Widget = {
  [K in keyof typeof catalog]: { type: K; props: z.output<(typeof catalog)[K]> };
}[keyof typeof catalog];

export function acceptsValue(node: Widget, value: StateValue | undefined) {
  switch (node.type) {
    case "Slider": {
      const { min, max, step } = node.props;
      if (typeof value !== "number" || value < min || value > max) return false;
      const ticks = (value - min) / step;
      return Math.abs(ticks - Math.round(ticks)) < 1e-7;
    }
    case "Switch":
    case "LoomiTodo":
      return typeof value === "boolean";
    case "Input":
      return typeof value === (node.props.type === "text" ? "string" : "number");
    case "Tabs":
      return node.props.items.some((x) => x.id === value);
    case "Select":
      return node.props.options.some((x) => x.value === value);
    case "Checklist":
      return (
        Array.isArray(value) &&
        new Set(value).size === value.length &&
        value.every((v) => node.props.items.some((x) => x.id === v))
      );
    default:
      return false;
  }
}
