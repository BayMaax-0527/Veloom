import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AvailableCommandItem,
  PlanEntryItem,
  ProviderConfigState,
  ProviderId,
  SelectOption,
  ToolCallDiffPreview,
  ToolCallImagePreview,
  ToolCallLocationItem,
  UsageInfo,
} from "../../shared/src/Types.js";

const MAX_INPUT_PREVIEW_CHARS = 700;
const MAX_OUTPUT_PREVIEW_CHARS = 2600;
const MAX_DIFF_TEXT_CHARS = 4000;
export const MAX_TOOL_OUTPUT_IMAGES = 3;
export const MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS = 2_000_000;
const SAFE_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i;
const SAFE_IMAGE_URL_RE = /^(?:https?:\/\/|data:image\/(?:png|jpeg|jpg|webp|gif);base64,)/i;

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）`;
}

function flattenSelectOptions(options: unknown): SelectOption[] {
  if (!Array.isArray(options)) return [];
  const out: SelectOption[] = [];
  for (const item of options) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.options)) {
      out.push(...flattenSelectOptions(rec.options));
    } else if (typeof rec.value === "string") {
      out.push({
        value: rec.value,
        name: typeof rec.name === "string" ? rec.name : rec.value,
        description: typeof rec.description === "string" ? rec.description : undefined,
      });
    }
  }
  return out;
}

export function extractProviderConfigState(
  providerId: ProviderId,
  configOptions?: acp.SessionConfigOption[] | null,
  modesState?: acp.SessionModeState | null,
  previous?: ProviderConfigState | null
): ProviderConfigState {
  const list = Array.isArray(configOptions) ? configOptions : [];
  const modelOpt = list.find((o) => o.type === "select" && (o.category === "model" || o.id === "model"));
  const thoughtOpt = list.find(
    (o) =>
      o.type === "select" &&
      (o.category === "thought_level" || o.id === "thought_level" || o.id === "reasoning_effort")
  );
  const modeOpt = list.find(
    (o) =>
      o.type === "select" &&
      (o.category === "mode" || o.id === "mode" || o.id === "approval_mode" || o.id === "permission_mode")
  );
  let modeConfigId: string | null = null;
  let modeSource: "config_option" | "session_mode" | null = null;
  let currentModeId: string | null = null;
  let modes: SelectOption[] = [];

  if (modeOpt && modeOpt.type === "select") {
    modeConfigId = modeOpt.id;
    modeSource = "config_option";
    currentModeId = modeOpt.currentValue ?? null;
    modes = flattenSelectOptions(modeOpt.options);
  } else if (modesState && Array.isArray(modesState.availableModes) && modesState.availableModes.length > 0) {
    modeConfigId = null;
    modeSource = "session_mode";
    currentModeId = modesState.currentModeId ?? null;
    modes = modesState.availableModes.map((m) => ({
      value: m.id,
      name: m.name || m.id,
      description: typeof m.description === "string" && m.description.trim() ? m.description.trim() : undefined,
    }));
  } else if (previous?.modeSource === "session_mode" && previous.modes && previous.modes.length > 0) {
    modeConfigId = null;
    modeSource = "session_mode";
    currentModeId = previous.currentModeId ?? null;
    modes = previous.modes;
  }

  return {
    providerId,
    modelConfigId: modelOpt?.id ?? null,
    currentModelId: modelOpt && modelOpt.type === "select" ? modelOpt.currentValue : null,
    models: modelOpt && modelOpt.type === "select" ? flattenSelectOptions(modelOpt.options) : [],
    thoughtConfigId: thoughtOpt?.id ?? null,
    currentThoughtLevel: thoughtOpt && thoughtOpt.type === "select" ? thoughtOpt.currentValue : null,
    thoughtLevels: thoughtOpt && thoughtOpt.type === "select" ? flattenSelectOptions(thoughtOpt.options) : [],
    modeConfigId,
    modeSource,
    currentModeId,
    modes,
    commands: previous?.commands,
  };
}

function extractContentBlockText(block?: acp.ContentBlock | null): string {
  if (!block || typeof block !== "object") return "";
  if (block.type === "text") return block.text ?? "";
  if (block.type === "resource_link") {
    return `[资源：${block.name || block.uri}]`;
  }
  if (block.type === "resource") {
    const res = block.resource as { text?: string; uri?: string } | undefined;
    if (typeof res?.text === "string" && res.text.trim()) return res.text;
    return `[嵌入资源：${res?.uri ?? "resource"}]`;
  }
  if (block.type === "image") return "[图片]";
  if (block.type === "audio") return "[音频]";
  return "";
}

function extractLocations(locations?: acp.ToolCallLocation[] | null): ToolCallLocationItem[] | undefined {
  if (!Array.isArray(locations) || locations.length === 0) return undefined;
  const result: ToolCallLocationItem[] = [];
  for (const loc of locations) {
    if (loc && typeof loc.path === "string" && loc.path.trim()) {
      result.push({ path: loc.path, line: loc.line ?? null });
    }
  }
  return result.length > 0 ? result : undefined;
}

function formatCompactUnknown(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? truncate(trimmed, maxChars) : undefined;
  }
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (!serialized || serialized === "{}" || serialized === "[]") return undefined;
    return truncate(serialized, maxChars);
  } catch {
    return truncate(String(value), maxChars);
  }
}

function extractSafeToolImage(
  block: { type?: unknown; data?: unknown; uri?: unknown; url?: unknown; mimeType?: unknown; alt?: unknown } | null | undefined,
  images: ToolCallImagePreview[],
  textParts: string[]
): boolean {
  if (!block || typeof block !== "object" || block.type !== "image") return false;
  const rawMime = typeof block.mimeType === "string" && SAFE_IMAGE_MIME_RE.test(block.mimeType.trim())
    ? block.mimeType.trim().toLowerCase()
    : "image/png";
  const rawData = typeof block.data === "string" ? block.data.trim() : "";
  const rawUrl = typeof block.uri === "string"
    ? block.uri.trim()
    : typeof block.url === "string"
      ? block.url.trim()
      : "";
  const safeUrl = rawUrl && SAFE_IMAGE_URL_RE.test(rawUrl) ? rawUrl : "";

  if (!rawData && !safeUrl) {
    textParts.push("[图片]");
    return true;
  }
  if (images.length >= MAX_TOOL_OUTPUT_IMAGES) {
    textParts.push("[图片（已超过预览上限）]");
    return true;
  }
  if (rawData && rawData.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS) {
    textParts.push("[图片（体积过大，已省略预览）]");
    return true;
  }
  if (!rawData && safeUrl.startsWith("data:") && safeUrl.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS + 64) {
    textParts.push("[图片（体积过大，已省略预览）]");
    return true;
  }
  images.push({
    mimeType: rawMime,
    ...(rawData ? { dataBase64: rawData } : {}),
    ...(!rawData && safeUrl ? { url: safeUrl } : {}),
    alt: typeof block.alt === "string" && block.alt.trim() ? block.alt.trim() : "工具输出图片",
  });
  return true;
}

function extractMcpRawOutputContent(
  rawOutput: unknown,
  textParts: string[],
  images: ToolCallImagePreview[]
): boolean {
  if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) return false;
  const rec = rawOutput as Record<string, unknown>;
  const resultObj = rec.result && typeof rec.result === "object" && !Array.isArray(rec.result)
    ? (rec.result as Record<string, unknown>)
    : null;
  const mcpBlocks = Array.isArray(resultObj?.content)
    ? resultObj.content
    : Array.isArray(rec.content)
      ? rec.content
      : null;
  if (!mcpBlocks) return false;

  let handled = false;
  for (const entry of mcpBlocks) {
    if (!entry || typeof entry !== "object") continue;
    const block = entry as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      handled = true;
      if (block.text.trim()) textParts.push(block.text.trim());
    } else if (block.type === "image") {
      handled = true;
      extractSafeToolImage(block, images, textParts);
    } else if (block.type === "resource" && block.resource && typeof block.resource === "object") {
      const res = block.resource as { text?: unknown; uri?: unknown };
      handled = true;
      if (typeof res.text === "string" && res.text.trim()) textParts.push(res.text.trim());
      else if (typeof res.uri === "string" && res.uri.trim()) textParts.push(`[嵌入资源：${res.uri}]`);
    }
  }
  if (rec.error !== undefined && rec.error !== null) {
    const errText = formatCompactUnknown(rec.error, 600);
    if (errText) {
      handled = true;
      textParts.push(`错误：${errText}`);
    }
  }
  return handled;
}

export function extractToolOutputs(
  content?: acp.ToolCallContent[] | null,
  rawOutput?: unknown
): { outputPreview?: string; diffs?: ToolCallDiffPreview[]; images?: ToolCallImagePreview[] } {
  const textParts: string[] = [];
  const diffs: ToolCallDiffPreview[] = [];
  const images: ToolCallImagePreview[] = [];

  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "content") {
        const inner = item.content as { type?: unknown; data?: unknown; uri?: unknown; mimeType?: unknown } | undefined;
        if (inner && inner.type === "image") {
          extractSafeToolImage(inner, images, textParts);
        } else {
          const text = extractContentBlockText(item.content);
          if (text.trim()) textParts.push(text.trim());
        }
      } else if (item.type === "diff") {
        diffs.push({
          path: item.path,
          oldText: item.oldText != null ? truncate(item.oldText, MAX_DIFF_TEXT_CHARS) : null,
          newText: truncate(item.newText ?? "", MAX_DIFF_TEXT_CHARS),
        });
      } else if (item.type === "terminal") {
        textParts.push(`[终端输出 #${item.terminalId}]`);
      }
    }
  }

  const parsedMcpRaw = textParts.length === 0 && images.length === 0
    ? extractMcpRawOutputContent(rawOutput, textParts, images)
    : false;

  let outputPreview: string | undefined;
  if (textParts.length > 0) {
    outputPreview = truncate(textParts.join("\n\n"), MAX_OUTPUT_PREVIEW_CHARS);
  } else if (!parsedMcpRaw) {
    outputPreview = formatCompactUnknown(rawOutput, MAX_OUTPUT_PREVIEW_CHARS);
  }

  return {
    outputPreview,
    diffs: diffs.length > 0 ? diffs : undefined,
    images: images.length > 0 ? images : undefined,
  };
}

