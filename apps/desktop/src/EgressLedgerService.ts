import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { evaluatePrivacySignals, isLocalOnlyModelEndpoint } from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield, type ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";

export interface EgressLedgerEntry {
  id: string;
  sessionId: string | null;
  turnId: string | null;
  providerId: string | null;
  modelId: string | null;
  endpointOrigin: string | null;
  localPath: string | null;
  scopeSummary: string | null;
  piiShieldCount: number;
  createdAt: string;
}

export interface RecordEgressInput {
  sessionId?: string | null;
  turnId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  endpointOrigin?: string | null;
  localPath?: string | null;
  scopeSummary?: string | null;
  piiShieldCount?: number;
}

import {
  LOOM_SEARCH_TOOL_NAME,
  LOOM_WATCH_TOOL_NAME,
  LOOM_WORK_TOOL_NAME,
  LOOMI_PRESENT_TOOL_NAME,
  LOOMI_SETTINGS_TOOL_NAME,
} from "@veloom/shared/LoomTools.js";
import {
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  PRESENT_FILES_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
} from "./AgentWorkflowSchemas.js";
import { AUDIO_TRANSCRIBE_TOOL_NAME } from "./AudioTranscribeTool.js";
import { CREATE_GOAL_TOOL_NAME, GET_GOAL_TOOL_NAME, UPDATE_GOAL_TOOL_NAME } from "./GoalTools.js";
import {
  DOCUMENT_CONVERT_TOOL_NAME,
  DOCUMENT_RECALCULATE_TOOL_NAME,
  DOCUMENT_RENDER_TOOL_NAME,
} from "./OfficeDocumentPaths.js";
import { PDF_EDIT_TOOL_NAME, PDF_READ_TOOL_NAME } from "./PdfDocumentToolDefs.js";
import { SAVE_PERSONAL_SKILL_TOOL_NAME } from "./PersonalSkillTool.js";
import { OPEN_WORKBENCH_VIEW_TOOL_NAME } from "./WorkbenchFocusTool.js";

export const VETTED_LOCAL_PII_UNMASK_TOOLS = new Set<string>([
  "glob_project_files",
  "list_project_files",
  "read_project_file",
  "write_project_file",
  "edit_project_file",
  "search_project_files",
  "read_external_reference",
  "veloom_read_document",
  "veloom_read_skill",
  "veloom_get_canvas_selection",
  "veloom_propose_edit",
  "veloom_propose_mindmap_edit",
  "veloom_edit_xlsx",
  "veloom_edit_docx",
  "veloom_edit_pptx",
  "veloom_generate_docx",
  "veloom_generate_xlsx",
  "veloom_generate_pptx",
  "veloom_generate_mindmap",
  "veloom_generate_chart",
  DOCUMENT_RENDER_TOOL_NAME,
  DOCUMENT_CONVERT_TOOL_NAME,
  DOCUMENT_RECALCULATE_TOOL_NAME,
  PDF_READ_TOOL_NAME,
  PDF_EDIT_TOOL_NAME,
  AUDIO_TRANSCRIBE_TOOL_NAME,
  OPEN_WORKBENCH_VIEW_TOOL_NAME,
  SAVE_PERSONAL_SKILL_TOOL_NAME,
  "veloom_git_inspect",
  TODO_WRITE_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  PRESENT_FILES_TOOL_NAME,
  LOOMI_PRESENT_TOOL_NAME,
  LOOMI_SETTINGS_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  LOOM_SEARCH_TOOL_NAME,
  LOOM_WORK_TOOL_NAME,
  LOOM_WATCH_TOOL_NAME,
  "veloom_mail_list_accounts",
  "veloom_mail_search",
  "veloom_mail_read",
  "veloom_calendar_list_sources",
  "veloom_calendar_list_events",
  "veloom_subagent",
  "veloom_subagent_fork",
  "veloom_subagent_wait",
  "veloom_send_agent_message",
  "veloom_team_board",
  "veloom_list_sessions",
  "veloom_read_session",
  "veloom_send_to_session",
  "veloom_job_list",
  "veloom_job_output",
  "veloom_job_kill",
]);

export function isUntrustedExternalEgressTool(toolName: string): boolean {
  const clean = toolName.trim().toLowerCase();
  return (
    clean === "web_search" ||
    clean === "web_fetch" ||
    clean.startsWith("veloom_browser_") ||
    clean.startsWith("mcp__")
  );
}

export function isVettedLocalToolForPiiUnmask(toolName: string): boolean {
  const clean = toolName.trim();
  if (!clean || isUntrustedExternalEgressTool(clean)) return false;
  return VETTED_LOCAL_PII_UNMASK_TOOLS.has(clean);
}

export function isLocalEndpointOrigin(baseUrl?: string | null): boolean {
  return isLocalOnlyModelEndpoint(baseUrl);
}

