// Compatibility shim: canonical SecurityRules lives in packages/shared so packages/workspace-mcp never depends on apps/desktop.
export * from "../../../packages/shared/src/SecurityRules.js";
