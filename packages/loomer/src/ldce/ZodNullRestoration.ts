import type { z } from "zod";

type JsonObjectNode = Record<string, unknown>;

const isObj = (v: unknown): v is JsonObjectNode => Boolean(v) && typeof v === "object" && !Array.isArray(v);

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

function getZodDef(schema: z.ZodType): ZodDefLike {
  const internal = schema as unknown as { _zod?: { def?: ZodDefLike }; def?: ZodDefLike };
  return internal._zod?.def ?? internal.def ?? {};
}

function unwrapZodInner(def: ZodDefLike): z.ZodType | undefined {
  if (def.type === "pipe") return def.in;
  if (def.type === "lazy") return def.getter?.();
  if (def.type && INNER_WRAPPERS.has(def.type)) return def.innerType;
  return undefined;
}

function schemaAcceptsNull(schema: z.ZodType, seen: WeakSet<object> = new WeakSet()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  const def = getZodDef(schema);
  if (def.type === "null" || def.type === "nullable" || def.type === "any" || def.type === "unknown") {
    return true;
  }
  if (def.type === "literal") return Array.isArray(def.values) && def.values.includes(null);
  if (def.type === "union") {
    return Array.isArray(def.options) && def.options.some((o) => schemaAcceptsNull(o, seen));
  }
  if (def.type === "intersection") {
    return Boolean(
      def.left && def.right && schemaAcceptsNull(def.left, seen) && schemaAcceptsNull(def.right, seen)
    );
  }
  const inner = unwrapZodInner(def);
  return inner ? schemaAcceptsNull(inner, seen) : false;
}

export function unwrapToObjectShape(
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

function restoreObjectWithShape(shape: Record<string, z.ZodType>, value: JsonObjectNode): JsonObjectNode {
  const out: JsonObjectNode = {};
  for (const [k, v] of Object.entries(value)) {
    if (Object.hasOwn(shape, k)) {
      const restored = restoreNullsForSchema(shape[k]!, v);
      if (restored !== undefined) out[k] = restored;
    } else out[k] = v;
  }
  return out;
}

/**
 * Restore strict-mode `null` values back to `undefined` for non-nullable Zod fields
 * while preserving explicit `null` values on `nullable()` / `nullish()` / `null` fields.
 */
export function restoreNullsForSchema(schema: z.ZodType, value: unknown): unknown {
  if (value === null) return schemaAcceptsNull(schema) ? null : undefined;
  if (value === undefined) return undefined;
  const def = getZodDef(schema);
  const inner = unwrapZodInner(def);
  if (inner) return restoreNullsForSchema(inner, value);
  if (def.type === "object") {
    return isObj(value) && def.shape ? restoreObjectWithShape(def.shape, value) : value;
  }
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
    const out: JsonObjectNode = {};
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
