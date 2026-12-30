/**
 * `@loomer/core` — Top-level entry point.
 *
 * Re-exports all 8 clean subpath modules both flat (for ergonomic quickstarts)
 * and as namespaces (`ldce`, `storage`, `privacy`, `memory`, `proactive`,
 * `delivery`, `mcp`, `evalKit`). Consumers that want minimal bundle surface
 * should import directly from subpath exports such as `@loomer/core/memory` or
 * `@loomer/core/ldce`.
 */

export * as delivery from "./delivery/Index.js";
export * as evalKit from "./eval/Index.js";
export * as ldce from "./ldce/Index.js";
export * as mcp from "./mcp/Index.js";
export * as memory from "./memory/Index.js";
export * as privacy from "./privacy/Index.js";
export * as proactive from "./proactive/Index.js";
export * as storage from "./storage/Index.js";

export * from "./delivery/Index.js";
export * from "./eval/Index.js";
export * from "./ldce/Index.js";
export * from "./mcp/Index.js";
export * from "./memory/Index.js";
export * from "./privacy/Index.js";
export * from "./proactive/Index.js";
export * from "./storage/Index.js";
export { prepareShortFts } from "./storage/Index.js";