function normalizePlanEntries(entries?: acp.PlanEntry[] | null): PlanEntryItem[] {
  if (!Array.isArray(entries)) return [];
  return entries.map((e) => ({
    content: e.content,
    status: e.status === "completed" || e.status === "in_progress" ? e.status : "pending",
    priority: e.priority,
  }));
}

export type NormalizedAcpEvent =
  | { type: "text_delta"; sessionId: string; text: string }
  | { type: "thought_delta"; sessionId: string; text: string }
  | { type: "image_block"; sessionId: string; mimeType: string; dataBase64?: string; url?: string; alt?: string }
  | {
      type: "tool_call";
      sessionId: string;
      toolCallId: string;
      title: string;
      name?: string;
      kind: string;
      status: string;
      locations?: ToolCallLocationItem[];
      inputPreview?: string;
      outputPreview?: string;
      diffs?: ToolCallDiffPreview[];
      images?: ToolCallImagePreview[];
    }
  | {
      type: "tool_call_update";
      sessionId: string;
      toolCallId: string;
      title?: string;
      name?: string;
      kind?: string;
      status?: string;
      locations?: ToolCallLocationItem[];
      inputPreview?: string;
      outputPreview?: string;
      diffs?: ToolCallDiffPreview[];
      images?: ToolCallImagePreview[];
    }
  | {
      type: "plan_update";
      sessionId: string;
      planId: string;
      format: "items" | "markdown";
      entries?: PlanEntryItem[];
      markdown?: string;
      path?: string | null;
    }
  | { type: "plan_removed"; sessionId: string; planId: string }
  | { type: "config_option_update"; sessionId: string; configOptions: acp.SessionConfigOption[] }
  | { type: "current_mode_update"; sessionId: string; currentModeId: string }
  | { type: "available_commands_update"; sessionId: string; commands: AvailableCommandItem[] }
  | { type: "session_info_update"; sessionId: string; title?: string | null; updatedAt?: string | null }
  | { type: "usage_update"; sessionId: string; usage: UsageInfo }
  | { type: "notice"; sessionId: string; severity: string; title: string; description?: string }
  | {
      type: "compaction_update";
      sessionId: string;
      compactionId: string;
      status: string;
      summary?: string;
      summaryDelta?: string;
      error?: string;
    }
  | { type: "permission_request"; sessionId: string; params: acp.RequestPermissionRequest }
  | { type: "other"; sessionId: string; kind: string; raw: unknown };

