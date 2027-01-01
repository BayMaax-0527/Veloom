import type * as acp from "@agentclientprotocol/sdk";
import { acpSteerStrategyToUiMode, detectAcpSteerStrategy } from "@veloom/acp-gateway";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { extractLegacySummaryFromBlocks, sanitizeBlocksForPersistence } from "@veloom/shared/Timeline.js";
import type { PromptAttachment, TimelineBlock, TurnInboxItem } from "@veloom/shared/Types.js";
import { writeAcpTurnAccess } from "./AcpTurnAccess.js";
import { bindDocumentScopes, restoreChatImageAttachments } from "./ChatImageHistory.js";
import {
  buildUserSteerMarkerBlocks,
  mergeBoundDocumentScopes,
  shouldInterruptSteerForPrivacyTarget,
} from "./DirectTurnSteer.js";
import { assertMindMapBranches } from "./DocumentPromptCompiler.js";
import { buildPromptBlocks } from "./MainPromptBuilder.js";
import { type LiveSessionEntry, type MainRuntime, sendEvent } from "./MainRuntime.js";
import { collectSessionAuthorizedPaths } from "./MainTurnHelpers.js";
import { assertProjectFileIdentities } from "./ProjectFileIdentity.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { assertVerifiedQuoteAttachments } from "./SelectionQuoteHost.js";
import { attachInboxItemAccess, getInboxItemAccess } from "./SessionAccessSnapshot.js";
import {
  collectAttachmentTexts,
  collectMatchedProtectedPaths,
  getAcpPiiUnmasker,
  markSessionPrivacyTainted,
  setAcpPiiUnmasker,
} from "./TurnPrivacyRouter.js";
import { veloomLogger } from "./VeloomLogger.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

export interface ConcurrentPromptTracker {
  register: (promise: Promise<acp.PromptResponse>) => void;
  isClosed: () => boolean;
  awaitLatest: (initial: Promise<acp.PromptResponse>, signal: AbortSignal) => Promise<acp.PromptResponse>;
}

export function createConcurrentPromptTracker(): ConcurrentPromptTracker {
  let latest: Promise<acp.PromptResponse> | null = null;
  let closed = false;
  return {
    register(promise) {
      promise.catch(() => {});
      if (closed) return;
      latest = promise;
    },
    isClosed() {
      return closed;
    },
    async awaitLatest(initial, signal) {
      let current = initial;
      try {
        for (;;) {
          try {
            const res = await current;
            if (latest && latest !== current) {
              current = latest;
              continue;
            }
            return res;
          } catch (error) {
            if (!signal.aborted && latest && latest !== current) {
              current = latest;
              continue;
            }
            throw error;
          }
        }
      } finally {
        closed = true;
      }
    },
  };
}

export interface AcpActiveSteerContext {
  rt: MainRuntime;
  sessionId: string;
  projectId: string;
  projectRoot: string;
  entry: LiveSessionEntry;
  loomReferenceEnabled: boolean;
  isRetry: boolean;
  signal: AbortSignal;
  handoffNotice?: TimelineBlock;
  consumeHandoffNotice: () => void;
  imageAccess: Parameters<typeof restoreChatImageAttachments>[1];
  resolveMentions: (
    attachments: PromptAttachment[],
    isRetry: boolean,
    strict?: boolean
  ) => Promise<PromptAttachment[]>;
  sessionAuthorizedPaths: Set<string>;
  onUserMessageSaved: (messageId: string) => void;
  concurrentTracker: ConcurrentPromptTracker;
  strictProjectFiles?: boolean;
}

