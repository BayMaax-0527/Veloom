import { createHash } from "node:crypto";
import { z } from "zod";
import { extractStructuredJson } from "./LlmResilience.js";

export const DEFAULT_RATIONALE_DESCRIPTION =
  "Brief internal step-by-step reasoning before deciding the remaining fields; null if trivial.";

export type OpenAiStrictJsonSchemaPayload = { name: string; strict: true; schema: Record<string, unknown> };

export interface CompiledOutputContract {
  id: string;
  schemaDigest: string;
  openAiStrict: OpenAiStrictJsonSchemaPayload;
  openAiStrictWithRationale?: OpenAiStrictJsonSchemaPayload;
  geminiJsonSchema: Record<string, unknown>;
  geminiJsonSchemaWithRationale?: Record<string, unknown>;
  compactDsl: string;
  compactDslWithRationale?: string;
  complexReasoning: boolean;
}

export interface TargetCompileOptions {
  injectRationale?: boolean;
  discriminantKeys?: ReadonlySet<string> | readonly string[];
  rationaleDescription?: string;
}

export interface CompileOutputContractOptions extends Omit<TargetCompileOptions, "injectRationale"> {
  complexReasoning: boolean;
}

export interface ParseCompiledSchemaOptions {
  normalizeInbound?: (raw: unknown) => unknown;
  stripRationale?: boolean;
}

export type CompiledParseResult<T> =
  | { success: true; data: T; rationale?: string }
  | { success: false; error: string; zodError?: z.ZodError; raw?: unknown };

export class ForcedBooleanGateError extends Error {
  readonly path: string;
  constructor(path: string, detail: string) {
    super(`Forced boolean gate rejected at "${path}": ${detail}`);
    this.name = "ForcedBooleanGateError";
    this.path = path;
  }
}

type JsonSchemaNode = Record<string, unknown>;
type TransformMode = "openai" | "gemini" | "standard";

const GEMINI_STRIPPED = new Set(
  "$schema $id $comment $defs definitions examples default minLength maxLength pattern format propertyNames".split(
    " "
  )
);
const OPENAI_STRIPPED = new Set([
  ...GEMINI_STRIPPED,
  ..."minItems maxItems uniqueItems minimum maximum exclusiveMinimum exclusiveMaximum multipleOf".split(" "),
]);
const STRICT_SCALAR_FALLBACK: JsonSchemaNode = {
  anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }],
};

const isObj = (v: unknown): v is JsonSchemaNode => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const toKeySet = (keys?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> =>
  !keys ? new Set() : keys instanceof Set ? keys : new Set(keys);

function sha256Canonical(value: unknown): string {
  const replacer = (_k: string, v: unknown) =>
    !isObj(v)
      ? v
      : Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]])
        );
  return createHash("sha256").update(JSON.stringify(value, replacer)).digest("hex");
}

function sanitizeOpenAiSchemaName(name: string): string {
  return (
    name
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "structured_output"
  ).slice(0, 64);
}

function toBaseJsonSchema(wireSchema: z.ZodType): JsonSchemaNode {
  const raw = z.toJSONSchema(wireSchema, { io: "input", unrepresentable: "any" });
  if (!isObj(raw)) throw new Error("Compiled Zod schema did not produce a JSON Schema object");
  return raw;
}

function extractDefs(root: JsonSchemaNode): Record<string, JsonSchemaNode> {
  const defs: Record<string, JsonSchemaNode> = {};
  for (const key of ["$defs", "definitions"] as const) {
    const box = root[key];
    if (!isObj(box)) continue;
    for (const [k, v] of Object.entries(box)) if (isObj(v)) defs[k] = v;
  }
  return defs;
}

function lookupRefTarget(
  ref: string,
  root: JsonSchemaNode,
  defs: Record<string, JsonSchemaNode>
): JsonSchemaNode | null {
  if (ref === "#") return root;
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  return match ? (defs[decodeURIComponent(match[1]!.replace(/~1/g, "/").replace(/~0/g, "~"))] ?? null) : null;
}

