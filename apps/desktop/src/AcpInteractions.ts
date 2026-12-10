import type * as acp from "@agentclientprotocol/sdk";
import { isSafeExternalAuthUrl } from "../../../packages/acp-gateway/src/Index.js";
import type {
  ElicitationContentValue,
  ElicitationDecisionPayload,
  ElicitationEnumOption,
  ElicitationFieldSpec,
  ElicitationRequestPayload,
  PermissionPolicy,
} from "../../../packages/shared/src/Types.js";
import { evaluateShellCommandPolicy } from "./SecurityRules.js";

const MAX_TRACKED_MCP_CALLS = 500;
const MAX_ARGS_PREVIEW_CHARS = 520;

export interface TrackedMcpToolCall {
  toolCallId: string;
  server?: string;
  tool?: string;
  title?: string;
  argumentsPreview?: string;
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

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function formatArgsPreview(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? truncateText(trimmed, MAX_ARGS_PREVIEW_CHARS) : undefined;
  }
  try {
    const serialized = JSON.stringify(raw, null, 2);
    if (!serialized || serialized === "{}" || serialized === "[]") return undefined;
    return truncateText(serialized, MAX_ARGS_PREVIEW_CHARS);
  } catch {
    return truncateText(String(raw), MAX_ARGS_PREVIEW_CHARS);
  }
}