export function createAcpActiveSteerHandler(
  ctx: AcpActiveSteerContext
): (item: TurnInboxItem) => Promise<"handled" | "fallback_interrupt"> {
  let handoffNoticeConsumed = false;
  let chain: Promise<"handled" | "fallback_interrupt"> = Promise.resolve("handled");

  const runSingle = async (item: TurnInboxItem): Promise<"handled" | "fallback_interrupt"> => {
    const isSteerWindowClosed = () =>
      ctx.signal.aborted || !ctx.entry.inTurn || ctx.concurrentTracker.isClosed();
    // Never abort an in-place retry turn on a busy steer; demote it to `nextTurn` so the retry commits cleanly.
    if (ctx.isRetry) {
      const inbox = ctx.rt.turnInboxes?.get(ctx.sessionId);
      if (inbox?.remove(item.id)) {
        const demoted = inbox.followup(item.text, item.source ?? "user", item.attachments, item.replay);
        attachInboxItemAccess(demoted, getInboxItemAccess(item));
      }
      return "handled";
    }
    if (isSteerWindowClosed()) return "fallback_interrupt";
    const inbox = ctx.rt.turnInboxes?.get(ctx.sessionId);
    if (!inbox?.snapshot().nextStep.some((s) => s.id === item.id)) {
      return "handled";
    }
    const strategy =
      ctx.entry.steerStrategy ??
      detectAcpSteerStrategy(ctx.entry.providerId, ctx.entry.client.getInitializeResult?.() ?? null);
    if (strategy === "interrupt_restart") return "fallback_interrupt";

    let safeAttachments: PromptAttachment[] = [];
    const rawAttachments = item.attachments ?? [];
    const privacyEnabled = isPrivacyModeEnabled(ctx.rt.cachedPreferences);
    if (rawAttachments.length > 0) {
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
      safeAttachments = await ctx.resolveMentions(
        await restoreChatImageAttachments(rawAttachments, ctx.imageAccess),
        false,
        true
      );
      const boundScopes = await bindDocumentScopes(safeAttachments, ctx.imageAccess, []);
      const existingScopes = new Map<string, DocumentScope>(ctx.entry.activeDocumentScopes ?? []);
      const mergedScopes = mergeBoundDocumentScopes(existingScopes, boundScopes);
      ctx.entry.activeDocumentScopes = mergedScopes;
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
    }

    const hasLocalOnly =
      privacyEnabled && safeAttachments.length > 0
        ? await hasLocalOnlyTurnMaterial(ctx.rt, ctx.projectId, safeAttachments)
        : false;
    const supplement = await ctx.entry.activeReplication?.supplement(safeAttachments);
    if (safeAttachments.length) await writeAcpTurnAccess(ctx.entry);
    const blocks = await buildPromptBlocks(ctx.rt, {
      text: [supplement, item.text.trim()].filter(Boolean).join("\n\n"),
      assertInsideProject: ctx.strictProjectFiles
        ? (path, root) => resolveProjectPath(root, path)
        : undefined,
      attachments: safeAttachments,
      projectRoot: ctx.projectRoot,
      projectId: ctx.projectId,
      model: ctx.entry.configState?.currentModelId ?? undefined,
      signal: ctx.signal,
      authorizedLocalPaths: ctx.sessionAuthorizedPaths,
    });

    const steerBlockTexts = blocks
      .filter(
        (b): b is Extract<typeof b, { type: "text" }> => b.type === "text" && typeof b.text === "string"
      )
      .map((b) => b.text);
    const steerProtectedPaths = collectMatchedProtectedPaths(
      safeAttachments.map((a) => a.path ?? "").filter(Boolean),
      ctx.imageAccess.protectedFilePatterns
    );
    const steerTriggeredPrivacy =
      privacyEnabled &&
      (hasLocalOnly ||
        evaluatePrivacySignals({
          texts: [item.text, ...collectAttachmentTexts(safeAttachments), ...steerBlockTexts],
          matchedProtectedPaths: steerProtectedPaths,
        }).isPrivate);
    if (steerTriggeredPrivacy) {
      markSessionPrivacyTainted(ctx.rt, ctx.sessionId);
      if (
        await shouldInterruptSteerForPrivacyTarget({
          rt: ctx.rt,
          currentProviderId: ctx.entry.providerId,
          currentModelId: ctx.entry.configState?.currentModelId ?? null,
        })
      ) {
        return "fallback_interrupt";
      }
    }
    if (privacyEnabled && rawAttachments.length > 0) {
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
    let activeUnmasker = getAcpPiiUnmasker(ctx.entry);
    if (!activeUnmasker && steerTriggeredPrivacy) {
      const shield = createReversiblePiiShield();
      activeUnmasker = {
        shield,
        text: shield.createStreamUnmasker(),
        thought: shield.createStreamUnmasker(),
      };
      setAcpPiiUnmasker(ctx.entry, activeUnmasker);
      await writeAcpTurnAccess(ctx.entry);
    }
    let workingBlocks = blocks;
    if (ctx.entry.activeBlockRawCloudImages || hasLocalOnly || Boolean(activeUnmasker?.shield)) {
      const strippedImages = workingBlocks.filter((b) => b.type === "image").length;
      if (strippedImages > 0) {
        workingBlocks = [
          ...workingBlocks.filter((b) => b.type !== "image"),
          {
            type: "text",
            text: `[隐私保护：已拦截 ${strippedImages} 张未脱敏原图发往云端模型，请使用本机隐私模型或先在看图器中手动打码]`,
          },
        ];
      }
    }
    const outboundBlocks = activeUnmasker?.shield
      ? workingBlocks.map((block) => {
          if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
            const res = activeUnmasker!.shield!.mask(block.text);
            return res.replacedCount > 0 ? { ...block, text: res.text } : block;
          }
          return block;
        })
      : workingBlocks;

    const commitToTimeline = (): boolean => {
      if (!inbox.remove(item.id)) return false;
      let existingSession: ReturnType<MainRuntime["db"]["getSession"]> = null;
      try {
        existingSession = ctx.rt.db?.getSession?.(ctx.sessionId) ?? null;
      } catch {
        existingSession = null;
      }
      if (!existingSession || existingSession.archived) return true;

      // Flush any buffered ACP PII unmasker tokens before committing the pre-steer assistant message.
      const piiUnmasker = getAcpPiiUnmasker(ctx.entry);
      if (piiUnmasker) {
        const trailingText = piiUnmasker.text.flush();
        if (trailingText) {
          ctx.entry.currentBlocks.push({ id: `text-flush-${Date.now()}`, type: "text", text: trailingText });
        }
        const trailingThought = piiUnmasker.thought.flush();
        if (trailingThought) {
          ctx.entry.currentBlocks.push({
            id: `thought-flush-${Date.now()}`,
            type: "thought",
            text: trailingThought,
          });
        }
      }

      const sanitizedPre = sanitizeBlocksForPersistence(ctx.entry.currentBlocks);
      const attachedNotice = !handoffNoticeConsumed && ctx.handoffNotice ? ctx.handoffNotice : undefined;
      const preBlocks = attachedNotice ? [attachedNotice, ...sanitizedPre] : sanitizedPre;
      let savedPreAssistant: ReturnType<MainRuntime["db"]["addMessage"]> | undefined;
      if (preBlocks.length > 0) {
        const summary = extractLegacySummaryFromBlocks(preBlocks);
        savedPreAssistant = ctx.rt.db.addMessage({
          sessionId: ctx.sessionId,
          role: "assistant",
          content: summary.content || "",
          thought: summary.thought,
          toolCalls: summary.toolCalls,
          blocks: preBlocks,
          providerId: ctx.entry.providerId,
        });
        if (attachedNotice) {
          handoffNoticeConsumed = true;
          ctx.consumeHandoffNotice();
        }
        ctx.entry.currentBlocks = [];
      }

      const savedSteerUser = ctx.rt.db.addMessage({
        sessionId: ctx.sessionId,
        role: "user",
        content: item.text.trim(),
        attachments: safeAttachments.length > 0 ? safeAttachments : undefined,
        blocks: buildUserSteerMarkerBlocks(),
        providerId: ctx.entry.providerId,
      });
      (
        ctx.entry.activeCheckpointRecorder as { setAnchorMessageId?: (id: string | null) => void } | undefined
      )?.setAnchorMessageId?.(savedSteerUser.id);
      ctx.onUserMessageSaved(savedSteerUser.id);
      if (ctx.loomReferenceEnabled) {
        ctx.rt.loomCore?.conversationSaved?.(ctx.sessionId, savedSteerUser.id);
      }
      sendEvent(ctx.rt, {
        type: "turn_steer_committed",
        sessionId: ctx.sessionId,
        ...(savedPreAssistant ? { assistantMessage: savedPreAssistant } : {}),
        userMessage: savedSteerUser,
        providerId: ctx.entry.providerId,
        startedAt: Date.now(),
      });
      sendEvent(ctx.rt, {
        type: "turn_stage",
        sessionId: ctx.sessionId,
        stage: "waiting_response",
        label: "正在结合你的补充继续回复…",
      });
      return true;
    };

    if (strategy === "extension") {
      if (typeof ctx.entry.client.steerExtension !== "function") return "fallback_interrupt";
      if (isSteerWindowClosed()) return "fallback_interrupt";
      const outcome = await ctx.entry.client.steerExtension(outboundBlocks);
      if (outcome === "injected") {
        if (isSteerWindowClosed()) return "fallback_interrupt";
        commitToTimeline();
        return "handled";
      }
      if (outcome === "unsupported") {
        ctx.entry.steerStrategy = "interrupt_restart";
        sendTypedRendererEvent(ctx.rt.mainWindow, "veloom:agent:inboxUpdated", {
          sessionId: ctx.sessionId,
          snapshot: {
            ...inbox.snapshot(),
            steerMode: acpSteerStrategyToUiMode("interrupt_restart"),
          },
        });
      }
      return "fallback_interrupt";
    }

    // Tier 2: concurrent_prompt (e.g. antigravity / agy acp)
    if (typeof ctx.entry.client.promptConcurrent !== "function") return "fallback_interrupt";
    if (isSteerWindowClosed()) return "fallback_interrupt";
    if (!commitToTimeline()) return "handled";
    if (isSteerWindowClosed()) return "fallback_interrupt";
    const nextPrompt = ctx.entry.client.promptConcurrent(outboundBlocks, ctx.signal);
    ctx.concurrentTracker.register(nextPrompt);
    return "handled";
  };

  return (item) => {
    const next = chain.then(
      () => runSingle(item),
      () => runSingle(item)
    );
    chain = next;
    return next;
  };
}