function inlineSchemaRefs(
  node: unknown,
  root: JsonSchemaNode,
  defs: Record<string, JsonSchemaNode>,
  resolving: Set<string> = new Set()
): unknown {
  if (Array.isArray(node)) return node.map((item) => inlineSchemaRefs(item, root, defs, resolving));
  if (!isObj(node)) return node;
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    if (resolving.has(ref)) return { ...STRICT_SCALAR_FALLBACK };
    const target = lookupRefTarget(ref, root, defs);
    if (target) {
      const nextResolving = new Set(resolving).add(ref);
      const { $ref: _ignored, ...siblings } = node;
      const inlined = inlineSchemaRefs(target, root, defs, nextResolving);
      return isObj(inlined)
        ? { ...inlined, ...(inlineSchemaRefs(siblings, root, defs, nextResolving) as JsonSchemaNode) }
        : inlined;
    }
  }
  const out: JsonSchemaNode = {};
  for (const [k, v] of Object.entries(node)) {
    if (k !== "$defs" && k !== "definitions") out[k] = inlineSchemaRefs(v, root, defs, resolving);
  }
  return out;
}

function resolveAndInlineRoot(rawSchema: JsonSchemaNode): JsonSchemaNode {
  const inlined = inlineSchemaRefs(rawSchema, rawSchema, extractDefs(rawSchema));
  if (!isObj(inlined)) throw new Error("Resolved JSON Schema root must be an object");
  return inlined;
}

function isForcedTrueBooleanSchema(node: JsonSchemaNode): boolean {
  if (node.const === true) return true;
  if (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === true) return true;
  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const branches = node[unionKey];
    if (!Array.isArray(branches) || branches.length === 0) continue;
    const nonNull = branches.filter((b) => !(isObj(b) && b.type === "null"));
    if (nonNull.length > 0 && nonNull.every((b) => isObj(b) && isForcedTrueBooleanSchema(b))) return true;
  }
  return Array.isArray(node.allOf) && node.allOf.some((b) => isObj(b) && isForcedTrueBooleanSchema(b));
}

function getBooleanLiteral(node: unknown): boolean | null {
  if (!isObj(node)) return null;
  if (typeof node.const === "boolean") return node.const;
  return Array.isArray(node.enum) && node.enum.length === 1 && typeof node.enum[0] === "boolean"
    ? node.enum[0]
    : null;
}

function findBalancedBooleanDiscriminants(variants: readonly unknown[]): Set<string> {
  const objVars = variants.filter((v): v is JsonSchemaNode => isObj(v) && isObj(v.properties));
  if (objVars.length < 2) return new Set();
  const keys = new Set(objVars.flatMap((v) => Object.keys(v.properties as JsonSchemaNode)));
  const balanced = new Set<string>();
  for (const key of keys) {
    const vals = objVars.map((v) => getBooleanLiteral((v.properties as JsonSchemaNode)[key]));
    if (vals.every((b) => b !== null) && vals.includes(true) && vals.includes(false)) balanced.add(key);
  }
  return balanced;
}

