import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  LoomActionItem,
  LoomDispatchAuditRecord,
  LoomEvidenceRecord,
} from "../../shared/src/LoomTypes.js";
import type { PluginDispatchActionSpec, PluginManifest } from "../../shared/src/Types.js";
import {
  createTextFile,
  isMissingFile,
  readEditableText,
  resolveProjectPath,
  saveEditableText,
} from "../../shared/src/ProjectFiles.js";
import { applyTextReplacement } from "../../shared/src/TextDrafts.js";
import { LoomGuardrailError, sha256Hex } from "./Guardrails.js";
import type { LoomKernel } from "./Kernel.js";

const execFileAsync = promisify(execFile);

export interface DispatchExecutionContext {
  projectRoot: string;
  /** All enabled plugins loaded from ConfigStore (zero vendor hardcoding!). */
  plugins: PluginManifest[];
  /** Generic MCP tool caller for `generic_mcp` outbound track. */
  callMcpTool?: (
    serverName: string,
    toolName: string,
    args: Record<string, unknown>
  ) => Promise<{ ok: boolean; rawOutput: unknown; error?: string }>;
  /** Injectable CLI runner (defaults to execFile without shell interpolation). */
  runCli?: (command: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
  /** Additional PATH search directories (e.g. managed connector bin dirs) for default CLI dispatch. */
  extraCliSearchDirs?: string[];
  /** Injectable native channel handler (e.g. generic email/calendar transport registered by host). */
  executeNativeChannel?: (params: {
    domainScope: "work" | "personal";
    actionName: string;
    channelLabel: string;
    targetLabel: string;
    payload: Record<string, unknown>;
    draftText: string | null;
  }) => Promise<{ ok: boolean; receiptId?: string | null; rawOutput?: unknown; error?: string }>;
  /** Callback after local workspace file write so desktop file watcher ignores self-writes. */
  onWorkspaceFileWritten?: (absPath: string) => void;
}

export interface DispatchExecutionResult {
  attempt: LoomDispatchAuditRecord;
  action: LoomActionItem;
  receiptEvidence: LoomEvidenceRecord | null;
  diffFeedback: { changed: boolean; factOnly: boolean; summary: string } | null;
}

export interface LoomAvailableDispatchChannel {
  adapterKind: "local_workspace" | "generic_mcp" | "declared_cli" | "native_channel" | "manual_copy";
  channelLabel: string;
  actionName: string;
  description: string;
  pluginId?: string;
  serverName?: string;
  toolName?: string;
  requiredParams?: string[];
}

/**
 * Dynamically enumerates every outbound dispatch channel available to a space
 * without hardcoding any vendor (LocalWorkspace + Declared CLI + Generic MCP + Native Channels + Manual Copy).
 */
export function buildAvailableDispatchChannels(params: {
  plugins: PluginManifest[];
  mcpServers?: Array<{ name: string; enabled: boolean }>;
  extraChannels?: LoomAvailableDispatchChannel[];
}): LoomAvailableDispatchChannel[] {
  const channels: LoomAvailableDispatchChannel[] = [
    {
      adapterKind: "local_workspace",
      channelLabel: "本地文档局部修订",
      actionName: "patch_file",
      description: "对已有空间文本/Markdown 做局部精确修订（展示红绿 Diff，不覆写整篇）",
      requiredParams: ["relativePath", "originalText", "replacement"],
    },
    {
      adapterKind: "local_workspace",
      channelLabel: "本地空间文档",
      actionName: "write_file",
      description: "新建简短 Markdown 或纯文本文件到本空间指定相对路径（复杂长文/代码/办公文件请改用 plan）",
      requiredParams: ["relativePath", "content"],
    },
  ];

  for (const plugin of params.plugins) {
    if (!plugin.enabled || !plugin.cli || !Array.isArray(plugin.dispatchActions)) continue;
    for (const spec of plugin.dispatchActions) {
      const requiredParams = spec.params.filter((p) => Boolean(p.required)).map((p) => p.name);
      channels.push({
        adapterKind: "declared_cli",
        channelLabel: spec.label || plugin.name,
        actionName: spec.actionName,
        description: spec.description || `${plugin.name} · ${spec.actionName}`,
        pluginId: plugin.id,
        requiredParams,
      });
    }
  }

  for (const srv of params.mcpServers ?? []) {
    if (!srv.enabled || srv.name === "veloom-workspace") continue;
    channels.push({
      adapterKind: "generic_mcp",
      channelLabel: `MCP · ${srv.name}`,
      actionName: "call_mcp_tool",
      description: `经由已启用的 MCP 服务「${srv.name}」执行写工具（需在 dispatchPreview 指定 serverName 与 toolName）`,
      serverName: srv.name,
    });
  }

  for (const extra of params.extraChannels ?? []) {
    channels.push(extra);
  }

  channels.push({
    adapterKind: "manual_copy",
    channelLabel: "复制终稿手动发送",
    actionName: "copy",
    description: "无自动出站通道时的兜底方案，供用户审核后一键复制或转入对话微调",
  });

  return channels;
}

function getByDotPath(obj: unknown, dotPath: string): unknown {
  if (!obj || typeof obj !== "object" || !dotPath.trim()) return undefined;
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function extractGenericMcpReceiptId(rawOutput: unknown): string | null {
  if (!rawOutput) return null;
  if (typeof rawOutput === "string") {
    try {
      return extractGenericMcpReceiptId(JSON.parse(rawOutput));
    } catch {
      return null;
    }
  }
  if (typeof rawOutput !== "object") return null;
  const candidatePaths = [
    "receiptId",
    "messageId",
    "id",
    "url",
    "data.messageId",
    "data.id",
    "result.id",
    "result.messageId",
  ];
  for (const path of candidatePaths) {
    const val = getByDotPath(rawOutput, path);
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number") return String(val);
  }
  return null;
}

/**
 * Strictly validate and render a declared CLI action argv array from `plugin.json`.
 * - Rejects undeclared parameters
 * - Enforces type, required, maxLength, and regex pattern
 * - Uses argv template substitution ONLY (zero shell string concatenation!)
 */
export function buildValidatedCliArgs(
  spec: PluginDispatchActionSpec,
  payload: Record<string, unknown>
): string[] {
  const paramMap = new Map(spec.params.map((p) => [p.name, p]));
  for (const key of Object.keys(payload)) {
    if (!paramMap.has(key)) {
      throw new LoomGuardrailError(
        "UNDECLARED_CLI_PARAM",
        `安全拦截：参数「${key}」不在插件声明的 ${spec.actionName} 白名单中`
      );
    }
  }

  const resolvedValues = new Map<string, string>();
  for (const p of spec.params) {
    const raw = payload[p.name];
    if (raw === undefined || raw === null || raw === "") {
      if (p.required) {
        throw new LoomGuardrailError("MISSING_CLI_PARAM", `缺少必填参数：${p.label || p.name}`);
      }
      resolvedValues.set(p.name, "");
      continue;
    }

    if (p.type === "number" && typeof raw !== "number") {
      throw new LoomGuardrailError("INVALID_CLI_PARAM", `参数 ${p.name} 必须为数字`);
    }
    if (p.type === "boolean" && typeof raw !== "boolean") {
      throw new LoomGuardrailError("INVALID_CLI_PARAM", `参数 ${p.name} 必须为布尔值`);
    }
    const strVal = String(raw);
    if (p.maxLength !== undefined && strVal.length > p.maxLength) {
      throw new LoomGuardrailError("CLI_PARAM_TOO_LONG", `参数 ${p.name} 超过最大长度 ${p.maxLength}`);
    }
    if (p.pattern) {
      const re = new RegExp(p.pattern);
      if (!re.test(strVal)) {
        throw new LoomGuardrailError("CLI_PARAM_PATTERN_MISMATCH", `参数 ${p.name} 不符合安全格式校验`);
      }
    }
    resolvedValues.set(p.name, strVal);
  }

  const out: string[] = [];
  for (const token of spec.argsTemplate) {
    const pureMatch = token.match(/^\{\{([a-zA-Z0-9_]+)\}\}$/);
    if (pureMatch) {
      const name = pureMatch[1]!;
      if (!resolvedValues.has(name)) {
        throw new LoomGuardrailError("UNKNOWN_TEMPLATE_PARAM", `模板引用了未声明参数：${name}`);
      }
      const val = resolvedValues.get(name)!;
      if (!val) {
        // Drop paired optional flag (e.g. ["--profile", "{{profile}}"]) instead of forwarding ""
        if (out.length > 0 && out[out.length - 1]!.startsWith("-")) {
          out.pop();
        }
        continue;
      }
      out.push(val);
      continue;
    }
    const expanded = token.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, name: string) => {
      if (!resolvedValues.has(name)) {
        throw new LoomGuardrailError("UNKNOWN_TEMPLATE_PARAM", `模板引用了未声明参数：${name}`);
      }
      return resolvedValues.get(name)!;
    });
    out.push(expanded);
  }
  return out;
}