function extractMcpIdentity(
  rawInput: unknown,
  title?: string | null
): { server?: string; tool?: string; description?: string; argumentsPreview?: string } {
  let server: string | undefined;
  let tool: string | undefined;
  let description: string | undefined;
  let argumentsPreview: string | undefined;

  if (isRecord(rawInput)) {
    if (typeof rawInput.server === "string" && rawInput.server.trim()) server = rawInput.server.trim();
    else if (typeof rawInput.serverName === "string" && rawInput.serverName.trim()) server = rawInput.serverName.trim();

    if (typeof rawInput.tool === "string" && rawInput.tool.trim()) tool = rawInput.tool.trim();
    else if (typeof rawInput.toolName === "string" && rawInput.toolName.trim()) tool = rawInput.toolName.trim();

    if (typeof rawInput.description === "string" && rawInput.description.trim()) {
      description = truncateText(rawInput.description.trim(), MAX_ARGS_PREVIEW_CHARS);
    }
    if ("arguments" in rawInput && rawInput.arguments !== undefined) {
      argumentsPreview = formatArgsPreview(rawInput.arguments);
    }
  }

  if ((!server || !tool) && typeof title === "string") {
    const match = /^mcp\.([^.\s]+)\.(.+)$/.exec(title.trim());
    if (match) {
      if (!server) server = match[1];
      if (!tool) tool = match[2];
    }
  }

  return { server, tool, description, argumentsPreview };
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

  function observe(notification: acp.SessionNotification): void {
    const update = notification?.update;
    if (!update || typeof update !== "object") return;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (!id) return;

    const existing = calls.get(id);
    const metaMcp = isRecord(update._meta) && update._meta.is_mcp_tool_call === true;
    const parsed = extractMcpIdentity(update.rawInput, update.title ?? existing?.title);
    const looksLikeMcp = metaMcp || Boolean(existing) || Boolean(parsed.server && parsed.tool);
    if (!looksLikeMcp) return;

    remember({
      toolCallId: id,
      server: parsed.server ?? existing?.server,
      tool: parsed.tool ?? existing?.tool,
      title: (typeof update.title === "string" && update.title.trim()) ? update.title.trim() : existing?.title,
      argumentsPreview: parsed.argumentsPreview ?? existing?.argumentsPreview,
    });
  }

  function getToolMeta(toolCallId?: string | null): TrackedMcpToolCall | undefined {
    if (!toolCallId) return undefined;
    return calls.get(toolCallId);
  }

  function resolveMcpApproval(params: acp.RequestPermissionRequest): ResolvedMcpApproval | null {
    const marked = isRecord(params._meta) && params._meta.is_mcp_tool_approval === true;
    const call = params.toolCall;
    const tracked = call?.toolCallId ? calls.get(call.toolCallId) : undefined;
    if (!marked && !tracked) return null;

    const inline = extractMcpIdentity(call?.rawInput, call?.title);
    const server = tracked?.server ?? inline.server;
    const tool = tracked?.tool ?? inline.tool;
    const argsPreview = tracked?.argumentsPreview ?? inline.argumentsPreview;
    const correlated = Boolean(server && tool);

    const readableHint = (call?.content ?? [])
      .map((item) => (item?.type === "content" && item.content?.type === "text" ? item.content.text.trim() : ""))
      .filter(Boolean)
      .join("\n");

    let title: string;
    if (tool?.includes("veloom_get_canvas_selection")) {
      title = "读取当前工作台选区";
    } else if (tool?.includes("veloom_propose_mindmap_edit")) {
      title = "提交思维导图修订建议";
    } else if (tool?.includes("veloom_propose_edit")) {
      title = "提交修订草稿";
    } else if (server && tool) {
      title = `MCP 工具：${server} / ${tool}`;
    } else if (server) {
      title = `MCP 确认：${server}`;
    } else {
      title = call?.title?.trim() || "MCP 工具调用确认";
    }

    const summaryParts: string[] = [];
    if (inline.description) {
      summaryParts.push(inline.description);
    } else if (readableHint) {
      summaryParts.push(truncateText(readableHint, MAX_ARGS_PREVIEW_CHARS));
    } else if (server && tool) {
      summaryParts.push(`AI 请求调用外部 MCP 工具「${server} / ${tool}」，请确认是否允许。`);
    } else if (server) {
      summaryParts.push(`MCP 服务「${server}」请求执行操作，请确认是否允许。`);
    } else {
      summaryParts.push("AI 请求调用外部 MCP 工具，请确认是否允许。");
    }
    if (argsPreview) {
      summaryParts.push(`参数：${argsPreview}`);
    }

    return {
      isMcp: true,
      correlated,
      server,
      tool,
      title,
      summary: summaryParts.join("\n"),
      permKey: correlated ? JSON.stringify(["acp_mcp", server, tool]) : null,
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
  const title = tc?.title || tc?.kind || "执行操作";
  const kind = tc?.kind || "other";
  if (title.includes("veloom_get_canvas_selection")) {
    return { title: "读取当前工作台选区", kind, summary: "允许 AI 读取你在 Veloom 中打开的文件与选中段落。" };
  }
  if (title.includes("veloom_propose_mindmap_edit")) {
    return {
      title: "提交思维导图修订建议",
      kind,
      summary: "允许 AI 向当前思维导图提交结构化修订草稿（需你在画布中勾选确认才会写入）。",
    };
  }
  if (title.includes("veloom_propose_edit")) {
    return { title: "提交修订草稿", kind, summary: "允许 AI 向 Veloom 提交待审修订草稿（不会直接覆盖原文件）。" };
  }
  if (kind === "edit" || kind === "delete" || kind === "move") {
    return { title, kind, summary: "AI 请求修改、移动或删除本地文件，请确认是否放行。" };
  }
  if (kind === "execute") {
    return { title, kind, summary: "AI 请求在项目目录内执行命令或工具，请确认是否放行。" };
  }
  return { title, kind, summary: `AI 请求执行「${title}」，请确认是否允许。` };
}

export function getNativePermissionKey(params: acp.RequestPermissionRequest): string {
  const kind = params.toolCall?.kind || "other";
  const title = (params.toolCall?.title || "").trim();
  return JSON.stringify([kind, title, params.toolCall.locations ?? [], params.toolCall.rawInput ?? null]);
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
  const { params, policy, mcpApproval, approvedPermissionKeys, scoped, hasProtectedFile, allowOpt } = input;

  if (mcpApproval) {
    // External MCP approvals must never be evaluated as shell commands (Codex correlated MCP approvals
    // omit toolCall.title/rawInput and would otherwise hit empty-shell deny).
    const allowRemember = mcpApproval.permKey !== null && policy.requireConfirmForExternalWrites === false;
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
      summary: mcpApproval.summary,
      permKey: mcpApproval.permKey,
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
    const rawInput = params.toolCall.rawInput as { command?: string; cmd?: string } | undefined;
    const cmdText = String(rawInput?.command ?? rawInput?.cmd ?? params.toolCall.title ?? "").trim();
    const verdict = evaluateShellCommandPolicy(cmdText, policy);
    if (verdict.decision === "deny") {
      return { decision: "deny" };
    }
    if (allowOpt && verdict.decision === "allow") {
      return { decision: "allow", optionId: allowOpt.optionId };
    }
  }
  if (allowOpt && policy.rememberSessionApprovals && approvedPermissionKeys.has(permKey)) {
    return { decision: "allow", optionId: allowOpt.optionId };
  }

  const summary = summarizeNativePermission(params);
  return {
    decision: "ask",
    title: summary.title,
    kind: summary.kind,
    summary: summary.summary,
    permKey,
    allowRemember: true,
  };
}

function parseEnumOptions(raw: unknown): ElicitationEnumOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ElicitationEnumOption[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      out.push({ value: item, label: item });
    } else if (isRecord(item) && typeof item.const === "string") {
      out.push({
        value: item.const,
        label: typeof item.title === "string" && item.title.trim() ? item.title.trim() : item.const,
        description: typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined,
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseSchemaFields(schema: acp.ElicitationSchema | undefined): ElicitationFieldSpec[] {
  const props = schema?.properties;
  if (!isRecord(props)) return [];
  const requiredSet = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const fields: ElicitationFieldSpec[] = [];

  for (const [name, rawProp] of Object.entries(props)) {
    if (!isRecord(rawProp) || typeof rawProp.type !== "string") continue;
    const type = rawProp.type;
    if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean" && type !== "array") {
      continue;
    }
    const title = typeof rawProp.title === "string" && rawProp.title.trim() ? rawProp.title.trim() : name;
    const description =
      typeof rawProp.description === "string" && rawProp.description.trim() ? rawProp.description.trim() : undefined;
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
      if (typeof rawProp.minLength === "number" && Number.isFinite(rawProp.minLength)) field.minLength = rawProp.minLength;
      if (typeof rawProp.maxLength === "number" && Number.isFinite(rawProp.maxLength)) field.maxLength = rawProp.maxLength;
      if (typeof rawProp.pattern === "string" && rawProp.pattern) field.pattern = rawProp.pattern;
      field.options = parseEnumOptions(rawProp.oneOf) ?? parseEnumOptions(rawProp.enum);
    } else if (type === "number" || type === "integer") {
      if (typeof rawProp.default === "number" && Number.isFinite(rawProp.default)) field.defaultValue = rawProp.default;
      if (typeof rawProp.minimum === "number" && Number.isFinite(rawProp.minimum)) field.minimum = rawProp.minimum;
      if (typeof rawProp.maximum === "number" && Number.isFinite(rawProp.maximum)) field.maximum = rawProp.maximum;
    } else if (type === "boolean") {
      if (typeof rawProp.default === "boolean") field.defaultValue = rawProp.default;
    } else if (type === "array") {
      if (Array.isArray(rawProp.default)) {
        field.defaultValue = rawProp.default.filter((v): v is string => typeof v === "string");
      }
      if (typeof rawProp.minItems === "number" && Number.isFinite(rawProp.minItems)) field.minItems = rawProp.minItems;
      if (typeof rawProp.maxItems === "number" && Number.isFinite(rawProp.maxItems)) field.maxItems = rawProp.maxItems;
      if (isRecord(rawProp.items)) {
        field.options = parseEnumOptions(rawProp.items.anyOf) ?? parseEnumOptions(rawProp.items.enum);
      }
    }

    fields.push(field);
  }

  return fields;
}

export type ParsedElicitationResult =
  | { ok: true; payload: ElicitationRequestPayload }
  | { ok: false; reason: "unsafe_url" | "unsupported_mode"; rawUrl?: string };

export function parseAcpElicitationRequest(
  params: acp.CreateElicitationRequest,
  requestId: string,
  sessionId: string,
  toolMeta?: TrackedMcpToolCall
): ParsedElicitationResult {
  const rawToolCallId = "toolCallId" in params ? params.toolCallId : null;
  const toolCallId = typeof rawToolCallId === "string" && rawToolCallId.trim() ? rawToolCallId : null;
  const toolLabel = toolMeta?.server && toolMeta?.tool
    ? `${toolMeta.server} / ${toolMeta.tool}`
    : toolMeta?.server || toolMeta?.title || null;
  const message = (params.message || "").trim() || "代理需要你确认或补充信息以继续执行。";

  if (params.mode === "form" && "requestedSchema" in params) {
    const schema = isRecord(params.requestedSchema) ? (params.requestedSchema as acp.ElicitationSchema) : undefined;
    const fields = parseSchemaFields(schema);
    const title =
      (typeof schema?.title === "string" && schema.title.trim()) ||
      (toolLabel ? `需要你补充信息：${toolLabel}` : "需要你补充信息");
    const description =
      typeof schema?.description === "string" && schema.description.trim() ? schema.description.trim() : undefined;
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
        fields,
      },
    };
  }

  if (params.mode === "url" && "url" in params && typeof params.url === "string") {
    const rawUrl = params.url.trim();
    if (!isSafeExternalAuthUrl(rawUrl)) {
      return { ok: false, reason: "unsafe_url", rawUrl };
    }
    const elicitationId = "elicitationId" in params && typeof params.elicitationId === "string" ? params.elicitationId : undefined;
    return {
      ok: true,
      payload: {
        requestId,
        sessionId,
        mode: "url",
        title: toolLabel ? `外部链接授权：${toolLabel}` : "外部链接授权确认",
        message,
        toolCallId,
        url: rawUrl,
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
  if (!decision || decision.action === "cancel") {
    return { action: "cancel" };
  }
  if (decision.action === "decline") {
    return { action: "decline" };
  }
  if (request.mode === "url") {
    return { action: "accept" };
  }

  const rawContent = isRecord(decision.content) ? decision.content : {};
  const sanitized: Record<string, ElicitationContentValue> = {};
  for (const field of request.fields ?? []) {
    const value = rawContent[field.name];
    if (value === undefined || value === null) continue;
    if (field.type === "string") {
      const str = typeof value === "string" ? value : String(value);
      if (!str && !field.required) continue;
      sanitized[field.name] = str;
    } else if (field.type === "number" || field.type === "integer") {
      const num = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(num)) continue;
      sanitized[field.name] = field.type === "integer" ? Math.trunc(num) : num;
    } else if (field.type === "boolean") {
      if (typeof value === "boolean") sanitized[field.name] = value;
    } else if (field.type === "array") {
      const arr = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
      if (arr.length === 0 && !field.required) continue;
      sanitized[field.name] = arr;
    }
  }

  return { action: "accept", content: sanitized };
}