/** Compile-time anti-rubber-stamp guard rejecting non-discriminant `const: true` / `enum: [true]`. */
export function assertNoForcedBooleanGate(
  rawSchema: unknown,
  discriminantKeys?: ReadonlySet<string> | readonly string[]
): void {
  if (!isObj(rawSchema)) return;
  const target =
    "$defs" in rawSchema || "definitions" in rawSchema ? resolveAndInlineRoot(rawSchema) : rawSchema;
  const explicit = toKeySet(discriminantKeys);
  const visited = new WeakSet<object>();

  const walk = (node: unknown, path: string, activeDisc: ReadonlySet<string>): void => {
    if (!isObj(node) || visited.has(node)) return;
    visited.add(node);
    if (isObj(node.properties)) {
      for (const [propName, propSchema] of Object.entries(node.properties)) {
        const propPath = path ? `${path}.${propName}` : propName;
        if (isObj(propSchema) && !activeDisc.has(propName) && isForcedTrueBooleanSchema(propSchema)) {
          throw new ForcedBooleanGateError(
            propPath,
            "non-discriminant boolean property is locked to literal true; use z.boolean() in wireSchema and assert === true in host acceptPredicate"
          );
        }
        walk(propSchema, propPath, explicit);
      }
    }
    for (const unionKey of ["anyOf", "oneOf"] as const) {
      const branches = node[unionKey];
      if (!Array.isArray(branches)) continue;
      const autoDisc = findBalancedBooleanDiscriminants(branches);
      const branchDisc = autoDisc.size > 0 ? new Set([...explicit, ...autoDisc]) : explicit;
      for (let i = 0; i < branches.length; i += 1) walk(branches[i], `${path}[${unionKey}:${i}]`, branchDisc);
    }
    if (Array.isArray(node.allOf)) {
      for (let i = 0; i < node.allOf.length; i += 1) walk(node.allOf[i], `${path}[allOf:${i}]`, activeDisc);
    }
    if (node.items !== undefined) walk(node.items, `${path}[]`, explicit);
    if (Array.isArray(node.prefixItems)) {
      for (let i = 0; i < node.prefixItems.length; i += 1)
        walk(node.prefixItems[i], `${path}[${i}]`, explicit);
    }
    if (isObj(node.additionalProperties)) walk(node.additionalProperties, `${path}.*`, explicit);
  };
  walk(target, "", explicit);
}

const inferJsonType = (v: unknown): string =>
  v === null
    ? "null"
    : typeof v === "number"
      ? Number.isInteger(v)
        ? "integer"
        : "number"
      : Array.isArray(v)
        ? "array"
        : typeof v;

const isNullBranch = (n: unknown): boolean => isObj(n) && n.type === "null" && Object.keys(n).length === 1;
const isAlreadyNullable = (n: JsonSchemaNode): boolean =>
  n.type === "null" ||
  (Array.isArray(n.type) && n.type.includes("null")) ||
  (Array.isArray(n.anyOf) && n.anyOf.some((b) => isObj(b) && b.type === "null"));

function makeNullableStrict(node: JsonSchemaNode): JsonSchemaNode {
  if (isAlreadyNullable(node)) return node;
  const desc = typeof node.description === "string" && node.description ? node.description : undefined;
  if (Array.isArray(node.anyOf)) {
    return { anyOf: [...node.anyOf, { type: "null" }], ...(desc ? { description: desc } : {}) };
  }
  const { description: _ignored, ...rest } = node;
  return { anyOf: [rest, { type: "null" }], ...(desc ? { description: desc } : {}) };
}

function prependRationaleProperty(origProps: JsonSchemaNode, rationaleDescription?: string): JsonSchemaNode {
  const next: JsonSchemaNode = {
    rationale: isObj(origProps.rationale)
      ? origProps.rationale
      : {
          anyOf: [{ type: "string" }, { type: "null" }],
          description: rationaleDescription?.trim() || DEFAULT_RATIONALE_DESCRIPTION,
        },
  };
  for (const [k, v] of Object.entries(origProps)) if (k !== "rationale") next[k] = v;
  return next;
}

function expandTypeArray(
  node: JsonSchemaNode,
  types: readonly string[],
  mode: TransformMode
): JsonSchemaNode {
  const desc = typeof node.description === "string" && node.description ? node.description : undefined;
  const rawEnum = Array.isArray(node.enum) ? node.enum : undefined;
  const branches = types.map((t) => {
    const branch: JsonSchemaNode = { type: t };
    if (t === "object" && isObj(node.properties)) {
      branch.properties = node.properties;
      if (Array.isArray(node.required)) branch.required = node.required;
    }
    if (t === "array" && node.items !== undefined) branch.items = node.items;
    if (rawEnum) {
      const matching = rawEnum.filter((v) =>
        t === "null"
          ? v === null
          : t === "integer"
            ? typeof v === "number" && Number.isInteger(v)
            : typeof v === t
      );
      if (matching.length > 0) branch.enum = matching;
    }
    return transformSchemaNode(branch, mode);
  });
  return { anyOf: branches, ...(desc ? { description: desc } : {}) };
}