export interface AcpGatewayOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  onEvent?: (event: NormalizedAcpEvent, raw?: acp.SessionNotification) => void;
  onPermission?: (params: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;
  onElicitation?: (params: acp.CreateElicitationRequest) => Promise<acp.CreateElicitationResponse>;
  onElicitationComplete?: (params: acp.CompleteElicitationNotification) => void;
  onStderr?: (chunk: string) => void;
}

export function buildAcpClientCapabilities(supportsElicitation: boolean): acp.ClientCapabilities {
  return {
    plan: {},
    session: { notices: {}, compaction: {} },
    ...(supportsElicitation ? { elicitation: { form: {}, url: {} } } : {}),
  };
}

function normalizeUpdate(params: acp.SessionNotification): NormalizedAcpEvent {
  const update = params?.update;
  const sessionId = params?.sessionId ?? "";
  if (!update || typeof update !== "object") {
    return { type: "other", sessionId, kind: "unknown", raw: params };
  }

  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const block = update.content as { type?: string; data?: string; mimeType?: string; uri?: string } | undefined;
      if (block && block.type === "image" && (block.data || block.uri)) {
        return {
          type: "image_block",
          sessionId,
          mimeType: block.mimeType || "image/png",
          dataBase64: typeof block.data === "string" ? block.data : undefined,
          url: typeof block.uri === "string" ? block.uri : undefined,
          alt: "AI 返回图片",
        };
      }
      return {
        type: "text_delta",
        sessionId,
        text: extractContentBlockText(update.content),
      };
    }

    case "agent_thought_chunk":
      return {
        type: "thought_delta",
        sessionId,
        text: extractContentBlockText(update.content),
      };

    case "tool_call": {
      const { outputPreview, diffs, images } = extractToolOutputs(update.content, update.rawOutput);
      return {
        type: "tool_call",
        sessionId,
        toolCallId: update.toolCallId,
        title: update.title || update.name || "执行工具",
        name: update.name ?? undefined,
        kind: update.kind ?? "other",
        status: update.status ?? "in_progress",
        locations: extractLocations(update.locations),
        inputPreview: formatCompactUnknown(update.rawInput, MAX_INPUT_PREVIEW_CHARS),
        outputPreview,
        diffs,
        images,
      };
    }

    case "tool_call_update": {
      const { outputPreview, diffs, images } = extractToolOutputs(update.content, update.rawOutput);
      return {
        type: "tool_call_update",
        sessionId,
        toolCallId: update.toolCallId,
        title: update.title ?? undefined,
        name: update.name ?? undefined,
        kind: update.kind ?? undefined,
        status: update.status ?? undefined,
        locations: extractLocations(update.locations),
        inputPreview: formatCompactUnknown(update.rawInput, MAX_INPUT_PREVIEW_CHARS),
        outputPreview,
        diffs,
        images,
      };
    }

    case "plan":
      return {
        type: "plan_update",
        sessionId,
        planId: "default",
        format: "items",
        entries: normalizePlanEntries(update.entries),
      };

    case "plan_update":
      if (update.plan.type === "items") {
        return {
          type: "plan_update",
          sessionId,
          planId: update.plan.planId,
          format: "items",
          entries: normalizePlanEntries(update.plan.entries),
        };
      }
      return {
        type: "plan_update",
        sessionId,
        planId: update.plan.planId,
        format: "markdown",
        markdown: update.plan.content,
        path: update.plan.path ?? null,
      };

    case "plan_removed":
      return {
        type: "plan_removed",
        sessionId,
        planId: update.planId,
      };

    case "config_option_update":
      return {
        type: "config_option_update",
        sessionId,
        configOptions: update.configOptions ?? [],
      };

    case "current_mode_update":
      return {
        type: "current_mode_update",
        sessionId,
        currentModeId: update.currentModeId,
      };

    case "available_commands_update":
      return {
        type: "available_commands_update",
        sessionId,
        commands: (update.availableCommands ?? []).map((cmd) => ({
          name: cmd.name,
          description: cmd.description ?? "",
          hint: cmd.input?.hint,
        })),
      };

    case "session_info_update":
      return {
        type: "session_info_update",
        sessionId,
        title: update.title,
        updatedAt: update.updatedAt,
      };

    case "usage_update":
      return {
        type: "usage_update",
        sessionId,
        usage: {
          used: update.used,
          size: update.size,
          cost: update.cost ? { amount: update.cost.amount, currency: update.cost.currency } : null,
        },
      };

    case "notice":
      return {
        type: "notice",
        sessionId,
        severity: update.severity,
        title: update.title,
        description: update.description ?? undefined,
      };

    case "compaction_update": {
      const summary = Array.isArray(update.summary)
        ? update.summary.map((b) => extractContentBlockText(b)).filter(Boolean).join("\n")
        : undefined;
      return {
        type: "compaction_update",
        sessionId,
        compactionId: update.compactionId,
        status: update.status,
        summary,
        error: update.error ?? undefined,
      };
    }

    case "compaction_summary_chunk":
      return {
        type: "compaction_update",
        sessionId,
        compactionId: update.compactionId,
        status: "in_progress",
        summaryDelta: extractContentBlockText(update.content),
      };

    default:
      return {
        type: "other",
        sessionId,
        kind: update.sessionUpdate,
        raw: update,
      };
  }
}

