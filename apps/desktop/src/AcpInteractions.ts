import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type * as acp from "@agentclientprotocol/sdk";
import type {
  ElicitationContentValue,
  ElicitationDecisionPayload,
  ElicitationEnumOption,
  ElicitationFieldSpec,
  ElicitationRequestPayload,
  PermissionPolicy,
} from "../../../packages/shared/src/Types.js";
import {
  isSafeLinearRegexPattern,
  sanitizeApprovalText,
  sanitizeJsonForApprovalDisplay,
} from "./ApprovalTextSanitizer.js";
import { evaluateShellCommandPolicy } from "./SecurityRules.js";
import { isPrivateOrReservedIp } from "./WorkspaceToolsExtra.js";

const MAX_TRACKED_MCP_CALLS = 500;
const MAX_APPROVAL_DETAIL_CHARS = 16_000;
const MAX_PERM_KEY_RAW_ARGS_CHARS = 1024;
const MAX_ELICITATION_FIELDS = 50;
const MAX_ELICITATION_OPTIONS = 200;
const MAX_ELICITATION_PATTERN_LEN = 256;
const MAX_ELICITATION_URL_LEN = 2048;

const STRICT_MCP_TITLE_RE = /^mcp\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_:-]+)$/;
const UNSAFE_URL_CHARS_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const SHELL_COMMAND_INPUT_KEYS = [
  "command",
  "cmd",
  "Command",
  "Cmd",
  "shell_command",
  "shellCommand",
  "ShellCommand",
] as const;

export interface TrackedMcpToolCall {
  toolCallId: string;
  server?: string;
  tool?: string;
  title?: string;
  argumentsPreview?: string;
  argumentsKey?: string;
}

export interface ResolvedMcpApproval {
  isMcp: true;
  correlated: boolean;
  server?: string;
  tool?: string;
  title: string;
  summary: string;
  permKey: string | null;
}