function transformSchemaNode(rawNode: JsonSchemaNode, mode: TransformMode): JsonSchemaNode {
  const stripped = mode === "openai" ? OPENAI_STRIPPED : GEMINI_STRIPPED;
  const node: JsonSchemaNode = {};
  for (const [k, v] of Object.entries(rawNode)) if (!stripped.has(k)) node[k] = v;
  const desc = typeof node.description === "string" && node.description ? node.description : undefined;

  if (Object.keys(node).every((k) => k === "description" || k === "title" || k === "$schema")) {
    return desc ? { ...STRICT_SCALAR_FALLBACK, description: desc } : { ...STRICT_SCALAR_FALLBACK };
  }
  if ("const" in node) {
    const val = node.const;
    delete node.const;
    if (val === null) {
      node.type = "null";
      delete node.enum;
    } else {
      if (!("type" in node)) node.type = inferJsonType(val);
      node.enum = [val];
    }
  }
  if (node.type === "null") delete node.enum;
  if (Array.isArray(node.type)) {
    const types = node.type.filter((t): t is string => typeof t === "string");
    if (types.length === 1) node.type = types[0];
    else if (types.length > 1) return expandTypeArray(node, types, mode);
  }
  for (const unionKey of ["oneOf", "anyOf"] as const) {
    const rawBranches = node[unionKey];
    if (!Array.isArray(rawBranches)) continue;
    delete node[unionKey];
    if (mode !== "openai") {
      const branches = rawBranches.map((b) =>
        isObj(b) ? transformSchemaNode(b, mode) : { ...STRICT_SCALAR_FALLBACK }
      );
      return { anyOf: branches, ...(desc ? { description: desc } : {}) };
    }
    const transformed: JsonSchemaNode[] = [];
    let sawNull = false;
    const pushBranch = (c: JsonSchemaNode) => {
      if (isNullBranch(c)) {
        if (!sawNull) {
          sawNull = true;
          transformed.push(c);
        }
      } else transformed.push(c);
    };
    for (const branch of rawBranches) {
      const next = isObj(branch) ? transformSchemaNode(branch, mode) : { ...STRICT_SCALAR_FALLBACK };
      if (Array.isArray(next.anyOf) && Object.keys(next).every((k) => k === "anyOf" || k === "description")) {
        for (const inner of next.anyOf) if (isObj(inner)) pushBranch(inner);
      } else pushBranch(next);
    }
    return { anyOf: transformed, ...(desc ? { description: desc } : {}) };
  }
  if (!("type" in node)) {
    if (isObj(node.properties)) node.type = "object";
    else if (node.items !== undefined) node.type = "array";
    else if (Array.isArray(node.enum) && node.enum.length > 0) {
      const distinct = [...new Set(node.enum.map(inferJsonType))];
      if (distinct.length === 1) node.type = distinct[0];
    }
  }
  if (node.type === "object") {
    const hasFixed = isObj(node.properties);
    if (mode === "openai") {
      if (!hasFixed && isObj(node.additionalProperties)) {
        throw new Error(
          "OpenAI strict schema does not support dynamic-key records (z.record / additionalProperties schema without fixed properties); use fixed object properties or { columns, cells }"
        );
      }
      const rawProps = hasFixed ? (node.properties as JsonSchemaNode) : {};
      const origReq = new Set(
        Array.isArray(node.required) ? node.required.filter((r): r is string => typeof r === "string") : []
      );
      const nextProps: JsonSchemaNode = {};
      for (const [k, v] of Object.entries(rawProps)) {
        const compiled = isObj(v) ? transformSchemaNode(v, mode) : { ...STRICT_SCALAR_FALLBACK };
        nextProps[k] = origReq.has(k) ? compiled : makeNullableStrict(compiled);
      }
      return {
        type: "object",
        properties: nextProps,
        required: Object.keys(nextProps),
        additionalProperties: false,
        ...(desc ? { description: desc } : {}),
      };
    }
    const out: JsonSchemaNode = { type: "object", ...(desc ? { description: desc } : {}) };
    if (hasFixed) {
      const nextProps: JsonSchemaNode = {};
      for (const [k, v] of Object.entries(node.properties as JsonSchemaNode)) {
        nextProps[k] = isObj(v) ? transformSchemaNode(v, mode) : { ...STRICT_SCALAR_FALLBACK };
      }
      out.properties = nextProps;
      if (mode === "gemini") out.propertyOrdering = Object.keys(nextProps);
      if (Array.isArray(node.required)) {
        const req = node.required.filter(
          (r): r is string => typeof r === "string" && Object.hasOwn(nextProps, r)
        );
        if (req.length > 0) out.required = req;
      }
      out.additionalProperties = false;
    } else if (isObj(node.additionalProperties)) {
      out.additionalProperties = transformSchemaNode(node.additionalProperties, mode);
    } else {
      out.properties = {};
      if (mode === "gemini") out.propertyOrdering = [];
      out.additionalProperties = false;
    }
    return out;
  }
  if (node.type === "array") {
    const items = isObj(node.items) ? transformSchemaNode(node.items, mode) : { ...STRICT_SCALAR_FALLBACK };
    return { type: "array", items, ...(desc ? { description: desc } : {}) };
  }
  return node;
}

