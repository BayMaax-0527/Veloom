import { type ApiChatTurnMessage, formatTurnInboxItemsForModel } from "@veloom/acp-gateway";
import {
  extractLegacySummaryFromBlocks,
  type MutableTimelineAccumulator,
  sanitizeBlocksForPersistence,
} from "@veloom/shared/Timeline.js";
import {
  type PromptAttachment,
  type ProviderId,
  type TimelineBlock,
  type TurnInboxItem,
  USER_STEER_MESSAGE_BLOCK_ID,
} from "@veloom/shared/Types.js";
import { restoreChatImageAttachments } from "./ChatImageHistory.js";
import type { MessageInput } from "./Database.js";
import { assertMindMapBranches } from "./DocumentPromptCompiler.js";
import { buildPromptBlocks } from "./MainPromptBuilder.js";
import { type MainRuntime, sendEvent } from "./MainRuntime.js";
import { assertProjectFileIdentities } from "./ProjectFileIdentity.js";
import { assertVerifiedQuoteAttachments } from "./SelectionQuoteHost.js";
import { apiPrompt } from "./SharedTurn.js";

export interface DirectSteerPersistenceContext {
  rt: MainRuntime;
  sessionId: string;
  projectId: string;
  projectRoot: string;
  providerId: ProviderId;
  modelId: string | undefined;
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
  supplement?: (attachments: readonly PromptAttachment[]) => Promise<string>;
  onUserMessageSaved: (messageId: string) => void;
  checkpointRecorder?: { setAnchorMessageId?: (id: string | null) => void } | null;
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
    const combinedAttachments = userSteers.flatMap((item) => item.attachments ?? []);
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

  const resolveInboxItemsForModel = async (
    items: readonly TurnInboxItem[]
  ): Promise<ApiChatTurnMessage | null> => {
    const rawAttachments = items.flatMap((item) => item.attachments ?? []);
    if (rawAttachments.length === 0) return null;

    await assertProjectFileIdentities(rawAttachments, ctx.imageAccess);
    await assertMindMapBranches(rawAttachments, ctx.imageAccess);
    assertVerifiedQuoteAttachments(
      {
        chatDb: ctx.rt.db,
        loomDb: ctx.rt.loomCore?.loomDb,
        activeSessionId: ctx.sessionId,
        externalModel: true,
      },
      rawAttachments
    );
    const safeAttachments = await ctx.resolveMentions(
      await restoreChatImageAttachments(rawAttachments, ctx.imageAccess),
      false,
      true
    );
    for (const att of safeAttachments) {
      if (att.path) ctx.sessionAuthorizedPaths.add(att.path);
    }
    const promptBlocks = await buildPromptBlocks(ctx.rt, {
      text: [await ctx.supplement?.(safeAttachments), formatTurnInboxItemsForModel(items)]
        .filter(Boolean)
        .join("\n\n"),
      attachments: safeAttachments,
      projectRoot: ctx.projectRoot,
      projectId: ctx.projectId,
      model: ctx.modelId,
      signal: ctx.signal,
      authorizedLocalPaths: ctx.sessionAuthorizedPaths,
    });
    return apiPrompt(promptBlocks);
  };

  return { onInboxClaimed, resolveInboxItemsForModel };
}