export async function dispatchLiveAcpSteer(
  rt: MainRuntime,
  sessionId: string,
  item?: TurnInboxItem
): Promise<void> {
  if (!rt.activeTurns.has(sessionId)) return;
  let sess: ReturnType<MainRuntime["db"]["getSession"]> = null;
  try {
    sess = rt.db?.getSession?.(sessionId) ?? null;
  } catch {
    sess = null;
  }
  if (!sess) return;
  const entry = rt.liveSessions.get(sessionId);
  if (!entry?.inTurn) {
    // Either running on Direct API or still launching CLI / creating ACP session.
    return;
  }
  const inbox = rt.turnInboxes?.get(sessionId);
  const targetItem = item ?? inbox?.snapshot().nextStep.find((entryItem) => entryItem.kind === "steer");
  if (!targetItem) return;
  if (entry.activeSteerHandler) {
    try {
      const outcome = await entry.activeSteerHandler(targetItem);
      if (outcome === "handled") return;
    } catch (error) {
      veloomLogger.warn("acp-steer", "ACP 实时插话失败，降级为打断重发", { sessionId, error });
    }
  }
  if (!rt.activeTurns.has(sessionId) || !inbox?.hasUserSteer || !rt.liveSessions.get(sessionId)?.inTurn) {
    return;
  }
  rt.steerInterruptSessions?.add(sessionId);
  rt.activeTurns.get(sessionId)?.abort(new Error("steer_interrupt"));
}

export async function dispatchPendingAcpSteers(rt: MainRuntime, sessionId: string): Promise<void> {
  const inbox = rt.turnInboxes?.get(sessionId);
  if (!inbox?.hasUserSteer) return;
  const steers = inbox.snapshot().nextStep.filter((item) => item.kind === "steer");
  for (const item of steers) {
    if (!rt.activeTurns.has(sessionId)) break;
    await dispatchLiveAcpSteer(rt, sessionId, item);
    if (rt.steerInterruptSessions?.has(sessionId)) break;
  }
}