/**
 * Unified Dual-Track Generic Outbound DispatchRegistry (Zero Core Vendor Hardcoding).
 * Tracks:
 * 1. LocalWorkspaceDispatchAdapter (optimistic-locked atomic write + content hash receipt)
 * 2. GenericMcpDispatchAdapter (any configured MCP server write tool + receipt extraction)
 * 3. DeclaredCliDispatchAdapter (any CLI plugin declaring `dispatchActions` in plugin.json)
 * 4. manual_copy fallback (explicit handoff receipt when channel has no declared outbound action)
 */
export class DispatchRegistry {
  async executeAuthorizedDispatch(params: {
    kernel: LoomKernel;
    actionId: string;
    providedApprovalHash: string;
    context: DispatchExecutionContext;
  }): Promise<DispatchExecutionResult> {
    const { kernel, actionId, providedApprovalHash, context } = params;

    // Step 1: Guardrail #9 — Verify stale flag, unknown lock & approvalHash, persist `issued` BEFORE I/O!
    const attempt = kernel.issueDispatchAttempt({ actionId, providedApprovalHash });
    const action = kernel.getAction(actionId)!;
    const preview = action.dispatchPreview;

    if (!preview) {
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "failed",
        errorMessage: "该行动卡缺少出站预览配置（dispatchPreview）",
      });
    }

    try {
      if (preview.adapterKind === "local_workspace") {
        return await this.runLocalWorkspaceTrack(kernel, attempt, action, context);
      }
      if (preview.adapterKind === "generic_mcp") {
        return await this.runGenericMcpTrack(kernel, attempt, action, context);
      }
      if (preview.adapterKind === "declared_cli") {
        return await this.runDeclaredCliTrack(kernel, attempt, action, context);
      }
      if (preview.adapterKind === "native_channel") {
        return await this.runNativeChannelTrack(kernel, attempt, action, context);
      }
      if (preview.adapterKind === "manual_copy") {
        return kernel.completeDispatchAttempt({
          attemptId: attempt.attemptId,
          outcome: "dispatched",
          receiptId: `manual:${attempt.attemptId}`,
          receiptPayload: { mode: "manual_copy", targetLabel: preview.targetLabel },
        });
      }
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "failed",
        errorMessage: `未知出站轨道：${String(preview.adapterKind)}`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Validation/guardrail errors before external side-effects fail cleanly; runtime transport errors lock as unknown!
      const isPreFlightValidation = error instanceof LoomGuardrailError;
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: isPreFlightValidation ? "failed" : "unknown",
        errorMessage: msg,
      });
    }
  }

  private async runLocalWorkspaceTrack(
    kernel: LoomKernel,
    attempt: LoomDispatchAuditRecord,
    action: LoomActionItem,
    context: DispatchExecutionContext
  ): Promise<DispatchExecutionResult> {
    const preview = action.dispatchPreview!;
    const relPath = String(preview.payload.relativePath ?? preview.payload.filePath ?? preview.targetLabel).trim();
    if (!relPath) {
      throw new LoomGuardrailError("MISSING_TARGET_PATH", "本地空间落盘缺少目标文件路径");
    }
    const absPath = await resolveProjectPath(context.projectRoot, relPath, true);

    if (preview.actionName === "patch_file") {
      const originalText = String(preview.payload.originalText ?? "");
      const replacement = action.draftText ?? String(preview.payload.replacement ?? "");
      if (!originalText) {
        throw new LoomGuardrailError("MISSING_PATCH_ORIGINAL", "局部修订缺少原文片段（originalText）");
      }
      const existing = await readEditableText(absPath);
      const expectedRev =
        typeof preview.payload.expectedRevision === "string" && preview.payload.expectedRevision
          ? preview.payload.expectedRevision
          : existing.revision;
      let patched: string;
      try {
        patched = applyTextReplacement(existing.content, originalText, replacement);
      } catch (err) {
        throw new LoomGuardrailError(
          "PATCH_ORIGINAL_MISMATCH",
          err instanceof Error ? err.message : "局部修订原文无法唯一匹配当前文档内容"
        );
      }
      const writtenRevision = await saveEditableText(context.projectRoot, absPath, patched, expectedRev);
      context.onWorkspaceFileWritten?.(absPath);
      const receiptId = `local-patch:${writtenRevision.slice(0, 16)}`;
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "dispatched",
        receiptId,
        receiptPayload: {
          mode: "patch_file",
          relativePath: relPath,
          revision: writtenRevision,
          sha256: sha256Hex(patched),
        },
      });
    }

    const content = action.draftText ?? String(preview.payload.content ?? "");
    let writtenRevision: string;
    try {
      const existing = await readEditableText(absPath);
      const expectedRev =
        typeof preview.payload.expectedRevision === "string" && preview.payload.expectedRevision
          ? preview.payload.expectedRevision
          : existing.revision;
      writtenRevision = await saveEditableText(context.projectRoot, absPath, content, expectedRev);
    } catch (err) {
      if (isMissingFile(err)) {
        await mkdir(dirname(absPath), { recursive: true });
        writtenRevision = await createTextFile(absPath, content);
      } else {
        throw err;
      }
    }

    context.onWorkspaceFileWritten?.(absPath);
    const receiptId = `local:${writtenRevision.slice(0, 16)}`;
    return kernel.completeDispatchAttempt({
      attemptId: attempt.attemptId,
      outcome: "dispatched",
      receiptId,
      receiptPayload: { relativePath: relPath, revision: writtenRevision, sha256: sha256Hex(content) },
    });
  }

  private async runGenericMcpTrack(
    kernel: LoomKernel,
    attempt: LoomDispatchAuditRecord,
    action: LoomActionItem,
    context: DispatchExecutionContext
  ): Promise<DispatchExecutionResult> {
    const preview = action.dispatchPreview!;
    const serverName = preview.serverName?.trim();
    const toolName = preview.toolName?.trim();
    if (!serverName || !toolName) {
      throw new LoomGuardrailError("MISSING_MCP_TARGET", "通用 MCP 出站缺少 serverName 或 toolName");
    }
    if (!context.callMcpTool) {
      throw new LoomGuardrailError("MCP_BRIDGE_UNAVAILABLE", "当前环境未挂载 MCP 调用桥");
    }

    const args = {
      ...preview.payload,
      ...(action.draftText !== null && typeof preview.payload.textField === "string"
        ? { [preview.payload.textField]: action.draftText }
        : {}),
    };
    delete args.textField;

    const callRes = await context.callMcpTool(serverName, toolName, args);
    if (!callRes.ok) {
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "unknown",
        errorMessage: callRes.error ?? `MCP 工具 ${serverName}/${toolName} 返回未知失败状态，已锁定待核对`,
      });
    }

    const receiptId = extractGenericMcpReceiptId(callRes.rawOutput);
    if (!receiptId) {
      // Missing verifiable receipt MUST drop into unknown lock (Guardrail #9)!
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "unknown",
        errorMessage: `MCP 工具 ${serverName}/${toolName} 未返回可验证回执 ID，已锁定防重发`,
      });
    }

    return kernel.completeDispatchAttempt({
      attemptId: attempt.attemptId,
      outcome: "dispatched",
      receiptId,
      receiptPayload: { serverName, toolName, rawOutput: callRes.rawOutput },
    });
  }

  private async runDeclaredCliTrack(
    kernel: LoomKernel,
    attempt: LoomDispatchAuditRecord,
    action: LoomActionItem,
    context: DispatchExecutionContext
  ): Promise<DispatchExecutionResult> {
    const preview = action.dispatchPreview!;
    const pluginId = preview.pluginId?.trim();
    if (!pluginId) {
      throw new LoomGuardrailError("MISSING_PLUGIN_ID", "声明式 CLI 出站缺少 pluginId");
    }
    const plugin = context.plugins.find((p) => p.id === pluginId && p.enabled);
    if (!plugin) {
      throw new LoomGuardrailError("PLUGIN_NOT_ENABLED", `插件「${pluginId}」未安装或未启用`);
    }
    const spec = plugin.dispatchActions?.find((a) => a.actionName === preview.actionName);
    if (!spec) {
      throw new LoomGuardrailError(
        "UNDECLARED_DISPATCH_ACTION",
        `安全拦截：插件「${plugin.name}」未在 plugin.json 中声明出站动作「${preview.actionName}」，严禁盲拼任意命令`
      );
    }

    const cliCommand = plugin.settings?.cliCommand?.trim() || plugin.cli?.command?.trim();
    if (!cliCommand) {
      throw new LoomGuardrailError("MISSING_CLI_COMMAND", `插件「${plugin.name}」未配置可执行 CLI 命令`);
    }

    const mergedPayload: Record<string, unknown> = { ...preview.payload };
    // Older manifests bind the final text through their text or description parameter.
    if (action.draftText !== null) {
      if (spec.draftParam) mergedPayload[spec.draftParam] = action.draftText;
      else if (spec.params.some((p) => p.name === "text")) mergedPayload.text = action.draftText;
      else if (spec.params.some((p) => p.name === "description") && mergedPayload.description !== undefined) {
        mergedPayload.description = action.draftText;
      }
    }
    // Bind configured default profile when declared in action params and not overridden on the action payload
    if (spec.params.some((p) => p.name === "profile") && !mergedPayload.profile) {
      const profileSettingKey = plugin.cli?.authProbe?.profileSettingKey || "defaultProfile";
      const configuredProfile = (plugin.settings?.[profileSettingKey] ?? "").trim();
      if (configuredProfile && configuredProfile !== "default") {
        mergedPayload.profile = configuredProfile;
      }
    }

    const argv = buildValidatedCliArgs(spec, mergedPayload);
    const expandedSearchDirs = (context.extraCliSearchDirs ?? []).flatMap((d) => [
      d,
      join(d, "bin"),
      join(d, "node_modules", ".bin"),
    ]);
    const dispatchPath = Array.from(
      new Set([
        ...expandedSearchDirs,
        "/opt/homebrew/bin",
        "/usr/local/bin",
        join(homedir(), ".local", "bin"),
        ...(process.env.PATH ? process.env.PATH.split(delimiter) : []),
      ])
    )
      .filter(Boolean)
      .join(delimiter);
    const runner =
      context.runCli ??
      (async (cmd: string, args: string[], cwd: string) => {
        try {
          const res = await execFileAsync(cmd, args, {
            cwd,
            env: { ...process.env, PATH: dispatchPath },
            timeout: 30_000,
            maxBuffer: 2 * 1024 * 1024,
          });
          return { stdout: res.stdout, stderr: res.stderr };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT" || code === "EACCES") {
            throw new LoomGuardrailError(
              "CLI_NOT_FOUND",
              `未找到或无法执行 CLI 命令「${cmd}」（${code}），未产生任何外部发送`
            );
          }
          throw err;
        }
      });

    const { stdout } = await runner(cliCommand, argv, context.projectRoot);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "unknown",
        errorMessage: "CLI 返回非 JSON 输出，无法提取真实回执，已锁定防盲目重发",
      });
    }

    const receiptRaw = getByDotPath(parsed, spec.receiptPath);
    const receiptId =
      typeof receiptRaw === "string" && receiptRaw.trim()
        ? receiptRaw.trim()
        : typeof receiptRaw === "number"
          ? String(receiptRaw)
          : null;

    if (!receiptId) {
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "unknown",
        errorMessage: `CLI 返回结果缺少声明回执路径（${spec.receiptPath}），已锁定防盲目重发`,
      });
    }

    return kernel.completeDispatchAttempt({
      attemptId: attempt.attemptId,
      outcome: "dispatched",
      receiptId,
      receiptPayload: { pluginId, actionName: spec.actionName, raw: parsed },
    });
  }

  private async runNativeChannelTrack(
    kernel: LoomKernel,
    attempt: LoomDispatchAuditRecord,
    action: LoomActionItem,
    context: DispatchExecutionContext
  ): Promise<DispatchExecutionResult> {
    const preview = action.dispatchPreview!;
    if (!context.executeNativeChannel) {
      throw new LoomGuardrailError("NATIVE_CHANNEL_UNAVAILABLE", "当前环境未挂载本地直连出站通道处理器");
    }
    const res = await context.executeNativeChannel({
      domainScope: action.domainScope ?? "work",
      actionName: preview.actionName,
      channelLabel: preview.channelLabel,
      targetLabel: preview.targetLabel,
      payload: preview.payload,
      draftText: action.draftText,
    });
    if (!res.ok) {
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "unknown",
        errorMessage: res.error ?? `通道 ${preview.channelLabel} 执行结果未确认，已锁定防重发`,
      });
    }
    const receiptId = typeof res.receiptId === "string" && res.receiptId.trim() ? res.receiptId.trim() : null;
    if (!receiptId) {
      return kernel.completeDispatchAttempt({
        attemptId: attempt.attemptId,
        outcome: "unknown",
        errorMessage: `通道 ${preview.channelLabel} 未返回可验证回执 ID，已锁定防重发`,
      });
    }
    return kernel.completeDispatchAttempt({
      attemptId: attempt.attemptId,
      outcome: "dispatched",
      receiptId,
      receiptPayload: { channelLabel: preview.channelLabel, actionName: preview.actionName, rawOutput: res.rawOutput },
    });
  }
}