export type AcpPermissionEvaluation =
  | { decision: "allow"; optionId: string }
  | { decision: "deny" }
  | {
      decision: "ask";
      title: string;
      kind: string;
      summary: string;
      permKey: string | null;
      allowRemember: boolean;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clipApprovalDetail(text: string, maxChars = MAX_APPROVAL_DETAIL_CHARS): string {
  const clean = sanitizeApprovalText(text);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n…[已截断：原始共 ${clean.length} 字符]`;
}

function normalizeShellCommandValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) parts.push(trimmed);
      } else if (typeof item === "number" || typeof item === "boolean") {
        parts.push(String(item));
      }
    }
    return parts.join(" ").trim();
  }
  return "";
}

export function extractShellCommandText(rawInput: unknown, fallbackTitle?: string | null): string {
  if (isRecord(rawInput)) {
    for (const key of SHELL_COMMAND_INPUT_KEYS) {
      if (!(key in rawInput)) continue;
      const extracted = normalizeShellCommandValue(rawInput[key]);
      if (extracted) return extracted;
    }
  }
  return typeof fallbackTitle === "string" ? fallbackTitle.trim() : "";
}

function hasShellCommandInput(rawInput: unknown): boolean {
  return extractShellCommandText(rawInput).length > 0;
}

function serializeArgsForApproval(raw: unknown): { preview?: string; key?: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    const key =
      trimmed.length <= MAX_PERM_KEY_RAW_ARGS_CHARS
        ? trimmed
        : `sha256:${createHash("sha256").update(trimmed).digest("hex")}`;
    return { preview: clipApprovalDetail(trimmed), key };
  }
  try {
    const rawSerialized = JSON.stringify(raw, null, 2);
    if (!rawSerialized || rawSerialized === "{}" || rawSerialized === "[]") return {};
    const key =
      rawSerialized.length <= MAX_PERM_KEY_RAW_ARGS_CHARS
        ? rawSerialized
        : `sha256:${createHash("sha256").update(rawSerialized).digest("hex")}`;
    return {
      preview: clipApprovalDetail(sanitizeJsonForApprovalDisplay(raw)),
      key,
    };
  } catch {
    const fallback = String(raw);
    const key =
      fallback.length <= MAX_PERM_KEY_RAW_ARGS_CHARS
        ? fallback
        : `sha256:${createHash("sha256").update(fallback).digest("hex")}`;
    return { preview: clipApprovalDetail(fallback), key };
  }
}

function extractMcpIdentity(
  rawInput: unknown,
  title?: string | null
): {
  server?: string;
  tool?: string;
  description?: string;
  argumentsPreview?: string;
  argumentsKey?: string;
} {
  let server: string | undefined;
  let tool: string | undefined;
  let description: string | undefined;
  let argumentsPreview: string | undefined;
  let argumentsKey: string | undefined;

  if (isRecord(rawInput)) {
    for (const key of [
      "server",
      "serverName",
      "ServerName",
      "server_name",
      "mcpServer",
      "mcp_server",
      "McpServer",
    ]) {
      const val = rawInput[key];
      if (typeof val === "string" && val.trim()) {
        server = sanitizeApprovalText(val.trim());
        break;
      }
    }

    for (const key of ["tool", "toolName", "ToolName", "tool_name", "mcpTool", "mcp_tool", "McpTool"]) {
      const val = rawInput[key];
      if (typeof val === "string" && val.trim()) {
        tool = sanitizeApprovalText(val.trim());
        break;
      }
    }

    if (typeof rawInput.description === "string" && rawInput.description.trim()) {
      description = clipApprovalDetail(rawInput.description.trim());
    }
    for (const key of ["arguments", "Arguments", "tool_arguments", "toolArguments"]) {
      if (key in rawInput && rawInput[key] !== undefined) {
        const serialized = serializeArgsForApproval(rawInput[key]);
        argumentsPreview = serialized.preview;
        argumentsKey = serialized.key;
        break;
      }
    }
  }

  if ((!server || !tool) && typeof title === "string") {
    const match = STRICT_MCP_TITLE_RE.exec(sanitizeApprovalText(title).trim());
    if (match) {
      if (!server) server = match[1];
      if (!tool) tool = match[2];
    }
  }

  return { server, tool, description, argumentsPreview, argumentsKey };
}

export function createAcpMcpApprovalTracker() {
  const calls = new Map<string, TrackedMcpToolCall>();

  function remember(entry: TrackedMcpToolCall): void {
    if (calls.has(entry.toolCallId)) {
      calls.delete(entry.toolCallId);
    } else if (calls.size >= MAX_TRACKED_MCP_CALLS) {
      const oldest = calls.keys().next().value;
      if (oldest !== undefined) calls.delete(oldest);
    }
    calls.set(entry.toolCallId, entry);
  }

  function observe(notification: acp.SessionNotification, expectedSessionId?: string | null): void {
    if (expectedSessionId && notification?.sessionId && notification.sessionId !== expectedSessionId) {
      return;
    }
    const update = notification?.update;
    if (!update || typeof update !== "object") return;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (!id) return;

    if (update.status === "completed" || update.status === "failed") {
      calls.delete(id);
      return;
    }

    const existing = calls.get(id);
    const metaMcp = isRecord(update._meta) && update._meta.is_mcp_tool_call === true;
    const hasNativeShellOrLoc =
      hasShellCommandInput(update.rawInput) ||
      (Array.isArray(update.locations) && update.locations.length > 0);
    if (!metaMcp && hasNativeShellOrLoc) {
      return;
    }
    const parsed = extractMcpIdentity(update.rawInput, update.title ?? existing?.title);
    const looksLikeMcp = metaMcp || Boolean(existing) || Boolean(parsed.server && parsed.tool);
    if (!looksLikeMcp) return;

    remember({
      toolCallId: id,
      server: parsed.server ?? existing?.server,
      tool: parsed.tool ?? existing?.tool,
      title:
        typeof update.title === "string" && update.title.trim()
          ? sanitizeApprovalText(update.title.trim())
          : existing?.title,
      argumentsPreview: parsed.argumentsPreview ?? existing?.argumentsPreview,
      argumentsKey: parsed.argumentsKey ?? existing?.argumentsKey,
    });
  }

  function getToolMeta(toolCallId?: string | null): TrackedMcpToolCall | undefined {
    if (!toolCallId) return undefined;
    return calls.get(toolCallId);
  }

  function resolveMcpApproval(params: acp.RequestPermissionRequest): ResolvedMcpApproval | null {
    const marked = isRecord(params._meta) && params._meta.is_mcp_tool_approval === true;
    const call = params.toolCall;
    if (!marked && hasShellCommandInput(call?.rawInput)) {
      return null;
    }
    const tracked = call?.toolCallId ? calls.get(call.toolCallId) : undefined;
    if (!marked && !tracked) return null;

    const inline = extractMcpIdentity(call?.rawInput, call?.title);
    const server = tracked?.server ?? inline.server;
    const tool = tracked?.tool ?? inline.tool;
    const argsPreview = tracked?.argumentsPreview ?? inline.argumentsPreview;
    const argsKey = tracked?.argumentsKey ?? inline.argumentsKey;
    const correlated = Boolean(server && tool);

    const readableHint = (call?.content ?? [])
      .map((item) =>
        item?.type === "content" && item.content?.type === "text" ? item.content.text.trim() : ""
      )
      .filter(Boolean)
      .join("\n");

    const isBuiltinWorkspace = server === "veloom-workspace";
    let title: string;
    if (isBuiltinWorkspace && tool === "veloom_get_canvas_selection") {
      title = "读取当前工作台选区";
    } else if (isBuiltinWorkspace && tool === "veloom_propose_mindmap_edit") {
      title = "提交思维导图修订建议";
    } else if (isBuiltinWorkspace && tool === "veloom_propose_edit") {
      title = "提交修订草稿";
    } else if (isBuiltinWorkspace && tool === "veloom_read_skill") {
      title = "读取已启用技能规则";
    } else if (isBuiltinWorkspace && tool === "veloom_read_pdf") {
      title = "读取 PDF 文档";
    } else if (isBuiltinWorkspace && tool === "veloom_edit_pdf") {
      title = "编辑 PDF 文档";
    } else if (isBuiltinWorkspace && tool === "veloom_present_files") {
      title = "展示成果交付卡";
    } else if (isBuiltinWorkspace && tool === "veloom_get_goal") {
      title = "查看持续目标状态";
    } else if (isBuiltinWorkspace && tool === "veloom_update_goal") {
      title = "更新持续目标进度";
    } else if (server && tool) {
      title = `MCP 工具：${server} / ${tool}`;
    } else if (server) {
      title = `MCP 确认：${server}`;
    } else {
      title = sanitizeApprovalText(call?.title?.trim() || "") || "MCP 工具调用确认";
    }

    const summaryParts: string[] = [];
    if (server && tool) {
      summaryParts.push(
        isBuiltinWorkspace
          ? `工作台工具「${server} / ${tool}」请求执行操作，请确认是否允许。`
          : `外部 MCP 工具「${server} / ${tool}」请求执行操作，请确认是否允许。`
      );
    } else if (server) {
      summaryParts.push(`MCP 服务「${server}」请求执行操作，请确认是否允许。`);
    } else {
      summaryParts.push("AI 请求调用外部 MCP 工具，请确认是否允许。");
    }
    if (inline.description) {
      summaryParts.push(inline.description);
    } else if (readableHint) {
      summaryParts.push(clipApprovalDetail(readableHint));
    }
    if (argsPreview) {
      summaryParts.push(`参数：${argsPreview}`);
    }

    return {
      isMcp: true,
      correlated,
      server,
      tool,
      title: sanitizeApprovalText(title),
      summary: sanitizeApprovalText(summaryParts.join("\n")),
      permKey: correlated
        ? JSON.stringify(argsKey ? ["acp_mcp", server, tool, argsKey] : ["acp_mcp", server, tool])
        : null,
    };
  }

  function clear(): void {
    calls.clear();
  }

  return { observe, getToolMeta, resolveMcpApproval, clear };
}

export function summarizeNativePermission(params: acp.RequestPermissionRequest): {
  title: string;
  kind: string;
  summary: string;
} {
  const tc = params.toolCall;
  const rawTitle = sanitizeApprovalText(tc?.title || tc?.kind || "执行操作").trim() || "执行操作";
  const kind = tc?.kind || "other";
  const isSensitiveNativeKind = kind === "execute" || kind === "edit" || kind === "delete" || kind === "move";

  if (!isSensitiveNativeKind) {
    if (
      rawTitle === "veloom_get_canvas_selection" ||
      rawTitle === "mcp.veloom-workspace.veloom_get_canvas_selection"
    ) {
      return {
        title: "读取当前工作台选区",
        kind,
        summary: "允许 AI 读取你在 Veloom 中打开的文件与选中段落。",
      };
    }
    if (
      rawTitle === "veloom_propose_mindmap_edit" ||
      rawTitle === "mcp.veloom-workspace.veloom_propose_mindmap_edit"
    ) {
      return {
        title: "提交思维导图修订建议",
        kind,
        summary: "允许 AI 向当前思维导图提交结构化修订草稿（需你在画布中勾选确认才会写入）。",
      };
    }
    if (rawTitle === "veloom_propose_edit" || rawTitle === "mcp.veloom-workspace.veloom_propose_edit") {
      return {
        title: "提交修订草稿",
        kind,
        summary: "允许 AI 向 Veloom 提交待审修订草稿（不会直接覆盖原文件）。",
      };
    }
  }

  if (kind === "edit" || kind === "delete" || kind === "move") {
    const locPaths = (tc?.locations ?? [])
      .map((l) => sanitizeApprovalText(l.path))
      .filter(Boolean)
      .slice(0, 12);
    const detail = locPaths.length > 0 ? `\n目标路径：${locPaths.join("、")}` : "";
    return {
      title: rawTitle,
      kind,
      summary: `AI 请求修改、移动或删除本地文件，请确认是否放行。${detail}`,
    };
  }
  if (kind === "execute") {
    const cmdText = extractShellCommandText(tc?.rawInput, tc?.title);
    const detail = cmdText ? `\n命令：${clipApprovalDetail(cmdText)}` : "";
    return {
      title: rawTitle,
      kind,
      summary: `AI 请求在项目目录内执行命令或工具，请确认是否放行。${detail}`,
    };
  }
  return { title: rawTitle, kind, summary: `AI 请求执行「${rawTitle}」，请确认是否允许。` };
}

export function getNativePermissionKey(params: acp.RequestPermissionRequest): string | null {
  const tc = params.toolCall as (acp.ToolCallUpdate & { name?: string }) | undefined;
  const kind = tc?.kind || "other";
  const title = (tc?.title || "").trim();
  const name = typeof tc?.name === "string" ? tc.name.trim() : "";
  const locations = Array.isArray(tc?.locations) ? tc.locations : [];
  const rawInput = tc?.rawInput ?? null;
  const hasRawInput =
    rawInput !== null &&
    rawInput !== undefined &&
    (typeof rawInput !== "object" || Object.keys(rawInput as Record<string, unknown>).length > 0);
  if (!title && !name && locations.length === 0 && !hasRawInput) {
    return null;
  }
  return JSON.stringify([kind, name, title, locations, rawInput]);
}

export function evaluateInteractiveAcpPermission(input: {
  params: acp.RequestPermissionRequest;
  policy: PermissionPolicy;
  mcpApproval: ResolvedMcpApproval | null;
  approvedPermissionKeys: ReadonlySet<string>;
  scoped: boolean[];
  hasProtectedFile: boolean;
  allowOpt?: acp.PermissionOption;
}): AcpPermissionEvaluation {
  const { params, policy, mcpApproval, approvedPermissionKeys, scoped, hasProtectedFile } = input;
  const allowOpt = input.allowOpt?.kind === "allow_once" ? input.allowOpt : undefined;

  if (mcpApproval) {
    // External MCP approvals must never be evaluated as shell commands (Codex correlated MCP approvals
    // omit toolCall.title/rawInput and would otherwise hit empty-shell deny).
    const allowRemember =
      !hasProtectedFile && mcpApproval.permKey !== null && policy.requireConfirmForExternalWrites === false;
    if (
      allowOpt &&
      allowRemember &&
      policy.rememberSessionApprovals &&
      approvedPermissionKeys.has(mcpApproval.permKey!)
    ) {
      return { decision: "allow", optionId: allowOpt.optionId };
    }
    return {
      decision: "ask",
      title: mcpApproval.title,
      kind: "mcp",
      summary: hasProtectedFile ? `${mcpApproval.summary}\n注意：涉及受保护敏感文件。` : mcpApproval.summary,
      permKey: allowRemember ? mcpApproval.permKey : null,
      allowRemember,
    };
  }

  const permKey = getNativePermissionKey(params);
  const toolKind = params.toolCall.kind ?? "other";
  if (
    allowOpt &&
    !hasProtectedFile &&
    policy.autoApproveProjectReads &&
    toolKind === "read" &&
    scoped.length > 0 &&
    scoped.every(Boolean)
  ) {
    return { decision: "allow", optionId: allowOpt.optionId };
  }
  if (
    allowOpt &&
    !hasProtectedFile &&
    policy.autoApproveProjectWrites &&
    toolKind === "edit" &&
    scoped.length > 0 &&
    scoped.every(Boolean)
  ) {
    return { decision: "allow", optionId: allowOpt.optionId };
  }
  if (toolKind === "execute") {
    const cmdText = extractShellCommandText(params.toolCall.rawInput, params.toolCall.title);
    const verdict = evaluateShellCommandPolicy(cmdText, policy);
    if (verdict.decision === "deny") {
      return { decision: "deny" };
    }
    if (allowOpt && !hasProtectedFile && verdict.decision === "allow") {
      return { decision: "allow", optionId: allowOpt.optionId };
    }
  }
  const allowRemember = !hasProtectedFile && permKey !== null;
  if (allowOpt && allowRemember && policy.rememberSessionApprovals && approvedPermissionKeys.has(permKey!)) {
    return { decision: "allow", optionId: allowOpt.optionId };
  }

  const summary = summarizeNativePermission(params);
  return {
    decision: "ask",
    title: summary.title,
    kind: summary.kind,
    summary: summary.summary,
    permKey: allowRemember ? permKey : null,
    allowRemember,
  };
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const zoneIdx = host.indexOf("%");
  const cleanHost = zoneIdx >= 0 ? host.slice(0, zoneIdx) : host;
  if (isIP(cleanHost) !== 0) {
    return isPrivateOrReservedIp(cleanHost);
  }
  return false;
}

/**
 * Validates and normalizes an untrusted ACP URL elicitation target:
 * - HTTPS only (blocks plaintext HTTP, loopback CSRF/SSRF, javascript:/file:/data:)
 * - Blocks userinfo (`user:pass@host`) authority phishing
 * - Blocks control/bidi spoofing characters and private/link-local/loopback hosts
 * - Returns canonical ASCII punycode `parsed.href`
 */
export function validateElicitationUrl(rawUrl: string): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.length > MAX_ELICITATION_URL_LEN || UNSAFE_URL_CHARS_RE.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const authority = trimmed.slice(parsed.protocol.length + 2).split(/[/?#]/, 1)[0] ?? "";
    if (authority.includes("@")) return null;
    if (isPrivateOrLocalHostname(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function isSafeElicitationPattern(pattern: string): boolean {
  return isSafeLinearRegexPattern(pattern, MAX_ELICITATION_PATTERN_LEN);
}

function parseEnumOptions(raw: unknown, enumNames?: unknown): ElicitationEnumOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const names = Array.isArray(enumNames) ? enumNames : null;
  const out: ElicitationEnumOption[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_ELICITATION_OPTIONS; i += 1) {
    const item = raw[i];
    if (typeof item === "string") {
      const customLabel =
        names && typeof names[i] === "string" && names[i].trim()
          ? sanitizeApprovalText(names[i].trim())
          : sanitizeApprovalText(item);
      out.push({ value: item, label: customLabel });
    } else if (isRecord(item) && typeof item.const === "string") {
      out.push({
        value: item.const,
        label:
          typeof item.title === "string" && item.title.trim()
            ? sanitizeApprovalText(item.title.trim())
            : sanitizeApprovalText(item.const),
        description:
          typeof item.description === "string" && item.description.trim()
            ? sanitizeApprovalText(item.description.trim())
            : undefined,
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseSchemaFields(schema: acp.ElicitationSchema | undefined): {
  fields: ElicitationFieldSpec[];
  unsupportedRequired: string[];
} {
  const props = schema?.properties;
  if (!isRecord(props)) return { fields: [], unsupportedRequired: [] };
  const requiredSet = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const fields: ElicitationFieldSpec[] = [];
  const unsupportedRequired: string[] = [];

  for (const [name, rawPropInput] of Object.entries(props)) {
    if (!Object.hasOwn(props, name)) continue;
    if (fields.length >= MAX_ELICITATION_FIELDS) break;
    if (!isRecord(rawPropInput)) {
      if (requiredSet.has(name)) unsupportedRequired.push(name);
      continue;
    }
    const rawProp: Record<string, unknown> = rawPropInput;

    let type = typeof rawProp.type === "string" ? rawProp.type : "";
    if (
      !type &&
      (Array.isArray(rawProp.enum) || Array.isArray(rawProp.oneOf) || Array.isArray(rawProp.anyOf))
    ) {
      const inferred = parseEnumOptions(rawProp.oneOf ?? rawProp.anyOf ?? rawProp.enum, rawProp.enumNames);
      if (inferred && inferred.length > 0) type = "string";
    }
    if (
      type !== "string" &&
      type !== "number" &&
      type !== "integer" &&
      type !== "boolean" &&
      type !== "array"
    ) {
      if (requiredSet.has(name)) unsupportedRequired.push(name);
      continue;
    }

    const title =
      typeof rawProp.title === "string" && rawProp.title.trim()
        ? sanitizeApprovalText(rawProp.title.trim())
        : sanitizeApprovalText(name);
    const description =
      typeof rawProp.description === "string" && rawProp.description.trim()
        ? sanitizeApprovalText(rawProp.description.trim())
        : undefined;
    const meta = isRecord(rawProp._meta) ? rawProp._meta : undefined;
    const codexMeta = meta && isRecord(meta.codex) ? meta.codex : undefined;
    const secret = codexMeta?.isSecret === true || meta?.secret === true;

    const field: ElicitationFieldSpec = {
      name,
      type,
      title,
      description,
      required: requiredSet.has(name),
      ...(secret ? { secret: true } : {}),
    };

    if (type === "string") {
      if (typeof rawProp.default === "string") field.defaultValue = rawProp.default;
      if (
        rawProp.format === "email" ||
        rawProp.format === "uri" ||
        rawProp.format === "date" ||
        rawProp.format === "date-time"
      ) {
        field.format = rawProp.format;
      }
      if (typeof rawProp.minLength === "number" && Number.isFinite(rawProp.minLength))
        field.minLength = rawProp.minLength;
      if (typeof rawProp.maxLength === "number" && Number.isFinite(rawProp.maxLength))
        field.maxLength = rawProp.maxLength;
      if (typeof rawProp.pattern === "string" && isSafeElicitationPattern(rawProp.pattern)) {
        field.pattern = rawProp.pattern;
      }
      field.options =
        parseEnumOptions(rawProp.oneOf) ??
        parseEnumOptions(rawProp.anyOf) ??
        parseEnumOptions(rawProp.enum, rawProp.enumNames);
    } else if (type === "number" || type === "integer") {
      if (typeof rawProp.default === "number" && Number.isFinite(rawProp.default))
        field.defaultValue = rawProp.default;
      if (typeof rawProp.minimum === "number" && Number.isFinite(rawProp.minimum))
        field.minimum = rawProp.minimum;
      if (typeof rawProp.maximum === "number" && Number.isFinite(rawProp.maximum))
        field.maximum = rawProp.maximum;
    } else if (type === "boolean") {
      if (typeof rawProp.default === "boolean") field.defaultValue = rawProp.default;
    } else if (type === "array") {
      if (Array.isArray(rawProp.default)) {
        field.defaultValue = rawProp.default.filter((v): v is string => typeof v === "string");
      }
      if (typeof rawProp.minItems === "number" && Number.isFinite(rawProp.minItems))
        field.minItems = rawProp.minItems;
      if (typeof rawProp.maxItems === "number" && Number.isFinite(rawProp.maxItems))
        field.maxItems = rawProp.maxItems;
      if (isRecord(rawProp.items)) {
        field.options =
          parseEnumOptions(rawProp.items.anyOf) ??
          parseEnumOptions(rawProp.items.oneOf) ??
          parseEnumOptions(rawProp.items.enum, rawProp.items.enumNames);
      }
    }

    fields.push(field);
  }

  return { fields, unsupportedRequired };
}

export type ParsedElicitationResult =
  | { ok: true; payload: ElicitationRequestPayload }
  | {
      ok: false;
      reason: "unsafe_url" | "unsupported_mode" | "invalid_schema";
      rawUrl?: string;
      detail?: string;
    };

export function parseAcpElicitationRequest(
  params: acp.CreateElicitationRequest,
  requestId: string,
  sessionId: string,
  toolMeta?: TrackedMcpToolCall
): ParsedElicitationResult {
  const rawToolCallId = "toolCallId" in params ? params.toolCallId : null;
  const toolCallId = typeof rawToolCallId === "string" && rawToolCallId.trim() ? rawToolCallId : null;
  const rawToolLabel =
    toolMeta?.server && toolMeta?.tool
      ? `${toolMeta.server} / ${toolMeta.tool}`
      : toolMeta?.server || toolMeta?.title || null;
  const toolLabel = rawToolLabel ? sanitizeApprovalText(rawToolLabel).trim() || null : null;
  const message =
    sanitizeApprovalText((params.message || "").trim()) || "代理需要你确认或补充信息以继续执行。";

  if (params.mode === "form" && "requestedSchema" in params) {
    const schema = isRecord(params.requestedSchema)
      ? (params.requestedSchema as acp.ElicitationSchema)
      : undefined;
    const { fields, unsupportedRequired } = parseSchemaFields(schema);
    if (unsupportedRequired.length > 0) {
      return {
        ok: false,
        reason: "invalid_schema",
        detail: `Unsupported required elicitation fields: ${unsupportedRequired.join(", ")}`,
      };
    }
    const schemaTitle =
      typeof schema?.title === "string" && schema.title.trim()
        ? sanitizeApprovalText(schema.title.trim())
        : "";
    // Host-authenticated source attribution always takes precedence so untrusted MCP
    // `schema.title` can never spoof a Veloom/system credential dialog or erase provenance.
    const title = toolLabel
      ? schemaTitle
        ? `需要你补充信息（${toolLabel}）：${schemaTitle}`
        : `需要你补充信息：${toolLabel}`
      : schemaTitle
        ? `外部请求补充信息：${schemaTitle}`
        : "需要你补充信息";
    const description =
      typeof schema?.description === "string" && schema.description.trim()
        ? sanitizeApprovalText(schema.description.trim())
        : undefined;
    return {
      ok: true,
      payload: {
        requestId,
        sessionId,
        mode: "form",
        title,
        message,
        description,
        toolCallId,
        ...(toolLabel ? { sourceLabel: toolLabel } : {}),
        fields,
      },
    };
  }

  if (params.mode === "url" && "url" in params && typeof params.url === "string") {
    const rawUrl = params.url.trim();
    const safeNormalizedUrl = validateElicitationUrl(rawUrl);
    if (!safeNormalizedUrl) {
      return { ok: false, reason: "unsafe_url", rawUrl };
    }
    const elicitationId =
      "elicitationId" in params && typeof params.elicitationId === "string"
        ? params.elicitationId
        : undefined;
    return {
      ok: true,
      payload: {
        requestId,
        sessionId,
        mode: "url",
        title: toolLabel ? `外部链接授权：${toolLabel}` : "外部链接授权确认",
        message,
        toolCallId,
        ...(toolLabel ? { sourceLabel: toolLabel } : {}),
        url: safeNormalizedUrl,
        elicitationId,
      },
    };
  }

  return { ok: false, reason: "unsupported_mode" };
}

export function buildAcpElicitationResponse(
  request: ElicitationRequestPayload,
  decision: ElicitationDecisionPayload | null | undefined
): acp.CreateElicitationResponse {
  // Fail-closed: only explicit "accept" produces an accept response.
  if (!decision || decision.action === "cancel") {
    return { action: "cancel" };
  }
  if (decision.action === "decline") {
    return { action: "decline" };
  }
  if (decision.action !== "accept") {
    return { action: "cancel" };
  }
  if (request.mode === "url") {
    return { action: "accept" };
  }

  const rawContent = isRecord(decision.content) ? decision.content : {};
  const sanitized: Record<string, ElicitationContentValue> = Object.create(null);

  for (const field of request.fields ?? []) {
    if (field.name === "__proto__" || field.name === "constructor" || field.name === "prototype") continue;
    const hasProp = Object.hasOwn(rawContent, field.name);
    const value = hasProp ? rawContent[field.name] : undefined;
    if (value === undefined || value === null) continue;

    if (field.type === "string") {
      const str = typeof value === "string" ? value : String(value);
      if (!str && !field.required) continue;
      if (field.options && field.options.length > 0 && !field.options.some((opt) => opt.value === str)) {
        continue;
      }
      if (field.minLength !== undefined && str.length < field.minLength) continue;
      if (field.maxLength !== undefined && str.length > field.maxLength) continue;
      sanitized[field.name] = str;
    } else if (field.type === "number" || field.type === "integer") {
      if (typeof value === "boolean") continue;
      if (typeof value === "string" && value.trim() === "") continue;
      const num = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(num)) continue;
      const normalized = field.type === "integer" ? Math.trunc(num) : num;
      if (field.minimum !== undefined && normalized < field.minimum) continue;
      if (field.maximum !== undefined && normalized > field.maximum) continue;
      sanitized[field.name] = normalized;
    } else if (field.type === "boolean") {
      if (typeof value === "boolean") sanitized[field.name] = value;
    } else if (field.type === "array") {
      let arr = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
      if (field.options && field.options.length > 0) {
        const allowed = new Set(field.options.map((opt) => opt.value));
        arr = arr.filter((item) => allowed.has(item));
      }
      if (arr.length === 0 && !field.required) continue;
      if (field.minItems !== undefined && arr.length < field.minItems) continue;
      if (field.maxItems !== undefined && arr.length > field.maxItems) continue;
      sanitized[field.name] = arr;
    }
  }

  return { action: "accept", content: { ...sanitized } };
}
