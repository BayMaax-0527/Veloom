import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { realpathSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import {
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { mergeProcessEnv, resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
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

import {
  MAX_INPUT_PREVIEW_CHARS,
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS,
  extractContentBlockText,
  extractLocations,
  extractSafeToolImage,
  extractToolOutputs,
  formatCompactUnknown,
} from "./ClientOutputs.js";

export { MAX_TOOL_OUTPUT_IMAGES, MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS, extractToolOutputs };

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
      description:
        typeof m.description === "string" && m.description.trim() ? m.description.trim() : undefined,
    }));
  } else if (previous?.modeSource === "session_mode" && previous.modes && previous.modes.length > 0) {
    modeConfigId = null;
    modeSource = "session_mode";
    currentModeId = previous.currentModeId ?? null;
    modes = previous.modes;
  }

  const allowedModels =
    modelOpt && modelOpt.type === "select"
      ? flattenSelectOptions(modelOpt.options).filter((opt) => !isBlockedModelId(opt.value))
      : [];
  const rawCurrentModelId = modelOpt && modelOpt.type === "select" ? modelOpt.currentValue : null;
  const currentModelId = rawCurrentModelId && !isBlockedModelId(rawCurrentModelId) ? rawCurrentModelId : null;

  return {
    providerId,
    modelConfigId: modelOpt?.id ?? null,
    currentModelId,
    models: allowedModels,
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
  | {
      type: "image_block";
      sessionId: string;
      mimeType: string;
      dataBase64?: string;
      url?: string;
      localPath?: string;
      relativePath?: string;
      byteSize?: number;
      storageScope?: "cli_temp" | "project";
      alt?: string;
    }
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
  onPermission?: (
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal
  ) => Promise<acp.RequestPermissionResponse>;
  onElicitation?: (
    params: acp.CreateElicitationRequest,
    signal?: AbortSignal
  ) => Promise<acp.CreateElicitationResponse>;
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
      const block = update.content as
        | { type?: string; data?: string; mimeType?: string; uri?: string; url?: string; alt?: string }
        | undefined;
      if (block && block.type === "image") {
        const extracted: ToolCallImagePreview[] = [];
        const notes: string[] = [];
        extractSafeToolImage(block, extracted, notes);
        if (extracted.length > 0) {
          const img = extracted[0]!;
          return {
            type: "image_block",
            sessionId,
            mimeType: img.mimeType,
            dataBase64: img.dataBase64,
            alt: img.alt || "AI 返回图片",
          };
        }
        return {
          type: "text_delta",
          sessionId,
          text: notes.join("\n"),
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
        ? update.summary
            .map((b) => extractContentBlockText(b))
            .filter(Boolean)
            .join("\n")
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
  private readonly onPermission?: (
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal
  ) => Promise<acp.RequestPermissionResponse>;
  private readonly onElicitation?: (
    params: acp.CreateElicitationRequest,
    signal?: AbortSignal
  ) => Promise<acp.CreateElicitationResponse>;
  private readonly onElicitationComplete?: (params: acp.CompleteElicitationNotification) => void;
  public cancelTimedOut = false;
  private cancelSent = false;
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
    let resolvedCommand: string | null = null;
    try {
      resolvedCommand = realpathSync(this.command);
    } catch {
      resolvedCommand = null;
    }
    assertAllowedCliProvider({
      command: this.command,
      args: this.args,
      resolvedPath: resolvedCommand,
    });
    const lifecycle = new AbortController();
    this.lifecycle = lifecycle;
    const childEnv = mergeProcessEnv(process.env, this.env);
    const launch = resolveSafeSpawnCommand(this.command, this.args, childEnv);
    const child = spawn(launch.command, launch.args, {
      cwd: this.cwd,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.on("error", (error) => lifecycle.abort(error));
    // Use "close" rather than "exit" so stdout finishes draining final JSON-RPC responses before aborting
    child.once("close", (code, signal) =>
      lifecycle.abort(new Error(`ACP process exited (${signal ?? code})`))
    );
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
          const reqSignal = (context as { signal?: AbortSignal }).signal;
          const combinedSignal =
            reqSignal && this.lifecycle?.signal
              ? AbortSignal.any([reqSignal, this.lifecycle.signal])
              : (reqSignal ?? this.lifecycle?.signal);
          return await this.onPermission(params, combinedSignal);
        }
        return { outcome: { outcome: "cancelled" } };
      })
      .onRequest(acp.methods.client.elicitation.create, async (context) => {
        if (this.onElicitation) {
          const reqSignal = (context as { signal?: AbortSignal }).signal;
          const combinedSignal =
            reqSignal && this.lifecycle?.signal
              ? AbortSignal.any([reqSignal, this.lifecycle.signal])
              : (reqSignal ?? this.lifecycle?.signal);
          return await this.onElicitation(context.params, combinedSignal);
        }
        return { action: "cancel" };
      })
      .onNotification(acp.methods.client.elicitation.complete, (context) => {
        this.onElicitationComplete?.(context.params);
      });

    this.connection = app.connect(stream);
    try {
      this.initializeResult = await this.waitForRequest(
        this.connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientInfo: { name: "veloom", version: "0.1.0" },
          clientCapabilities: buildAcpClientCapabilities(Boolean(this.onElicitation)),
        }),
        "ACP initialize",
        15_000
      );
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
      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs)) {
        const clampedMs = Math.max(1, Math.trunc(timeoutMs));
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), clampedMs);
      }
    });
    request.catch(() => {});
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
    if (isBlockedModelId(value)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    return await this.waitForRequest(
      this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: this.sessionId,
        configId,
        value,
      }),
      "ACP session configuration",
      10_000
    );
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
    prefs: {
      providerId: ProviderId;
      modelId?: string | null;
      thoughtLevel?: string | null;
      modeId?: string | null;
    },
    options: acp.NewSessionResponse["configOptions"],
    modes?: acp.NewSessionResponse["modes"]
  ): Promise<ProviderConfigState> {
    const rawRequestedModel = typeof prefs.modelId === "string" ? prefs.modelId.trim() : "";
    const normalizedModelId = rawRequestedModel && rawRequestedModel !== "default" ? rawRequestedModel : null;
    if (normalizedModelId && isBlockedModelId(normalizedModelId)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    const readRawModelValue = (opts?: acp.SessionConfigOption[] | null): string | null => {
      if (!Array.isArray(opts)) return null;
      const opt = opts.find((o) => o.type === "select" && (o.category === "model" || o.id === "model"));
      return opt && opt.type === "select" && typeof opt.currentValue === "string" ? opt.currentValue : null;
    };
    let config = extractProviderConfigState(prefs.providerId, options, modes);
    const rawInitialModel = readRawModelValue(options);
    const bootedWithBlockedModel = Boolean(rawInitialModel && isBlockedModelId(rawInitialModel));
    const targetModelId =
      normalizedModelId || (bootedWithBlockedModel ? (config.models[0]?.value ?? null) : null);
    if (bootedWithBlockedModel && (!targetModelId || !config.modelConfigId)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    if (targetModelId && config.modelConfigId && targetModelId !== config.currentModelId) {
      const updated = await this.setConfigOption(config.modelConfigId, targetModelId);
      const rawUpdatedModel = readRawModelValue(updated.configOptions);
      if (rawUpdatedModel && isBlockedModelId(rawUpdatedModel)) {
        throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
      }
      config = extractProviderConfigState(prefs.providerId, updated.configOptions, undefined, config);
      if (bootedWithBlockedModel && config.currentModelId !== targetModelId) {
        throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
      }
    }
    if (bootedWithBlockedModel && (!config.modelConfigId || config.currentModelId !== targetModelId)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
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
    this.cancelTimedOut = false;
    this.cancelSent = false;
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
          this.cancelTimedOut = true;
          reject(turnSignal.reason instanceof Error ? turnSignal.reason : new Error("已手动停止生成"));
        }, 2500);
        graceTimer.unref?.();
      };
      if (turnSignal.aborted) onAbort();
      else turnSignal.addEventListener("abort", onAbort, { once: true });
    });
    req.catch(() => {});
    try {
      return await Promise.race([req, cancelled]);
    } finally {
      if (onAbort) turnSignal.removeEventListener("abort", onAbort);
      if (graceTimer) clearTimeout(graceTimer);
    }
  }

  async cancel(): Promise<void> {
    if (!this.connection || !this.sessionId || this.cancelSent) return;
    // The AbortSignal and the explicit UI control can arrive in the same tick.
    this.cancelSent = true;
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
    if (!child) return;
    await terminateAcpChildProcess(child);
  }
}

