import { extractApiProfileId, isApiProviderId } from "@veloom/acp-gateway";
import {
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedApiProfile,
  isBlockedCliProviderId,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import type {
  ApiProviderProfile,
  MessageRecord,
  ModelRetryExecuteRequest,
  ModelRetryExecuteResult,
  ModelRetryPreviewRequest,
  ModelRetryPreviewResult,
  ProviderId,
  SessionRecord,
} from "@veloom/shared/Types.js";
import type { IpcMainInvokeEvent } from "electron";
import { scopedHistory } from "./ConversationHistory.js";
import { ownsLoomFrame } from "./CoreLoomIpc.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { type MainRuntime, markAppWritten, sendEvent } from "./MainRuntime.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { isRuntimeQuiescing, isSessionTearingDown } from "./MainTurnHelpers.js";
import { rewindSessionFilesToMessage } from "./TurnCheckpointService.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

const inFlightModelRetries = new Map<string, Promise<ModelRetryExecuteResult>>();
const inFlightInPlaceSessions = new Set<string>();

function isLocalApiEndpoint(baseUrl?: string | null): boolean {
  const raw = baseUrl?.trim();
  if (!raw) return false;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
      return true;
    }
    if (/^10\.\d+\.\d+\.\d+$/.test(host) || /^192\.168\.\d+\.\d+$/.test(host)) return true;
    const m172 = /^172\.(\d+)\.\d+\.\d+$/.exec(host);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    return false;
  } catch {
    return false;
  }
}

function findAnchorUserMessage(
  messages: MessageRecord[],
  messageId: string
): { userIdx: number; userMsg: MessageRecord } | null {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return null;
  if (messages[idx]?.role === "user") {
    return { userIdx: idx, userMsg: messages[idx]! };
  }
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      return { userIdx: i, userMsg: messages[i]! };
    }
  }
  return null;
}

function buildEmptyPreviewError(error: string): ModelRetryPreviewResult {
  return {
    ok: false,
    error,
    historyMessageCount: 0,
    attachmentCount: 0,
    imageAttachmentCount: 0,
    hasLocalOnlyMaterial: false,
    subsequentTurnsCount: 0,
    sourceProviderLabel: "",
    sourceModelId: null,
    targetProviderLabel: "",
    targetModelId: null,
    targetKind: "api",
    disclosureWarnings: [],
  };
}

