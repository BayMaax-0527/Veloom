import { type ApiChatTurnMessage, formatTurnInboxItemsForModel } from "@veloom/acp-gateway";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import type { ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import {
  extractLegacySummaryFromBlocks,
  type MutableTimelineAccumulator,
  sanitizeBlocksForPersistence,
} from "@veloom/shared/Timeline.js";
import {
  type ApiProviderProfile,
  type PromptAttachment,
  type ProviderId,
  type StreamEvent,
  type TimelineBlock,
  type TurnInboxItem,
  USER_STEER_MESSAGE_BLOCK_ID,
} from "@veloom/shared/Types.js";
import { bindDocumentScopes, restoreChatImageAttachments } from "./ChatImageHistory.js";
import type { MessageInput } from "./Database.js";
import { assertMindMapBranches } from "./DocumentPromptCompiler.js";
import { buildPromptBlocks } from "./MainPromptBuilder.js";
import { type MainRuntime, sendEvent } from "./MainRuntime.js";
import { collectSessionAuthorizedPaths } from "./MainTurnHelpers.js";
import { assertProjectFileIdentities } from "./ProjectFileIdentity.js";
import { assertVerifiedQuoteAttachments } from "./SelectionQuoteHost.js";
import { apiPrompt } from "./SharedTurn.js";
import {
  collectAttachmentTexts,
  collectMatchedProtectedPaths,
  markSessionPrivacyTainted,
  resolveConfiguredPrivacyTarget,
} from "./TurnPrivacyRouter.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

export function mergeBoundDocumentScopes(
  target: Map<string, DocumentScope> | undefined,
  incoming: ReadonlyMap<string, DocumentScope>
): Map<string, DocumentScope> {
  const out = target ?? new Map<string, DocumentScope>();
  for (const [path, next] of incoming.entries()) {
    const prev = out.get(path);
    if (prev && prev.revision === next.revision) {
      out.set(path, {
        ...next,
        allowedNodeIds:
          prev.allowedNodeIds && next.allowedNodeIds
            ? [...new Set([...prev.allowedNodeIds, ...next.allowedNodeIds])]
            : undefined,
        imageRevisions:
          prev.imageRevisions || next.imageRevisions
            ? { ...prev.imageRevisions, ...next.imageRevisions }
            : undefined,
      });
    } else {
      out.set(path, next);
    }
  }
  return out;
}

export async function shouldInterruptSteerForPrivacyTarget(params: {
  rt: MainRuntime;
  currentProviderId: ProviderId;
  currentModelId?: string | null;
}): Promise<boolean> {
  if (!isPrivacyModeEnabled(params.rt.cachedPreferences)) return false;
  const profiles = (await params.rt.configStore?.listApiProfiles?.().catch(() => [])) ?? [];
  const acpProviders = await import("./MainIpcCliAgents.js")
    .then((m) => m.detectDesktopAcpProviders(params.rt, { onlyInstalledOrAdded: true }))
    .catch(() => []);
  const configured = resolveConfiguredPrivacyTarget({
    prefs: params.rt.cachedPreferences,
    scope: "chat",
    profiles,
    acpProviders,
  });
  if (configured.unavailableError) return true;
  if (!configured.configured || !configured.target) return false;
  const sameProvider = configured.target.providerId === params.currentProviderId;
  const sameModel =
    !configured.target.modelId ||
    !params.currentModelId ||
    configured.target.modelId === params.currentModelId;
  return !(sameProvider && sameModel);
}

export interface DirectSteerEgressBridge {
  readonly shield: ReversiblePiiShield | null;
  readonly isLocalEndpoint: boolean;
  ensureShield: () => ReversiblePiiShield | null;
  maskMessages: (messages: Array<{ content: string; materials?: Array<{ text: string }> }>) => number;
  flushAll?: (onText?: (chunk: string) => void, onThought?: (chunk: string) => void) => void;
}

export interface DirectSteerPersistenceContext {
  rt: MainRuntime;
  sessionId: string;
  projectId: string;
  projectRoot: string;
  providerId: ProviderId;
  modelId: string | undefined;
  profile?: ApiProviderProfile;
  loomReferenceEnabled: boolean;
  brief: boolean;
  retryMessages?: MessageInput[];
  signal: AbortSignal;
  blockAccumulator: MutableTimelineAccumulator;
  handoffNotice?: TimelineBlock;
  consumeHandoffNotice: () => void;
  imageAccess: Parameters<typeof restoreChatImageAttachments>[1];
  resolveMentions: (
    attachments: PromptAttachment[],
    isRetry: boolean,
    strict?: boolean
  ) => Promise<PromptAttachment[]>;
  sessionAuthorizedPaths: Set<string>;
  documentScopes?: Map<string, DocumentScope>;
  blockRawCloudImages?: boolean;
  supplement?: (attachments: readonly PromptAttachment[]) => Promise<string>;
  onUserMessageSaved: (messageId: string) => void;
  checkpointRecorder?: { setAnchorMessageId?: (id: string | null) => void } | null;
  egressCtx?: DirectSteerEgressBridge;
}

export function buildUserSteerMarkerBlocks(): TimelineBlock[] {
  return [
    {
      id: USER_STEER_MESSAGE_BLOCK_ID,
      type: "notice",
      severity: "info",
      title: "steer",
    },
  ];
}

export function createDirectSteerHandlers(ctx: DirectSteerPersistenceContext): {
  onInboxClaimed: (items: readonly TurnInboxItem[]) => void;
  resolveInboxItemsForModel: (items: readonly TurnInboxItem[]) => Promise<ApiChatTurnMessage | null>;
} {
  let handoffNoticeConsumed = false;
  const persistedSteerIds = new Set<string>();
  const resolvedAttachmentsByItemId = new Map<string, PromptAttachment[]>();

  const onInboxClaimed = (items: readonly TurnInboxItem[]) => {
    const userSteers = items.filter((item) => item.kind === "steer" && !persistedSteerIds.has(item.id));
    if (userSteers.length === 0) return;
    for (const item of userSteers) persistedSteerIds.add(item.id);

    if (ctx.brief) {
      sendEvent(ctx.rt, {
        type: "turn_stage",
        sessionId: ctx.sessionId,
        stage: "waiting_response",
        label: "正在结合你的补充继续回复…",
      });
      return;
    }

    let existingSession: ReturnType<MainRuntime["db"]["getSession"]> = null;
    try {
      existingSession = ctx.rt.db?.getSession?.(ctx.sessionId) ?? null;
    } catch {
      existingSession = null;
    }
    if (!existingSession || existingSession.archived) return;

    // Flush any buffered PII unmasker tokens before splitting/persisting the pre-steer assistant message.
    ctx.egressCtx?.flushAll?.(
      (chunk) => {
        if (!chunk) return;
        const ev: StreamEvent = { type: "text_delta", sessionId: ctx.sessionId, text: chunk };
        ctx.blockAccumulator.apply(ev);
        sendEvent(ctx.rt, ev);
      },
      (chunk) => {
        if (!chunk) return;
        const ev: StreamEvent = { type: "thought_delta", sessionId: ctx.sessionId, text: chunk };
        ctx.blockAccumulator.apply(ev);
        sendEvent(ctx.rt, ev);
      }
    );

    const rawPreBlocks = ctx.blockAccumulator.getBlocks();
    const sanitizedPreBlocks = sanitizeBlocksForPersistence(rawPreBlocks);
    const attachedNotice = !handoffNoticeConsumed && ctx.handoffNotice ? ctx.handoffNotice : undefined;
    const preBlocks = attachedNotice ? [attachedNotice, ...sanitizedPreBlocks] : sanitizedPreBlocks;
    let preAssistant: MessageInput | undefined;
    if (preBlocks.length > 0) {
      const summary = extractLegacySummaryFromBlocks(preBlocks);
      preAssistant = {
        sessionId: ctx.sessionId,
        role: "assistant",
        content: summary.content || "",
        thought: summary.thought,
        toolCalls: summary.toolCalls,
        blocks: preBlocks,
        providerId: ctx.providerId,
      };
      if (attachedNotice) {
        handoffNoticeConsumed = true;
        ctx.consumeHandoffNotice();
      }
      ctx.blockAccumulator.reset();
    }

    const combinedText = userSteers
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join("\n\n");
    const combinedAttachments = userSteers.flatMap(
      (item) => resolvedAttachmentsByItemId.get(item.id) ?? item.attachments ?? []
    );
    for (const item of userSteers) resolvedAttachmentsByItemId.delete(item.id);
    const steerUser: MessageInput = {
      sessionId: ctx.sessionId,
      role: "user",
      content: combinedText,
      attachments: combinedAttachments.length > 0 ? combinedAttachments : undefined,
      blocks: buildUserSteerMarkerBlocks(),
      providerId: ctx.providerId,
    };
    // A retry still owns a reversible snapshot of the original turn. Buffer
    // its intermediate messages until the replacement commits successfully.
    if (ctx.retryMessages) {
      if (preAssistant) ctx.retryMessages.push(preAssistant);
      ctx.retryMessages.push(steerUser);
    } else {
      const savedPreAssistant = preAssistant && ctx.rt.db.addMessage(preAssistant);
      const savedSteerUser = ctx.rt.db.addMessage(steerUser);
      ctx.checkpointRecorder?.setAnchorMessageId?.(savedSteerUser.id);
      ctx.onUserMessageSaved(savedSteerUser.id);
      if (ctx.loomReferenceEnabled) {
        ctx.rt.loomCore?.conversationSaved?.(ctx.sessionId, savedSteerUser.id);
      }

      sendEvent(ctx.rt, {
        type: "turn_steer_committed",
        sessionId: ctx.sessionId,
        ...(savedPreAssistant ? { assistantMessage: savedPreAssistant } : {}),
        userMessage: savedSteerUser,
        providerId: ctx.providerId,
        startedAt: Date.now(),
      });
    }
    sendEvent(ctx.rt, {
      type: "turn_stage",
      sessionId: ctx.sessionId,
      stage: "waiting_response",
      label: "正在结合你的补充继续回复…",
    });
  };

  const interruptForPrivacyReroute = (): null => {
    ctx.rt.steerInterruptSessions?.add(ctx.sessionId);
    ctx.rt.activeTurns.get(ctx.sessionId)?.abort(new Error("steer_interrupt"));
    return null;
  };

  const resolveInboxItemsForModel = async (
    items: readonly TurnInboxItem[]
  ): Promise<ApiChatTurnMessage | null> => {
    const rawAttachments = items.flatMap((item) => item.attachments ?? []);
    const formattedSteerText = formatTurnInboxItemsForModel(items);
    const privacyEnabled = isPrivacyModeEnabled(ctx.rt.cachedPreferences);
    const isExternalEndpoint = !ctx.egressCtx?.isLocalEndpoint;

    if (rawAttachments.length === 0) {
      const steerTriggeredPrivacy =
        privacyEnabled && evaluatePrivacySignals({ texts: [formattedSteerText] }).isPrivate;
      if (steerTriggeredPrivacy) {
        markSessionPrivacyTainted(ctx.rt, ctx.sessionId);
        if (
          !ctx.brief &&
          !ctx.retryMessages &&
          (await shouldInterruptSteerForPrivacyTarget({
            rt: ctx.rt,
            currentProviderId: ctx.providerId,
            currentModelId: ctx.modelId,
          }))
        ) {
          return interruptForPrivacyReroute();
        }
      }
      const activeShield =
        ctx.egressCtx?.shield ?? (steerTriggeredPrivacy ? (ctx.egressCtx?.ensureShield() ?? null) : null);
      if (!activeShield) return null;
      return {
        role: "user",
        content: activeShield.mask(formattedSteerText).text,
      };
    }

    await assertProjectFileIdentities(rawAttachments, ctx.imageAccess);
    await assertMindMapBranches(rawAttachments, ctx.imageAccess);
    assertVerifiedQuoteAttachments(
      {
        chatDb: ctx.rt.db,
        loomDb: ctx.rt.loomCore?.loomDb,
        activeSessionId: ctx.sessionId,
        externalModel: false,
      },
      rawAttachments
    );

    const perItemSafeAttachments: PromptAttachment[] = [];
    for (const item of items) {
      const itemRaw = item.attachments ?? [];
      if (itemRaw.length === 0) continue;
      const itemResolved = await ctx.resolveMentions(
        await restoreChatImageAttachments(itemRaw, ctx.imageAccess),
        false,
        true
      );
      resolvedAttachmentsByItemId.set(item.id, itemResolved);
      perItemSafeAttachments.push(...itemResolved);
    }
    const safeAttachments = perItemSafeAttachments;

    const boundScopes = await bindDocumentScopes(safeAttachments, ctx.imageAccess, []);
    const mergedScopes = mergeBoundDocumentScopes(ctx.documentScopes, boundScopes);
    const newlyAuthorized = collectSessionAuthorizedPaths(
      ctx.rt,
      safeAttachments,
      [],
      () => undefined,
      mergedScopes
    );
    for (const authorizedPath of newlyAuthorized) {
      ctx.sessionAuthorizedPaths.add(authorizedPath);
    }

    const hasLocalOnly = privacyEnabled
      ? await hasLocalOnlyTurnMaterial(ctx.rt, ctx.projectId, safeAttachments)
      : false;
    const newAttachPaths = safeAttachments.map((a) => a.path ?? "").filter(Boolean);
    const promptBlocks = await buildPromptBlocks(ctx.rt, {
      text: [await ctx.supplement?.(safeAttachments), formattedSteerText].filter(Boolean).join("\n\n"),
      attachments: safeAttachments,
      projectRoot: ctx.projectRoot,
      projectId: ctx.projectId,
      model: ctx.modelId,
      signal: ctx.signal,
      authorizedLocalPaths: ctx.sessionAuthorizedPaths,
    });
    const compiledMsg = apiPrompt(promptBlocks);
    const compiledTexts = [
      formattedSteerText,
      ...collectAttachmentTexts(safeAttachments),
      compiledMsg.content,
      ...(compiledMsg.materials?.map((m) => m.text) ?? []),
    ];
    const matchedProtected = collectMatchedProtectedPaths(
      newAttachPaths,
      ctx.imageAccess.protectedFilePatterns
    );
    const steerTriggeredPrivacy =
      privacyEnabled &&
      (hasLocalOnly ||
        evaluatePrivacySignals({
          texts: compiledTexts,
          matchedProtectedPaths: matchedProtected,
        }).isPrivate);
    if (steerTriggeredPrivacy) {
      markSessionPrivacyTainted(ctx.rt, ctx.sessionId);
      if (
        !ctx.brief &&
        !ctx.retryMessages &&
        (await shouldInterruptSteerForPrivacyTarget({
          rt: ctx.rt,
          currentProviderId: ctx.providerId,
          currentModelId: ctx.modelId,
        }))
      ) {
        for (const item of items) resolvedAttachmentsByItemId.delete(item.id);
        return interruptForPrivacyReroute();
      }
    }
    if (privacyEnabled && isExternalEndpoint) {
      assertVerifiedQuoteAttachments(
        {
          chatDb: ctx.rt.db,
          loomDb: ctx.rt.loomCore?.loomDb,
          activeSessionId: ctx.sessionId,
          externalModel: true,
        },
        rawAttachments
      );
    }
    const activeShield =
      ctx.egressCtx?.shield ?? (steerTriggeredPrivacy ? (ctx.egressCtx?.ensureShield() ?? null) : null);
    if ((ctx.blockRawCloudImages || hasLocalOnly || Boolean(activeShield)) && isExternalEndpoint) {
      if (compiledMsg.images?.length) {
        const strippedImages = compiledMsg.images.length;
        compiledMsg.images = undefined;
        compiledMsg.content = [
          compiledMsg.content,
          `[隐私保护：已拦截 ${strippedImages} 张未脱敏原图发往云端模型，请使用本机隐私模型或先在看图器中手动打码]`,
        ]
          .filter(Boolean)
          .join("\n\n");
      }
    }
    if (activeShield) {
      ctx.egressCtx?.maskMessages([compiledMsg]);
    }
    return compiledMsg;
  };

  return { onInboxClaimed, resolveInboxItemsForModel };
}