export interface TerminateAcpChildOptions {
  platform?: NodeJS.Platform;
  graceMs?: number;
  timeoutMs?: number;
  taskkillImpl?: (pid: number, onDone: (err: Error | null) => void) => void;
}

export interface AcpTerminableChild {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  once: (event: "exit", listener: () => void) => unknown;
  stdin?: { end: () => unknown };
}

export async function terminateAcpChildProcess(
  child: AcpTerminableChild,
  options?: TerminateAcpChildOptions
): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  const platform = options?.platform ?? process.platform;
  const timeoutMs = Math.max(50, options?.timeoutMs ?? 3000);
  const winGraceMs = Math.max(0, Math.min(timeoutMs, options?.graceMs ?? 150));

  if (platform === "win32") {
    // On Windows, npm ACP CLIs run under `cmd.exe /d /c <cli>.cmd`.
    // Never send `child.kill("SIGTERM")` before `taskkill /T /F`, because libuv kills `cmd.exe`
    // immediately via TerminateProcess and orphans the entire descendant process tree.
    const runTaskkill =
      options?.taskkillImpl ??
      ((targetPid: number, onDone: (err: Error | null) => void) => {
        execFile("taskkill", ["/PID", String(targetPid), "/T", "/F"], { windowsHide: true }, (err) => {
          onDone(err);
        });
      });
    await new Promise<void>((resolveClose) => {
      let settled = false;
      let killDispatched = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        clearTimeout(hardTimer);
        resolveClose();
      };
      const dispatchTreeKill = () => {
        if (settled || killDispatched || child.exitCode !== null || child.signalCode !== null) return;
        killDispatched = true;
        runTaskkill(pid, (err) => {
          if (err && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // already exited
            }
          }
        });
      };
      const hardTimer = setTimeout(() => {
        dispatchTreeKill();
        finish();
      }, timeoutMs);
      hardTimer.unref?.();
      const graceTimer = setTimeout(() => {
        dispatchTreeKill();
      }, winGraceMs);
      graceTimer.unref?.();
      child.once("exit", finish);
      try {
        child.stdin?.end();
      } catch {
        // ignore destroyed/locked stdin; still proceed to terminate process tree
      }
      if (winGraceMs === 0) {
        clearTimeout(graceTimer);
        dispatchTreeKill();
      }
    });
    return;
  }

  const signalTree = (sig: "SIGTERM" | "SIGKILL"): boolean => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      try {
        return child.kill(sig);
      } catch {
        return false;
      }
    }
  };
  await new Promise<void>((resolveClose) => {
    const timer = setTimeout(() => {
      signalTree("SIGKILL");
      resolveClose();
    }, timeoutMs);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* group already empty */
      }
      resolveClose();
    });
    try {
      child.stdin?.end();
    } catch {
      // ignore destroyed/locked stdin; still proceed to terminate child process
    }
    if (!signalTree("SIGTERM")) {
      clearTimeout(timer);
      resolveClose();
    }
  });
}