function compileAndGuardRoot(wireSchema: z.ZodType, options: TargetCompileOptions): JsonSchemaNode {
  const inlined = resolveAndInlineRoot(toBaseJsonSchema(wireSchema));
  assertNoForcedBooleanGate(inlined, options.discriminantKeys);
  return inlined;
}

function injectRationaleOnRoot(
  root: JsonSchemaNode,
  rationaleDescription: string | undefined,
  mode: "openai" | "gemini" | "dsl"
): void {
  if (!isObj(root.properties)) return;
  const nextProps = prependRationaleProperty(root.properties, rationaleDescription);
  root.properties = nextProps;
  if (mode === "openai") {
    root.required = Object.keys(nextProps);
  } else {
    if (mode === "gemini") root.propertyOrdering = Object.keys(nextProps);
    const prevReq = Array.isArray(root.required)
      ? root.required.filter((r): r is string => typeof r === "string" && r !== "rationale")
      : [];
    root.required = ["rationale", ...prevReq];
  }
}

/** Compile a Zod wire schema into an OpenAI Strict `json_schema` payload (`{ name, strict: true, schema }`). */
export function toOpenAiStrictSchema(
  name: string,
  wireSchema: z.ZodType,
  options: TargetCompileOptions = {}
): OpenAiStrictJsonSchemaPayload {
  const inlined = compileAndGuardRoot(wireSchema, options);
  if (inlined.type !== "object" || "anyOf" in inlined || "oneOf" in inlined) {
    throw new Error(
      `OpenAI strict schema "${name}" requires a root object schema (found "${String(inlined.type ?? "union")}")`
    );
  }
  const strictRoot = transformSchemaNode(inlined, "openai");
  if (strictRoot.type !== "object" || !isObj(strictRoot.properties)) {
    throw new Error(`OpenAI strict schema "${name}" failed to compile to a root object`);
  }
  if (options.injectRationale) injectRationaleOnRoot(strictRoot, options.rationaleDescription, "openai");
  return { name: sanitizeOpenAiSchemaName(name), strict: true, schema: strictRoot };
}

/** Compile a Zod wire schema into standard JSON Schema for OpenAI/MCP tools (without Gemini `propertyOrdering`). */
export function toStandardToolJsonSchema(
  wireSchema: z.ZodType,
  options: TargetCompileOptions = {}
): Record<string, unknown> {
  return transformSchemaNode(compileAndGuardRoot(wireSchema, options), "standard");
}

/** Compile a Zod wire schema into Gemini `generationConfig.responseJsonSchema` with `propertyOrdering`. */
export function toGeminiJsonSchema(
  wireSchema: z.ZodType,
  options: TargetCompileOptions = {}
): Record<string, unknown> {
  const geminiRoot = transformSchemaNode(compileAndGuardRoot(wireSchema, options), "gemini");
  if (options.injectRationale && geminiRoot.type === "object") {
    injectRationaleOnRoot(geminiRoot, options.rationaleDescription, "gemini");
  }
  return geminiRoot;
}