function formatEndpointOrigin(baseUrl?: string | null): string {
  const raw = baseUrl?.trim();
  if (!raw) return "";
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return parsed.origin.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

async function resolveProviderMeta(
  rt: MainRuntime,
  providerId: ProviderId,
  requestedModelId: string | null | undefined,
  apiProfiles: ApiProviderProfile[]
): Promise<{
  ok: boolean;
  error?: string;
  kind: "api" | "acp";
  label: string;
  modelId: string | null;
  baseUrl?: string | null;
  localEndpoint: boolean;
  ready: boolean;
}> {
  if (isBlockedCliProviderId(providerId) || isBlockedModelId(requestedModelId)) {
    return {
      ok: false,
      error: BLOCKED_CLAUDE_POLICY_REASON,
      kind: isApiProviderId(providerId) ? "api" : "acp",
      label: providerId,
      modelId: requestedModelId ?? null,
      localEndpoint: false,
      ready: false,
    };
  }

  if (isApiProviderId(providerId)) {
    const profileId = extractApiProfileId(providerId);
    const profile = apiProfiles.find((p) => p.id === profileId && p.enabled) ?? null;
    if (!profile) {
      return {
        ok: false,
        error: "目标 API 模型配置不存在或未启用，请先在设置中检查。",
        kind: "api",
        label: providerId,
        modelId: requestedModelId ?? null,
        localEndpoint: false,
        ready: false,
      };
    }
    if (isBlockedApiProfile(profile)) {
      return {
        ok: false,
        error: BLOCKED_CLAUDE_POLICY_REASON,
        kind: "api",
        label: profile.name,
        modelId: requestedModelId ?? profile.defaultModel ?? null,
        baseUrl: profile.baseUrl,
        localEndpoint: isLocalApiEndpoint(profile.baseUrl),
        ready: false,
      };
    }
    if (profile.credentialsUnavailable) {
      return {
        ok: false,
        error: `目标模型「${profile.name}」的 API 凭据不可用，请先在设置中重新保存密钥。`,
        kind: "api",
        label: profile.name,
        modelId: requestedModelId ?? profile.defaultModel ?? null,
        baseUrl: profile.baseUrl,
        localEndpoint: isLocalApiEndpoint(profile.baseUrl),
        ready: false,
      };
    }
    const effectiveModel = requestedModelId?.trim() || profile.defaultModel || profile.models[0] || null;
    if (!effectiveModel) {
      return {
        ok: false,
        error: `目标 API 配置「${profile.name}」尚未设置默认模型。`,
        kind: "api",
        label: profile.name,
        modelId: null,
        baseUrl: profile.baseUrl,
        localEndpoint: isLocalApiEndpoint(profile.baseUrl),
        ready: false,
      };
    }
    if (isBlockedModelId(effectiveModel)) {
      return {
        ok: false,
        error: BLOCKED_CLAUDE_POLICY_REASON,
        kind: "api",
        label: profile.name,
        modelId: effectiveModel,
        baseUrl: profile.baseUrl,
        localEndpoint: isLocalApiEndpoint(profile.baseUrl),
        ready: false,
      };
    }
    return {
      ok: true,
      kind: "api",
      label: profile.name,
      modelId: effectiveModel,
      baseUrl: profile.baseUrl,
      localEndpoint: isLocalApiEndpoint(profile.baseUrl),
      ready: true,
    };
  }

  const acpProviders = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: true,
    includeAuthStatus: true,
  }).catch(() => []);
  const acp = acpProviders.find((p) => p.id === providerId);
  if (!acp || !acp.ready) {
    return {
      ok: false,
      error: `目标本机 CLI 引擎「${acp?.label ?? providerId}」当前未就绪或未登录。`,
      kind: "acp",
      label: acp?.label ?? providerId,
      modelId: requestedModelId ?? null,
      localEndpoint: false,
      ready: false,
    };
  }
  return {
    ok: true,
    kind: "acp",
    label: acp.label,
    modelId: requestedModelId?.trim() || null,
    localEndpoint: false,
    ready: true,
  };
}