export class AcpGatewaySession {
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd: string;
  private readonly env: Record<string, string | undefined>;
  private readonly onEvent: (event: NormalizedAcpEvent, raw?: acp.SessionNotification) => void;
  private readonly onPermission?: (params: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;
  private readonly onElicitation?: (params: acp.CreateElicitationRequest) => Promise<acp.CreateElicitationResponse>;
  private readonly onElicitationComplete?: (params: acp.CompleteElicitationNotification) => void;
  private readonly onStderr: (chunk: string) => void;

  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: acp.ClientConnection | null = null;
  private lifecycle: AbortController | null = null;
  public initializeResult: acp.InitializeResponse | null = null;
  public sessionId: string | null = null;

  constructor(options: AcpGatewayOptions) {
    this.command = options.command;
    this.args = options.args ?? [];
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env ?? {};
    this.onEvent = options.onEvent ?? (() => {});
    this.onPermission = options.onPermission;
    this.onElicitation = options.onElicitation;
    this.onElicitationComplete = options.onElicitationComplete;
    this.onStderr = options.onStderr ?? (() => {});
  }

  get isConnected(): boolean {
    return Boolean(this.connection && this.child && !this.lifecycle?.signal.aborted);
  }

  async connect(): Promise<acp.InitializeResponse> {
    if (this.child) throw new Error("ACP connection already started");
    const lifecycle = new AbortController();
    this.lifecycle = lifecycle;
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(this.env)) {
      if (v === undefined) delete childEnv[k];
      else childEnv[k] = v;
    }
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.on("error", (error) => lifecycle.abort(error));
    // Use "close" rather than "exit" so stdout finishes draining final JSON-RPC responses before aborting
    child.once("close", (code, signal) => lifecycle.abort(new Error(`ACP process exited (${signal ?? code})`)));
    child.stdin.on("error", (error) => lifecycle.abort(error));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.onStderr(chunk));

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    );

    const app = acp
      .client({ name: "veloom" })
      .onNotification(acp.methods.client.session.update, (context) => {
        this.onEvent(normalizeUpdate(context.params), context.params);
      })
      .onRequest(acp.methods.client.session.requestPermission, async (context) => {
        const params = context.params;
        this.onEvent({
          type: "permission_request",
          sessionId: params.sessionId,
          params,
        });
        if (this.onPermission) {
          return await this.onPermission(params);
        }
        return { outcome: { outcome: "cancelled" } };
      })
      .onRequest(acp.methods.client.elicitation.create, async (context) => {
        if (this.onElicitation) {
          return await this.onElicitation(context.params);
        }
        return { action: "cancel" };
      })
      .onNotification(acp.methods.client.elicitation.complete, (context) => {
        this.onElicitationComplete?.(context.params);
      });

    this.connection = app.connect(stream);
    try {
      this.initializeResult = await this.waitForRequest(this.connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "veloom", version: "0.1.0" },
        clientCapabilities: buildAcpClientCapabilities(Boolean(this.onElicitation)),
      }), "ACP initialize", 15_000);
      return this.initializeResult;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async waitForRequest<T>(request: Promise<T>, label: string, timeoutMs?: number): Promise<T> {
    const signal = this.lifecycle?.signal;
    let onAbort: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal?.reason ?? new Error("ACP connection closed"));
      if (!signal || signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs) timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    });
    try {
      return await Promise.race([interrupted, request]);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    }
  }

  getInitializeResult(): acp.InitializeResponse | null {
    return this.initializeResult;
  }

  async authenticate(methodId: string, timeoutMs = 120_000): Promise<acp.AuthenticateResponse> {
    if (!this.connection) throw new Error("ACP connection not started");
    return await this.waitForRequest(
      this.connection.agent.request(acp.methods.agent.authenticate, { methodId }),
      "ACP authenticate",
      timeoutMs
    );
  }

  async createSession(
    params: {
      cwd?: string;
      mcpServers?: acp.McpServer[];
      additionalDirectories?: string[];
      timeoutMs?: number;
    } = {}
  ): Promise<acp.NewSessionResponse> {
    if (!this.connection) throw new Error("ACP connection not started");
    const req: acp.NewSessionRequest = {
      cwd: params.cwd ?? this.cwd,
      mcpServers: params.mcpServers ?? [],
    };
    if (params.additionalDirectories?.length) {
      req.additionalDirectories = params.additionalDirectories;
    }
    const result = await this.waitForRequest(
      this.connection.agent.request(acp.methods.agent.session.new, req),
      "ACP session creation",
      params.timeoutMs ?? 45_000
    );
    this.sessionId = result.sessionId;
    return result;
  }

  async setConfigOption(configId: string, value: string): Promise<acp.SetSessionConfigOptionResponse> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not created");
    }
    return await this.waitForRequest(this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: this.sessionId,
      configId,
      value,
    }), "ACP session configuration", 10_000);
  }

  async setMode(modeId: string): Promise<acp.SetSessionModeResponse> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not created");
    }
    return await this.waitForRequest(
      this.connection.agent.request(acp.methods.agent.session.setMode, {
        sessionId: this.sessionId,
        modeId,
      }),
      "ACP session mode",
      10_000
    );
  }

  async applySessionPreferences(
    prefs: { providerId: ProviderId; modelId?: string | null; thoughtLevel?: string | null; modeId?: string | null },
    options: acp.NewSessionResponse["configOptions"],
    modes?: acp.NewSessionResponse["modes"]
  ): Promise<ProviderConfigState> {
    let config = extractProviderConfigState(prefs.providerId, options, modes);
    if (prefs.modelId && config.modelConfigId && prefs.modelId !== config.currentModelId) {
      const updated = await this.setConfigOption(config.modelConfigId, prefs.modelId);
      config = extractProviderConfigState(prefs.providerId, updated.configOptions, undefined, config);
    }
    if (prefs.thoughtLevel && config.thoughtConfigId && prefs.thoughtLevel !== config.currentThoughtLevel) {
      const updated = await this.setConfigOption(config.thoughtConfigId, prefs.thoughtLevel);
      config = extractProviderConfigState(prefs.providerId, updated.configOptions, undefined, config);
    }
    if (prefs.modeId && prefs.modeId !== config.currentModeId) {
      if (config.modeSource === "config_option" && config.modeConfigId) {
        const updated = await this.setConfigOption(config.modeConfigId, prefs.modeId);
        config = extractProviderConfigState(prefs.providerId, updated.configOptions, undefined, config);
      } else if (config.modeSource === "session_mode") {
        await this.setMode(prefs.modeId);
        config = { ...config, currentModeId: prefs.modeId };
      }
    }
    return config;
  }

  async prompt(content: string | acp.ContentBlock[], turnSignal?: AbortSignal): Promise<acp.PromptResponse> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not created");
    }
    if (turnSignal?.aborted) {
      throw turnSignal.reason instanceof Error ? turnSignal.reason : new Error("已手动停止生成");
    }
    const blocks: acp.ContentBlock[] =
      typeof content === "string" ? [{ type: "text", text: content }] : content;
    const req = this.waitForRequest(
      this.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: this.sessionId,
        prompt: blocks,
      }),
      "ACP prompt"
    );
    if (!turnSignal) return await req;
    let onAbort: (() => void) | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => {
        void this.cancel().catch(() => {});
        graceTimer = setTimeout(() => {
          reject(turnSignal.reason instanceof Error ? turnSignal.reason : new Error("已手动停止生成"));
        }, 2500);
        graceTimer.unref?.();
      };
      if (turnSignal.aborted) onAbort();
      else turnSignal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([req, cancelled]);
    } finally {
      if (onAbort) turnSignal.removeEventListener("abort", onAbort);
      if (graceTimer) clearTimeout(graceTimer);
    }
  }

  async cancel(): Promise<void> {
    if (!this.connection || !this.sessionId) return;
    await this.connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId: this.sessionId,
    });
  }

  async close(): Promise<void> {
    this.lifecycle?.abort(new Error("ACP connection closed"));
    this.lifecycle = null;
    this.sessionId = null;
    this.initializeResult = null;
    try {
      this.connection?.close();
    } catch {
      // ignore teardown errors
    }
    this.connection = null;
    const child = this.child;
    this.child = null;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        // ignore destroyed/locked stdin; still proceed to terminate child process
      }
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