function renderDslNode(node: unknown, indent = 0): string {
  if (!isObj(node)) return "unknown";
  if ("const" in node) return JSON.stringify(node.const);
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return node.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  const union = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : undefined;
  if (union && union.length > 0) return union.map((b) => renderDslNode(b, indent)).join(" | ");
  if (Array.isArray(node.type))
    return node.type.map((t) => (t === "integer" ? "int" : String(t))).join(" | ");
  if (node.type === "object" || isObj(node.properties)) {
    if (!isObj(node.properties)) {
      return isObj(node.additionalProperties)
        ? `Record<string, ${renderDslNode(node.additionalProperties, indent)}>`
        : "Record<string, unknown>";
    }
    const entries = Object.entries(node.properties);
    if (entries.length === 0) return "{}";
    const reqSet = new Set(
      Array.isArray(node.required) ? node.required.filter((r): r is string => typeof r === "string") : []
    );
    const pad = "  ".repeat(indent + 1);
    const lines = entries.map(([key, val]) => {
      const desc =
        isObj(val) && typeof val.description === "string" && val.description.trim()
          ? ` // ${val.description.trim().replace(/\s+/g, " ").slice(0, 96)}`
          : "";
      return `${pad}${key}${reqSet.has(key) ? "" : "?"}: ${renderDslNode(val, indent + 1)};${desc}`;
    });
    return `{\n${lines.join("\n")}\n${"  ".repeat(indent)}}`;
  }
  if (node.type === "array" || node.items !== undefined) {
    const inner = renderDslNode(node.items, indent);
    return /^[a-z]+$/i.test(inner) ? `${inner}[]` : `Array<${inner}>`;
  }
  if (node.type === "string" && (node.format === "date-time" || node.format === "date")) {
    return node.format === "date-time" ? "ISODateTime" : "ISODate";
  }
  return node.type === "integer" ? "int" : typeof node.type === "string" ? node.type : "unknown";
}

/** Compile a Zod wire schema into an ultra-compact TypeScript/BAML-style type DSL. */
export function toCompactTypeDsl(wireSchema: z.ZodType, options: TargetCompileOptions = {}): string {
  const inlined = compileAndGuardRoot(wireSchema, options);
  if (options.injectRationale) injectRationaleOnRoot(inlined, options.rationaleDescription, "dsl");
  return renderDslNode(inlined, 0);
}

/** Compile a Zod wire schema once into a pure JSON-clonable `CompiledOutputContract`. */
export function compileOutputContract(
  id: string,
  wireSchema: z.ZodType,
  options: CompileOutputContractOptions
): CompiledOutputContract {
  const baseOpts: TargetCompileOptions = {
    injectRationale: false,
    discriminantKeys: options.discriminantKeys,
    rationaleDescription: options.rationaleDescription,
  };
  const ratOpts: TargetCompileOptions | undefined = options.complexReasoning
    ? { ...baseOpts, injectRationale: true }
    : undefined;
  const payload = {
    id,
    complexReasoning: options.complexReasoning,
    openAiStrict: toOpenAiStrictSchema(id, wireSchema, baseOpts),
    geminiJsonSchema: toGeminiJsonSchema(wireSchema, baseOpts),
    compactDsl: toCompactTypeDsl(wireSchema, baseOpts),
    ...(ratOpts
      ? {
          openAiStrictWithRationale: toOpenAiStrictSchema(id, wireSchema, ratOpts),
          geminiJsonSchemaWithRationale: toGeminiJsonSchema(wireSchema, ratOpts),
          compactDslWithRationale: toCompactTypeDsl(wireSchema, ratOpts),
        }
      : {}),
  };
  return { ...payload, schemaDigest: sha256Canonical(payload) };
}

interface ZodDefLike {
  type?: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  getter?: () => z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  items?: readonly z.ZodType[];
  options?: readonly z.ZodType[];
  discriminator?: string;
  left?: z.ZodType;
  right?: z.ZodType;
  valueType?: z.ZodType;
  values?: readonly unknown[];
  entries?: Record<string, unknown>;
}