export async function previewModelSwitchRetry(
  rt: MainRuntime,
  req: ModelRetryPreviewRequest
): Promise<ModelRetryPreviewResult> {
  if (isBlockedCliProviderId(req.target.providerId) || isBlockedModelId(req.target.modelId)) {
    return buildEmptyPreviewError(BLOCKED_CLAUDE_POLICY_REASON);
  }
  const session = rt.db.getSession(req.sessionId);
  if (!session) return buildEmptyPreviewError("原会话不存在");
  const messages = rt.db.listMessages(req.sessionId);
  const anchor = findAnchorUserMessage(messages, req.messageId);
  if (!anchor) return buildEmptyPreviewError("找不到对应的用户提问，无法换模型重答");

  // A failed question is eligible only when it is the question being retried.
  const prefix = [
    ...scopedHistory(messages.slice(0, anchor.userIdx), rt.db.historyScope?.(session.id)),
    anchor.userMsg,
  ];
  const subsequentTurnsCount = messages.slice(anchor.userIdx + 1).filter((m) => m.role === "user").length;
  let attachmentCount = 0;
  let imageAttachmentCount = 0;
  for (const msg of prefix) {
    const atts = msg.attachments ?? [];
    attachmentCount += atts.length;
    imageAttachmentCount += atts.filter((a) => a.kind === "image").length;
  }

  const prefixAttachments = prefix.flatMap((msg) => msg.attachments ?? []);
  const hasLocalOnlyMaterial = await hasLocalOnlyTurnMaterial(rt, session.projectId, prefixAttachments);

  const apiProfiles = await rt.configStore.listApiProfiles().catch(() => []);
  const targetMeta = await resolveProviderMeta(rt, req.target.providerId, req.target.modelId, apiProfiles);
  if (!targetMeta.ok) {
    return {
      ...buildEmptyPreviewError(targetMeta.error ?? "目标模型不可用"),
      anchorUserMessageId: anchor.userMsg.id,
      historyMessageCount: prefix.length,
      attachmentCount,
      imageAttachmentCount,
      hasLocalOnlyMaterial,
      subsequentTurnsCount,
      targetProviderLabel: targetMeta.label,
      targetModelId: targetMeta.modelId,
      targetKind: targetMeta.kind,
    };
  }

  const sourceMeta = await resolveProviderMeta(rt, session.providerId, session.modelId, apiProfiles);
  const sourceProviderLabel = sourceMeta.label || session.providerId;
  const sourceModelId = session.modelId ?? sourceMeta.modelId;

  const anchorImageCount = (anchor.userMsg.attachments ?? []).filter((a) => a.kind === "image").length;
  const historicalImageCount = Math.max(0, imageAttachmentCount - anchorImageCount);
  let capabilityError: string | undefined;
  if (anchorImageCount > 0 && targetMeta.modelId && modelSupportsVision(targetMeta.modelId) === false) {
    capabilityError = `当前重答提问包含 ${anchorImageCount} 张图片，但目标模型（${targetMeta.modelId}）不支持识图，无法换用该模型重答。`;
  }

  const disclosureWarnings: string[] = [];
  if (historicalImageCount > 0 && targetMeta.modelId && modelSupportsVision(targetMeta.modelId) === false) {
    disclosureWarnings.push(
      `较早历史包含 ${historicalImageCount} 张图片，目标模型（${targetMeta.modelId}）不支持识图；交接历史时将默认省略历史图片。`
    );
  }
  if (sourceMeta.kind === "api" && sourceMeta.localEndpoint && !targetMeta.localEndpoint) {
    disclosureWarnings.push(
      `将从本机模型切换到云端服务「${targetMeta.label}」，前 ${prefix.length} 条消息${attachmentCount > 0 ? `与 ${attachmentCount} 个附件` : ""}将发送至该云端端点。`
    );
  } else if (sourceMeta.kind === "api" && targetMeta.kind === "acp") {
    disclosureWarnings.push(
      `目标「${targetMeta.label}」为本机 CLI (ACP) 引擎，拥有本机进程与工作区执行权限，权限边界高于纯 API 通道。`
    );
  } else if (sourceMeta.kind === "acp" && targetMeta.kind === "api") {
    disclosureWarnings.push(
      `将从本机 CLI 切换到直连 API「${targetMeta.label}」，原 CLI 会话内部状态不会继承，仅携带前 ${prefix.length} 条可见消息。`
    );
  } else if (
    sourceMeta.kind === "acp" &&
    targetMeta.kind === "acp" &&
    session.providerId !== req.target.providerId
  ) {
    disclosureWarnings.push(
      `将从本机 CLI「${sourceProviderLabel}」切换到另一 CLI 引擎「${targetMeta.label}」，原会话内部状态不会继承，前 ${prefix.length} 条可见消息将交由新引擎处理。`
    );
  } else if (
    sourceMeta.kind === "api" &&
    targetMeta.kind === "api" &&
    (session.providerId !== req.target.providerId ||
      formatEndpointOrigin(sourceMeta.baseUrl) !== formatEndpointOrigin(targetMeta.baseUrl))
  ) {
    disclosureWarnings.push(
      `目标模型服务商已变化，前 ${prefix.length} 条对话历史${attachmentCount > 0 ? `及 ${attachmentCount} 个附件` : ""}将发送给「${targetMeta.label}」。`
    );
  }

  if (hasLocalOnlyMaterial && !targetMeta.localEndpoint) {
    disclosureWarnings.push(
      "当前项目标记为「仅本机资料」，换用外部模型重答前请核对历史消息与附件不包含禁止外传的敏感内容。"
    );
  }

  if (req.mode === "in_place" && subsequentTurnsCount > 0) {
    disclosureWarnings.push(
      `该提问之后还有 ${subsequentTurnsCount} 轮历史对话；系统会在替换前自动将完整原对话备份为独立分支，仅在新回复成功后更新当前会话。`
    );
  }

  return {
    ok: !capabilityError,
    ...(capabilityError ? { error: capabilityError, capabilityError } : {}),
    anchorUserMessageId: anchor.userMsg.id,
    historyMessageCount: prefix.length,
    attachmentCount,
    imageAttachmentCount,
    hasLocalOnlyMaterial,
    subsequentTurnsCount,
    sourceProviderLabel,
    sourceModelId,
    targetProviderLabel: targetMeta.label,
    targetModelId: targetMeta.modelId,
    targetKind: targetMeta.kind,
    disclosureWarnings,
  };
}