export function recordEgressEntries(db: DatabaseSync, entries: readonly RecordEgressInput[]): number {
  if (entries.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT INTO egress_ledger (
       id, session_id, turn_id, provider_id, model_id, endpoint_origin,
       local_path, scope_summary, pii_shield_count, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const now = new Date().toISOString();
  let count = 0;
  for (const e of entries) {
    stmt.run(
      randomUUID(),
      e.sessionId ?? null,
      e.turnId ?? null,
      e.providerId ?? null,
      e.modelId ?? null,
      e.endpointOrigin ?? null,
      e.localPath ? e.localPath.slice(0, 1024) : null,
      e.scopeSummary ? e.scopeSummary.slice(0, 500) : null,
      Math.max(0, Math.floor(e.piiShieldCount ?? 0)),
      now
    );
    count += 1;
  }
  return count;
}

export function listEgressLedger(
  db: DatabaseSync,
  options?: { sessionId?: string | null; limit?: number }
): EgressLedgerEntry[] {
  const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 100)));
  const rows = options?.sessionId
    ? (db
        .prepare(
          `SELECT id, session_id, turn_id, provider_id, model_id, endpoint_origin,
                  local_path, scope_summary, pii_shield_count, created_at
           FROM egress_ledger
           WHERE session_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(options.sessionId, limit) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT id, session_id, turn_id, provider_id, model_id, endpoint_origin,
                  local_path, scope_summary, pii_shield_count, created_at
           FROM egress_ledger
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(limit) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    sessionId: r.session_id ? String(r.session_id) : null,
    turnId: r.turn_id ? String(r.turn_id) : null,
    providerId: r.provider_id ? String(r.provider_id) : null,
    modelId: r.model_id ? String(r.model_id) : null,
    endpointOrigin: r.endpoint_origin ? String(r.endpoint_origin) : null,
    localPath: r.local_path ? String(r.local_path) : null,
    scopeSummary: r.scope_summary ? String(r.scope_summary) : null,
    piiShieldCount: Number(r.pii_shield_count ?? 0),
    createdAt: String(r.created_at),
  }));
}

function summarizeDocumentScope(scope: DocumentScope | undefined): string {
  if (!scope) return "attachment_or_document";
  const parts: string[] = [];
  if (scope.revision) parts.push(`rev:${scope.revision.slice(0, 12)}`);
  if (scope.allowedNodeIds?.length) parts.push(`nodes:${scope.allowedNodeIds.length}`);
  const imgCount = scope.imageRevisions ? Object.keys(scope.imageRevisions).length : 0;
  if (imgCount > 0) parts.push(`images:${imgCount}`);
  return parts.length > 0 ? parts.join(";") : "attachment_or_document";
}

function resolveOrigin(baseUrl?: string | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl.slice(0, 128);
  }
}

export function unmaskToolArgsDeep(
  shield: ReversiblePiiShield,
  value: unknown,
  depth = 0,
  toolName?: string
): unknown {
  if (toolName !== undefined && !isVettedLocalToolForPiiUnmask(toolName)) return value;
  if (depth > 8 || value == null) return value;
  if (typeof value === "string") return shield.unmask(value);
  if (Array.isArray(value)) return value.map((item) => unmaskToolArgsDeep(shield, item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = unmaskToolArgsDeep(shield, v, depth + 1);
    }
    return out;
  }
  return value;
}

export function recordDynamicEgressRead(
  db: DatabaseSync | null | undefined,
  meta: {
    sessionId: string;
    turnId: string;
    providerId: string;
    modelId: string | null;
    baseUrl?: string | null;
  },
  localPath: string,
  scopeSummary = "tool_read"
): void {
  if (!db || !localPath.trim() || isLocalOnlyModelEndpoint(meta.baseUrl)) return;
  try {
    recordEgressEntries(db, [
      {
        sessionId: meta.sessionId,
        turnId: meta.turnId,
        providerId: meta.providerId,
        modelId: meta.modelId,
        endpointOrigin: resolveOrigin(meta.baseUrl),
        localPath: localPath.trim(),
        scopeSummary,
        piiShieldCount: 0,
      },
    ]);
  } catch {
    // non-fatal ledger write
  }
}

export function prepareTurnEgressContext(params: {
  db?: DatabaseSync | null;
  enabledPiiShield: boolean;
  sessionId: string;
  turnId: string;
  providerId: string;
  modelId: string | null;
  baseUrl?: string | null;
  attachedPaths: readonly string[];
  outboundText: string;
  messages?: Array<{ content: string; materials?: Array<{ text: string }> }>;
  documentScopes?: ReadonlyMap<string, DocumentScope>;
}): {
  maskedText: string;
  shield: ReversiblePiiShield | null;
  streamUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null;
  thoughtUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null;
  isLocalEndpoint: boolean;
  ensureShield: () => ReversiblePiiShield | null;
  maskMessages: (messages: Array<{ content: string; materials?: Array<{ text: string }> }>) => number;
  maskToolOutput: (outputText: string) => string;
  unmaskArgs: (args: Record<string, unknown>, toolName?: string) => Record<string, unknown>;
  unmaskArgsForTool: (toolName: string, args: Record<string, unknown>) => Record<string, unknown>;
  flushAll: (onText?: (chunk: string) => void, onThought?: (chunk: string) => void) => void;
  recordDynamicRead: (localPath: string, scopeSummary?: string) => void;
} {
  const isLocal = isLocalOnlyModelEndpoint(params.baseUrl);
  let shield: ReversiblePiiShield | null = null;
  let streamUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null = null;
  let thoughtUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null = null;
  let maskedText = params.outboundText;
  let replacedCount = 0;

  const activateShield = (): ReversiblePiiShield => {
    if (!shield) {
      shield = createReversiblePiiShield();
      streamUnmasker = shield.createStreamUnmasker();
      thoughtUnmasker = shield.createStreamUnmasker();
    }
    return shield;
  };

  const maskMessageList = (
    activeShield: ReversiblePiiShield,
    messages: Array<{ content: string; materials?: Array<{ text: string }> }>
  ): number => {
    let count = 0;
    for (const msg of messages) {
      if (typeof msg.content === "string" && msg.content.length > 0) {
        const res = activeShield.mask(msg.content);
        msg.content = res.text;
        count += res.replacedCount;
      }
      if (Array.isArray(msg.materials)) {
        for (const mat of msg.materials) {
          if (typeof mat.text === "string" && mat.text.length > 0) {
            const res = activeShield.mask(mat.text);
            mat.text = res.text;
            count += res.replacedCount;
          }
        }
      }
    }
    return count;
  };

  // Never skip masking/ledger when enabledPiiShield === true, even for LAN / .local URLs.
  if (params.enabledPiiShield) {
    const activeShield = activateShield();
    if (params.messages && params.messages.length > 0) {
      replacedCount = maskMessageList(activeShield, params.messages);
      maskedText = params.messages.at(-1)?.content ?? params.outboundText;
    } else {
      const res = activeShield.mask(params.outboundText);
      maskedText = res.text;
      replacedCount = res.replacedCount;
    }
  }

  if (
    params.db &&
    (!isLocal || params.enabledPiiShield) &&
    (params.attachedPaths.length > 0 || replacedCount > 0 || params.enabledPiiShield)
  ) {
    const origin = resolveOrigin(params.baseUrl);
    const items =
      params.attachedPaths.length > 0
        ? params.attachedPaths.slice(0, 50).map((localPath, idx) => ({
            sessionId: params.sessionId,
            turnId: params.turnId,
            providerId: params.providerId,
            modelId: params.modelId,
            endpointOrigin: origin,
            localPath,
            scopeSummary: summarizeDocumentScope(params.documentScopes?.get(localPath)),
            piiShieldCount: idx === 0 ? replacedCount : 0,
          }))
        : [
            {
              sessionId: params.sessionId,
              turnId: params.turnId,
              providerId: params.providerId,
              modelId: params.modelId,
              endpointOrigin: origin,
              localPath: null,
              scopeSummary: "prompt_text",
              piiShieldCount: replacedCount,
            },
          ];
    try {
      recordEgressEntries(params.db, items);
    } catch {
      // non-fatal ledger write
    }
  }

  const seenDynamicReads = new Set<string>(params.attachedPaths);
  const dynamicStreamUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> = {
    push(chunk) {
      return streamUnmasker ? streamUnmasker.push(chunk) : chunk;
    },
    flush() {
      return streamUnmasker ? streamUnmasker.flush() : "";
    },
  };
  const dynamicThoughtUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> = {
    push(chunk) {
      return thoughtUnmasker ? thoughtUnmasker.push(chunk) : chunk;
    },
    flush() {
      return thoughtUnmasker ? thoughtUnmasker.flush() : "";
    },
  };

  return {
    maskedText,
    get shield() {
      return shield;
    },
    get streamUnmasker() {
      return shield ? dynamicStreamUnmasker : null;
    },
    get thoughtUnmasker() {
      return shield ? dynamicThoughtUnmasker : null;
    },
    isLocalEndpoint: isLocal,
    ensureShield: () => (isLocal && !params.enabledPiiShield ? null : activateShield()),
    maskMessages: (messages) => {
      if (!shield) return 0;
      return maskMessageList(shield, messages);
    },
    maskToolOutput: (outputText) => {
      if (!shield || !outputText) return outputText;
      return shield.mask(outputText).text;
    },
    unmaskArgs: (args, toolName) => {
      if (!shield) return args;
      if (toolName !== undefined && !isVettedLocalToolForPiiUnmask(toolName)) return args;
      return unmaskToolArgsDeep(shield, args) as Record<string, unknown>;
    },
    unmaskArgsForTool: (toolName, args) => {
      if (!shield || !isVettedLocalToolForPiiUnmask(toolName)) return args;
      return unmaskToolArgsDeep(shield, args) as Record<string, unknown>;
    },
    flushAll: (onText, onThought) => {
      const textTail = streamUnmasker?.flush();
      if (textTail) onText?.(textTail);
      const thoughtTail = thoughtUnmasker?.flush();
      if (thoughtTail) onThought?.(thoughtTail);
    },
    recordDynamicRead: (localPath, scopeSummary = "tool_read") => {
      const clean = localPath.trim();
      if (!clean || seenDynamicReads.has(clean) || seenDynamicReads.size > 200) return;
      seenDynamicReads.add(clean);
      recordDynamicEgressRead(params.db, params, clean, scopeSummary);
    },
  };
}

/**
 * Masks tool output on cloud turns; if the turn began unshielded under Privacy Mode and a
 * dynamic tool read returns strong PII, lazily activates the reversible shield (and taints
 * the session via callback) before returning text to the cloud LLM.
 */
export function maskDynamicToolOutput(params: {
  egressCtx: ReturnType<typeof prepareTurnEgressContext>;
  privacyModeEnabled: boolean;
  outputText: string;
  onPrivacyTriggered?: () => void;
}): string {
  if (!params.outputText) return params.outputText;
  if (
    !params.egressCtx.shield &&
    !params.egressCtx.isLocalEndpoint &&
    params.privacyModeEnabled &&
    evaluatePrivacySignals({ texts: [params.outputText] }).isPrivate
  ) {
    params.onPrivacyTriggered?.();
    params.egressCtx.ensureShield();
  }
  return params.egressCtx.shield ? params.egressCtx.maskToolOutput(params.outputText) : params.outputText;
}

/**
 * Stateful reversible PII shield for lightweight direct loops (such as Loomi): supports
 * lazy activation mid-turn whenever a tool returns strong PII on a cloud model under Privacy Mode,
 * vetted local-tool arg unmasking, and dynamic stream unmasking.
 */
export function createDynamicToolPiiShield(params: {
  initialEnabled: boolean;
  privacyModeEnabled: boolean;
  isCloudModel: boolean;
  extraVettedToolNames?: ReadonlySet<string>;
}): {
  readonly shield: ReversiblePiiShield | null;
  maskMessages: (messages: Array<{ content: string; materials?: Array<{ text: string }> }>) => number;
  maskToolOutput: (rawOut: string) => string;
  unmaskArgsForTool: (toolName: string, args: Record<string, unknown>) => Record<string, unknown>;
  ensureShield: () => ReversiblePiiShield;
  pushStream: (chunk: string) => string;
  flushStream: () => string;
} {
  let shield: ReversiblePiiShield | null = params.initialEnabled ? createReversiblePiiShield() : null;
  let unmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null =
    shield?.createStreamUnmasker() ?? null;

  const ensureActive = (): ReversiblePiiShield => {
    if (!shield) {
      shield = createReversiblePiiShield();
      unmasker = shield.createStreamUnmasker();
    }
    return shield;
  };

  return {
    get shield() {
      return shield;
    },
    ensureShield() {
      return ensureActive();
    },
    maskMessages(messages) {
      if (!shield) return 0;
      let count = 0;
      for (const msg of messages) {
        if (typeof msg.content === "string" && msg.content) {
          const res = shield.mask(msg.content);
          msg.content = res.text;
          count += res.replacedCount;
        }
        if (Array.isArray(msg.materials)) {
          for (const mat of msg.materials) {
            if (typeof mat.text === "string" && mat.text) {
              const res = shield.mask(mat.text);
              mat.text = res.text;
              count += res.replacedCount;
            }
          }
        }
      }
      return count;
    },
    maskToolOutput(rawOut) {
      if (!rawOut) return rawOut;
      if (
        !shield &&
        params.privacyModeEnabled &&
        params.isCloudModel &&
        evaluatePrivacySignals({ texts: [rawOut] }).isPrivate
      ) {
        ensureActive();
      }
      return shield ? shield.mask(rawOut).text : rawOut;
    },
    unmaskArgsForTool(toolName, args) {
      if (!shield) return args;
      if (!isVettedLocalToolForPiiUnmask(toolName) && !params.extraVettedToolNames?.has(toolName)) {
        return args;
      }
      return unmaskToolArgsDeep(shield, args) as Record<string, unknown>;
    },
    pushStream(chunk) {
      return unmasker ? unmasker.push(chunk) : chunk;
    },
    flushStream() {
      return unmasker ? unmasker.flush() : "";
    },
  };
}