const INNER_WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "catch", "readonly"]);
const getZodDef = (schema: z.ZodType): ZodDefLike => {
  const internal = schema as unknown as { _zod?: { def?: ZodDefLike }; def?: ZodDefLike };
  return internal._zod?.def ?? internal.def ?? {};
};
const unwrapZodInner = (def: ZodDefLike): z.ZodType | undefined =>
  def.type === "pipe"
    ? def.in
    : def.type === "lazy"
      ? def.getter?.()
      : def.type && INNER_WRAPPERS.has(def.type)
        ? def.innerType
        : undefined;

function schemaAcceptsNull(schema: z.ZodType, seen: WeakSet<object> = new WeakSet()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  const def = getZodDef(schema);
  if (def.type === "null" || def.type === "nullable" || def.type === "any" || def.type === "unknown") {
    return true;
  }
  if (def.type === "literal") return Array.isArray(def.values) && def.values.includes(null);
  if (def.type === "union")
    return Array.isArray(def.options) && def.options.some((o) => schemaAcceptsNull(o, seen));
  if (def.type === "intersection") {
    return Boolean(
      def.left && def.right && schemaAcceptsNull(def.left, seen) && schemaAcceptsNull(def.right, seen)
    );
  }
  const inner = unwrapZodInner(def);
  return inner ? schemaAcceptsNull(inner, seen) : false;
}

function unwrapToObjectShape(
  schema: z.ZodType,
  seen: WeakSet<object> = new WeakSet()
): Record<string, z.ZodType> | null {
  if (seen.has(schema)) return null;
  seen.add(schema);
  const def = getZodDef(schema);
  if (def.type === "object") return def.shape ?? null;
  const inner = unwrapZodInner(def);
  return inner ? unwrapToObjectShape(inner, seen) : null;
}

function matchesLiteralProp(propSchema: z.ZodType, candidate: unknown): boolean {
  const def = getZodDef(propSchema);
  if (def.type === "literal" && Array.isArray(def.values)) return def.values.includes(candidate);
  if (def.type === "enum" && isObj(def.entries)) return Object.values(def.entries).includes(candidate);
  return def.innerType ? matchesLiteralProp(def.innerType, candidate) : false;
}

function restoreObjectWithShape(shape: Record<string, z.ZodType>, value: JsonSchemaNode): JsonSchemaNode {
  const out: JsonSchemaNode = {};
  for (const [k, v] of Object.entries(value)) {
    if (Object.hasOwn(shape, k)) {
      const restored = restoreNullsForSchema(shape[k]!, v);
      if (restored !== undefined) out[k] = restored;
    } else out[k] = v;
  }
  return out;
}

function restoreNullsForSchema(schema: z.ZodType, value: unknown): unknown {
  if (value === null) return schemaAcceptsNull(schema) ? null : undefined;
  if (value === undefined) return undefined;
  const def = getZodDef(schema);
  const inner = unwrapZodInner(def);
  if (inner) return restoreNullsForSchema(inner, value);
  if (def.type === "object")
    return isObj(value) && def.shape ? restoreObjectWithShape(def.shape, value) : value;
  if (def.type === "array") {
    return Array.isArray(value) && def.element
      ? value.map((item) => restoreNullsForSchema(def.element!, item))
      : value;
  }
  if (def.type === "tuple") {
    return Array.isArray(value) && def.items
      ? value.map((item, idx) => (def.items![idx] ? restoreNullsForSchema(def.items![idx]!, item) : item))
      : value;
  }
  if (def.type === "record" && isObj(value) && def.valueType) {
    const out: JsonSchemaNode = {};
    for (const [k, v] of Object.entries(value)) {
      const r = restoreNullsForSchema(def.valueType, v);
      if (r !== undefined) out[k] = r;
    }
    return out;
  }
  if (def.type === "union" && Array.isArray(def.options) && def.options.length > 0) {
    if (isObj(value) && def.discriminator) {
      const discVal = value[def.discriminator];
      for (const opt of def.options) {
        const shape = unwrapToObjectShape(opt);
        if (shape?.[def.discriminator] && matchesLiteralProp(shape[def.discriminator]!, discVal)) {
          return restoreNullsForSchema(opt, value);
        }
      }
    }
    for (const opt of def.options) {
      const candidate = restoreNullsForSchema(opt, value);
      if (opt.safeParse(candidate).success) return candidate;
    }
    if (isObj(value)) {
      const firstObj = def.options.find((opt) => unwrapToObjectShape(opt) !== null);
      if (firstObj) return restoreNullsForSchema(firstObj, value);
    }
  }
  if (def.type === "intersection" && def.left && def.right) {
    if (isObj(value)) {
      const leftShape = unwrapToObjectShape(def.left);
      const rightShape = unwrapToObjectShape(def.right);
      if (leftShape || rightShape) {
        return restoreObjectWithShape({ ...(leftShape ?? {}), ...(rightShape ?? {}) }, value);
      }
    }
    return restoreNullsForSchema(def.right, restoreNullsForSchema(def.left, value));
  }
  return value;
}