export async function executeModelSwitchRetry(
  rt: MainRuntime,
  event: IpcMainInvokeEvent | null,
  req: ModelRetryExecuteRequest
): Promise<ModelRetryExecuteResult> {
  const dedupeKey = [
    req.sessionId,
    req.messageId,
    req.mode,
    req.target.providerId,
    req.target.modelId ?? "",
  ].join("|");
  if (inFlightModelRetries.has(dedupeKey)) {
    return { ok: true, deduplicated: true };
  }
  if (req.mode === "in_place") {
    if (rt.activeTurns.has(req.sessionId)) {
      return { ok: false, error: "当前对话正在生成" };
    }
    if (inFlightInPlaceSessions.has(req.sessionId)) {
      return { ok: false, error: "当前会话已有正在进行的重答请求，请等待完成后再试。" };
    }
    inFlightInPlaceSessions.add(req.sessionId);
  }

  const runPromise = (async (): Promise<ModelRetryExecuteResult> => {
    const preview = await previewModelSwitchRetry(rt, {
      sessionId: req.sessionId,
      messageId: req.messageId,
      target: req.target,
      mode: req.mode,
    });
    if (!preview.ok) {
      return {
        ok: false,
        error: preview.capabilityError || preview.error || "目标模型不可用",
      };
    }
    if (preview.hasLocalOnlyMaterial && preview.disclosureWarnings.length > 0 && !req.confirmedDisclosure) {
      return {
        ok: false,
        error: "当前项目包含仅本机资料，请先在确认面板中核对并确认外发范围。",
      };
    }

    const messages = rt.db.listMessages(req.sessionId);
    const anchor = findAnchorUserMessage(messages, req.messageId);
    if (!anchor) return { ok: false, error: "找不到对应的用户提问，无法换模型重答" };

    const anchorText = anchor.userMsg.content;
    const anchorAttachments = rt.db.getMessageAttachmentsForPrompt(anchor.userMsg);
    const hasLoomNote = anchorAttachments.some((a) => a.kind === "loom_note");
    const hasLibraryNote = anchorAttachments.some((a) => a.kind === "loom_note" && a.library);
    if (hasLoomNote && event && !ownsLoomFrame(rt, event)) {
      return { ok: false, error: "请从主窗口操作脉络资料" };
    }
    if (!anchorText.trim() && anchorAttachments.length === 0) {
      return { ok: false, error: "消息内容不能为空" };
    }

    let retryExpected = req.expected;
    if (!retryExpected && hasLoomNote && !hasLibraryNote) {
      const sess = rt.db.getSession(req.sessionId);
      const state = await rt.loomCore?.overview?.().catch(() => undefined);
      if (sess && state) {
        retryExpected = {
          projectId: sess.projectId,
          providerId: req.target.providerId,
          modelId: preview.targetModelId,
          scopeRevision: state.options.revision,
          ...(state.options.chatInstances?.[req.target.providerId]
            ? { instanceId: state.options.chatInstances[req.target.providerId] }
            : {}),
        };
      }
    }

    // Re-read & validate snapshot after async preview/overview lookups so concurrent mutations fail fast
    // before forking a branch or spending LLM tokens.
    const latestMessages = rt.db.listMessages(req.sessionId);
    if (req.mode === "in_place") {
      if (rt.activeTurns.has(req.sessionId)) {
        return { ok: false, error: "当前对话正在生成" };
      }
      if (
        latestMessages.length !== messages.length ||
        latestMessages.some((m, i) => m.id !== messages[i]?.id) ||
        latestMessages[anchor.userIdx]?.id !== anchor.userMsg.id
      ) {
        return { ok: false, error: "对话已更新，请重新选择要重试的消息" };
      }
    } else if (
      latestMessages.length <= anchor.userIdx ||
      latestMessages[anchor.userIdx]?.id !== anchor.userMsg.id ||
      latestMessages[anchor.userIdx]?.content !== anchorText
    ) {
      return { ok: false, error: "对话已更新，请重新选择要重试的消息" };
    }

    const sourceSess = rt.db.getSession(req.sessionId);
    const sameProvider = sourceSess?.providerId === req.target.providerId;
    const normalizedTarget = {
      providerId: req.target.providerId,
      modelId: preview.targetModelId,
      thoughtLevel:
        req.target.thoughtLevel !== undefined
          ? req.target.thoughtLevel
          : sameProvider
            ? (sourceSess?.thoughtLevel ?? null)
            : null,
      modeId:
        req.target.modeId !== undefined
          ? req.target.modeId
          : sameProvider
            ? (sourceSess?.modeId ?? null)
            : null,
    };

    if (req.mode === "new_branch") {
      const targetLabel = preview.targetModelId
        ? `${preview.targetProviderLabel} · ${preview.targetModelId}`
        : preview.targetProviderLabel;
      const forked = rt.db.forkSessionForModelRetry({
        sessionId: req.sessionId,
        messageId: anchor.userMsg.id,
        target: normalizedTarget,
        targetLabel,
      });
      let turnStarted = false;
      const forkedMessages = rt.db.listMessages(forked.session.id);
      const forkedAnchorIdx = forkedMessages.findIndex((m) => m.id === forked.anchorUserMessageId);
      const turnRes = await executeChatTurn(
        rt,
        forked.session.id,
        anchorText,
        anchorAttachments,
        {
          messages: forkedMessages,
          fromIndex: forkedAnchorIdx >= 0 ? forkedAnchorIdx : forkedMessages.length - 1,
          appendToExistingAnchor: true,
          onTurnStarted: () => {
            turnStarted = true;
            sendEvent(rt, {
              type: "session_updated",
              sessionId: forked.session.id,
              session: rt.db.getSession(forked.session.id) ?? forked.session,
            });
          },
        },
        retryExpected,
        req.webSearch,
        req.access
      );
      if (!turnStarted && !turnRes.ok) {
        rt.db.deleteSession(forked.session.id);
        return {
          ok: false,
          ...(turnRes.error ? { error: turnRes.error } : {}),
          mode: "new_branch",
          originalSessionId: req.sessionId,
          originalUserMessageId: forked.originalUserMessageId,
        };
      }
      return {
        ok: turnRes.ok,
        ...(turnRes.error ? { error: turnRes.error } : {}),
        mode: "new_branch",
        session: rt.db.getSession(forked.session.id) ?? forked.session,
        anchorUserMessageId: forked.anchorUserMessageId,
        originalSessionId: req.sessionId,
        originalUserMessageId: forked.originalUserMessageId,
      };
    }

    if (
      rt.isQuitting ||
      isRuntimeQuiescing(rt) ||
      isSessionTearingDown(rt, req.sessionId) ||
      rt.activeTurns.has(req.sessionId)
    ) {
      return { ok: false, error: "当前会话暂不可执行重试" };
    }
    if (hasLibraryNote && !retryExpected) {
      return { ok: false, error: "历史消息没有保留原文档的接收授权，请在输入框中重新选择脉络资料。" };
    }
    const currentSess = rt.db.getSession(req.sessionId);
    if (!currentSess || currentSess.archived) {
      return { ok: false, error: "原会话不存在或已归档" };
    }
    const currentProj = rt.db
      .listProjects({ includeHidden: true })
      .find((p) => p.id === currentSess.projectId);
    if (!currentProj) {
      return { ok: false, error: "关联项目不存在" };
    }

    let rewindResult:
      | { restored: string[]; trashed: string[]; skipped: Array<{ filePath: string; reason: string }> }
      | undefined;
    let backupSession: SessionRecord | null = null;
    const turnRes = await executeChatTurn(
      rt,
      req.sessionId,
      anchorText,
      anchorAttachments,
      {
        messages: latestMessages,
        fromIndex: anchor.userIdx,
        targetOverride: normalizedTarget,
        beforeTurnExecution: req.rewindWorkspaceFiles
          ? async () => {
              if (!rt.dataDir || typeof rt.db?.getRawDatabase !== "function") return;
              rewindResult = await rewindSessionFilesToMessage({
                db: rt.db.getRawDatabase(),
                dataDir: rt.dataDir,
                sessionId: req.sessionId,
                anchorMessageId: anchor.userMsg.id,
                projectRoot: currentProj.path ?? null,
              }).catch(() => undefined);
              if (rewindResult) {
                for (const fp of [...rewindResult.restored, ...rewindResult.trashed]) {
                  markAppWritten(rt, fp);
                }
              }
            }
          : undefined,
        onBackupSessionCreated: (backup) => {
          backupSession = backup;
          sendEvent(rt, { type: "session_updated", sessionId: backup.id, session: backup });
        },
      },
      retryExpected,
      req.webSearch,
      req.access
    );
    return {
      ok: turnRes.ok,
      ...(turnRes.error ? { error: turnRes.error } : {}),
      mode: "in_place",
      session: rt.db.getSession(req.sessionId) ?? undefined,
      originalSessionId: req.sessionId,
      originalUserMessageId: anchor.userMsg.id,
      backupSessionCreated: Boolean(backupSession),
      ...(rewindResult ? { rewindResult } : {}),
    };
  })().finally(() => {
    inFlightModelRetries.delete(dedupeKey);
    if (req.mode === "in_place") {
      inFlightInPlaceSessions.delete(req.sessionId);
    }
  });

  inFlightModelRetries.set(dedupeKey, runPromise);
  return runPromise;
}

