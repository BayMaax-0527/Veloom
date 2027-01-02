import type { ApiToolDefinition } from "./ApiClientStream.js";

const MAX_MCP_SCHEMA_REF_DEPTH = 12;

function decodeJsonPointerSegment(seg: string): string {
  return seg.replace(/~1/g, "/").replace(/~0/g, "~");
}

function expandLocalMcpSchemaNode(
  node: unknown,
  defs: Readonly<Record<string, unknown>>,
  activeRefs: ReadonlySet<string>,
  depth: number
): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => expandLocalMcpSchemaNode(item, defs, activeRefs, depth + 1));
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.$ref === "string") {
    const match = /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(rec.$ref.trim());
    const refKey = match ? decodeJsonPointerSegment(match[1]!) : null;
    const target = refKey ? defs[refKey] : undefined;
    const siblingMeta: Record<string, unknown> = {};
    for (const key of ["description", "title", "default"] as const) {
      if (rec[key] !== undefined) siblingMeta[key] = rec[key];
    }
    if (
      !refKey ||
      !target ||
      typeof target !== "object" ||
      Array.isArray(target) ||
      depth >= MAX_MCP_SCHEMA_REF_DEPTH ||
      activeRefs.has(refKey)
    ) {
      return { type: "object", ...siblingMeta };
    }
    const nextActive = new Set(activeRefs);
    nextActive.add(refKey);
    const expanded = expandLocalMcpSchemaNode(target, defs, nextActive, depth + 1);
    if (expanded && typeof expanded === "object" && !Array.isArray(expanded)) {
      return { ...(expanded as Record<string, unknown>), ...siblingMeta };
    }
    return { type: "object", ...siblingMeta };
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (key === "$defs" || key === "definitions" || key === "$schema") continue;
    if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const propsOut: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
        propsOut[propName] = expandLocalMcpSchemaNode(propSchema, defs, activeRefs, depth + 1);
      }
      out.properties = propsOut;
    } else if (key === "items" || key === "additionalProperties") {
      out[key] = typeof val === "boolean" ? val : expandLocalMcpSchemaNode(val, defs, activeRefs, depth + 1);
    } else if (
      (key === "anyOf" || key === "oneOf" || key === "allOf" || key === "prefixItems") &&
      Array.isArray(val)
    ) {
      out[key] = val.map((branch) => expandLocalMcpSchemaNode(branch, defs, activeRefs, depth + 1));
    } else {
      out[key] = val;
    }
  }
  return out;
}

export function normalizeMcpInputSchema(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    const rec = schema as Record<string, unknown>;
    const defs: Record<string, unknown> = {
      ...(rec.definitions && typeof rec.definitions === "object" && !Array.isArray(rec.definitions)
        ? (rec.definitions as Record<string, unknown>)
        : {}),
      ...(rec.$defs && typeof rec.$defs === "object" && !Array.isArray(rec.$defs)
        ? (rec.$defs as Record<string, unknown>)
        : {}),
    };
    const expanded = expandLocalMcpSchemaNode(rec, defs, new Set(), 0) as Record<string, unknown>;
    return {
      type: typeof expanded.type === "string" ? expanded.type : "object",
      properties:
        expanded.properties && typeof expanded.properties === "object" && !Array.isArray(expanded.properties)
          ? expanded.properties
          : {},
      ...(Array.isArray(expanded.required) ? { required: expanded.required } : {}),
    };
  }
  return { type: "object", properties: {} };
}

export function inferMcpToolKind(toolName: string, description = ""): ApiToolDefinition["kind"] {
  const hay = `${toolName} ${description}`.toLowerCase();
  if (/(?:search|find|query|grep|list|browse)/.test(hay)) return "search";
  if (/(?:read|get|fetch|view|show|inspect|stat|describe)/.test(hay)) return "read";
  if (/(?:write|edit|update|create|upsert|delete|remove|patch|save|set|put|post)/.test(hay)) {
    return "edit";
  }
  if (/(?:run|exec|shell|command|bash|terminal|eval)/.test(hay)) return "execute";
  return "other";
}