function tryParseJson(raw: string): { ok: true; value: unknown } | null {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return null;
  }
}

function tryParseBalancedJsonObjects(text: string): { ok: true; value: unknown } | { ok: false } {
  let attempts = 0;
  for (let i = 0; i < text.length && attempts < 64; i += 1) {
    if (text[i] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}" && --depth === 0) {
        attempts += 1;
        const parsed = tryParseJson(text.slice(i, j + 1));
        if (parsed) return parsed;
        break;
      }
    }
  }
  return { ok: false };
}

export function extractJsonFromModelText(rawText: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false };
  const direct = tryParseJson(trimmed);
  if (direct) return direct;
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const body = match[1]?.trim();
    const parsed = body ? tryParseJson(body) : null;
    if (parsed) return parsed;
  }
  const balanced = tryParseBalancedJsonObjects(trimmed);
  if (balanced.ok) return balanced;
  const repaired = extractStructuredJson<unknown>(trimmed);
  return repaired.ok ? { ok: true, value: repaired.value } : { ok: false };
}

/**
 * Parse raw model text or an object against a compiled Zod schema:
 * extracts JSON, strips injected `rationale`, applies optional `normalizeInbound`,
 * restores strict-mode `null -> undefined` on non-nullable Zod fields, and runs `safeParse`.
 */
export function parseWithCompiledSchema<T>(
  zodSchema: z.ZodType<T>,
  rawTextOrObj: unknown,
  options: ParseCompiledSchemaOptions = {}
): CompiledParseResult<T> {
  let extracted: unknown = rawTextOrObj;
  if (typeof rawTextOrObj === "string") {
    const parsed = extractJsonFromModelText(rawTextOrObj);
    if (!parsed.ok) return { success: false, error: "模型未返回完整 JSON", raw: rawTextOrObj };
    extracted = parsed.value;
  }

  let rationale: string | undefined;
  let working: unknown = extracted;
  const rootShape = unwrapToObjectShape(zodSchema);
  if (
    options.stripRationale !== false &&
    !(rootShape && Object.hasOwn(rootShape, "rationale")) &&
    isObj(working) &&
    Object.hasOwn(working, "rationale")
  ) {
    if (typeof working.rationale === "string" && working.rationale.trim()) {
      rationale = working.rationale.trim();
    }
    const { rationale: _stripped, ...rest } = working;
    working = rest;
  }

  if (options.normalizeInbound) {
    try {
      working = options.normalizeInbound(working);
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : "输入归一化失败", raw: extracted };
    }
  }

  const result = zodSchema.safeParse(restoreNullsForSchema(zodSchema, working));
  if (!result.success) {
    const summary = result.error.issues
      .slice(0, 4)
      .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    return { success: false, error: `返回结构不完整 · ${summary}`, zodError: result.error, raw: extracted };
  }
  return { success: true, data: result.data, ...(rationale !== undefined ? { rationale } : {}) };
}