export async function rewindSessionWorkspaceFiles(
  rt: MainRuntime,
  params: { sessionId: string; messageId: string }
): Promise<{
  ok: boolean;
  error?: string;
  restored: string[];
  trashed: string[];
  skipped: Array<{ filePath: string; reason: string }>;
}> {
  if (rt.activeTurns.has(params.sessionId)) {
    return {
      ok: false,
      error: "当前对话正在生成，暂不可回退工作区文件。",
      restored: [],
      trashed: [],
      skipped: [],
    };
  }
  const sess = rt.db.getSession(params.sessionId);
  if (!sess) {
    return { ok: false, error: "会话不存在", restored: [], trashed: [], skipped: [] };
  }
  if (!rt.dataDir || typeof rt.db?.getRawDatabase !== "function") {
    return { ok: false, error: "当前环境不支持文件快照回退。", restored: [], trashed: [], skipped: [] };
  }
  const messages = rt.db.listMessages(params.sessionId);
  const anchor = findAnchorUserMessage(messages, params.messageId);
  if (!anchor) {
    return {
      ok: false,
      error: "找不到对应的用户提问，无法回退工作区文件。",
      restored: [],
      trashed: [],
      skipped: [],
    };
  }
  const proj = rt.db.listProjects({ includeHidden: true }).find((p) => p.id === sess.projectId);
  const res = await rewindSessionFilesToMessage({
    db: rt.db.getRawDatabase(),
    dataDir: rt.dataDir,
    sessionId: params.sessionId,
    anchorMessageId: anchor.userMsg.id,
    projectRoot: proj?.path ?? null,
  });
  for (const fp of [...res.restored, ...res.trashed]) {
    markAppWritten(rt, fp);
  }
  return { ok: true, ...res };
}
