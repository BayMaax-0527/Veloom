import { relative } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import {
  extractApiProfileId,
  isApiProviderId,
  isContextOverflowError,
  runApiTurn,
} from "../../../packages/acp-gateway/src/Index.js";
import { projectCanvasFile } from "../../../packages/shared/src/CanvasState.js";
import {
  buildGatedLoomChatRecall,
  LoomKernel,
  type GatedLoomRecallResult,
} from "../../../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import {
  applyStreamEventToBlocks,
  extractLegacySummaryFromBlocks,
  sanitizeBlocksForPersistence,
} from "../../../packages/shared/src/Timeline.js";
import { createTurnScreenshotBudget } from "./CliToolMediaStore.js";
import type {
  MessageRecord,
  PromptAttachment,
  StreamEvent,
  TimelineBlock,
} from "../../../packages/shared/src/Types.js";
import { buildApiChatHistory, restoreChatImageAttachments } from "./ChatImageHistory.js";
import { createChatMentionResolver } from "./ChatMentionReferences.js";
import type { MessageInput } from "./Database.js";
import { ensureLiveSession, requestDirectPermission } from "./MainAcpSession.js";
import {
  abortLinkedPlanTurn,
  beginLinkedPlanTurn,
  buildConversationHandoff,
  buildPromptBlocks,
  completeLinkedPlanTurn,
  diffProducedArtifacts,
  snapshotProjectFiles,
} from "./MainPromptBuilder.js";
import {
  assertInsideProject,
  clearTurnPermissions,
  closeLiveSession,
  electronFetch,
  emitStage,
  extractAcpPromptUsage,
  type LiveSessionEntry,
  type MainRuntime,
  markAppWritten,
  sendEvent,
  showDesktopNotification,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { loadSkillContext } from "./SkillContext.js";
import { runApiAutoSessionTitleTask } from "./SessionAutoTitle.js";
import { sendAppNavigate } from "./MainWindow.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import { apiTurnEvents } from "./TurnEvents.js";
import { buildApiWorkspaceToolset } from "./WorkspaceTools.js";

export interface RetryTurn {
  messages: MessageRecord[];
  fromIndex: number;
}

function resolveGatedChatLoomRecall(
  dataDir: string,
  enabled: boolean,
  queryText: string,
  recentUserTurns: string[] = []
): GatedLoomRecallResult | null {
  if (!enabled || !queryText.trim()) return null;
  let kernel: LoomKernel | null = null;
  try {
    kernel = new LoomKernel({ dataRoot: dataDir, projectId: GLOBAL_LOOM_ID });
    return buildGatedLoomChatRecall(kernel, queryText, { recentUserTurns });
  } catch {
    return null;
  } finally {
    kernel?.close();
  }
}

function buildLoomRecallStreamEvent(
  sessionId: string,
  recall: GatedLoomRecallResult
): StreamEvent {
  return {
    type: "loom_recall",
    sessionId,
    hits: recall.hits.map((h) => ({
      docId: h.docId,
      title: h.title,
      role: h.role,
      confidential: h.confidential || undefined,
    })),
    linkedClues: recall.linkedClues.map((c) => ({
      docId: c.docId,
      title: c.title,
      viaDocTitle: c.viaDocTitle,
      linkLabel: c.linkLabel,
      confidential: c.confidential || undefined,
    })),
  };
}

export async function executeChatTurn(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  attachments?: PromptAttachment[],
  retry?: RetryTurn
): Promise<{ ok: boolean; error?: string }> {
  if (rt.activeTurns.has(sessionId)) return { ok: false, error: "当前对话正在生成" };
  const controller = new AbortController();
  rt.activeTurns.set(sessionId, controller);
  let succeeded = false;
  let forceCloseLiveSession = false;
  let shouldAutoCompact = false;
  try {
    await rt.sessionConfigUpdates.get(sessionId)?.catch(() => undefined);
    if (retry) await closeLiveSession(rt, sessionId);
    controller.signal.throwIfAborted();
    const result = await executeReservedChatTurn(rt, sessionId, text, attachments, controller.signal, retry);
    succeeded = result.ok;
    forceCloseLiveSession = Boolean(result.forceCloseLiveSession);
    shouldAutoCompact = Boolean(result.shouldAutoCompact);
    return { ok: result.ok, ...(result.error ? { error: result.error } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendEvent(rt, { type: "turn_error", sessionId, error: message });
    return { ok: false, error: message };
  } finally {
    try {
      clearTurnPermissions(rt, sessionId);
      if (!succeeded || forceCloseLiveSession) await closeLiveSession(rt, sessionId);
    } finally {
      rt.activeTurns.delete(sessionId);
      sendEvent(rt, { type: "turn_released", sessionId });
    }
    if (shouldAutoCompact && succeeded && !controller.signal.aborted) {
      void compactSessionHistory(rt, sessionId)
        .then((compRes) => {
          if (compRes.ok) sendEvent(rt, { type: "session_compacted", sessionId });
        })
        .catch(() => {});
    }
  }
}

async function executeReservedChatTurn(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  attachments: PromptAttachment[] | undefined,
  signal: AbortSignal,
  retry?: RetryTurn
): Promise<{ ok: boolean; error?: string; forceCloseLiveSession?: boolean; shouldAutoCompact?: boolean }> {
  const trimmed = text.trim();
  const supplied = retry
    ? rt.db.getMessageAttachmentsForPrompt(retry.messages[retry.fromIndex])
    : Array.isArray(attachments) ? attachments : [];
  if (!trimmed && !supplied.length) {
    return { ok: false, error: "消息不能为空" };
  }
  const sess = rt.db.getSession(sessionId);
  if (!sess) return { ok: false, error: "会话不存在" };
  const project = rt.db.getProject(sess.projectId);
  if (!project) return { ok: false, error: "关联项目不存在" };

  if (!retry && sess.title === "新对话") {
    rt.autoTitleEligibleSessions.add(sessionId);
  }

  const imageAccess = {
    projectRoot: project.path,
    authorizedLocalPaths: rt.authorizedChatLocalPaths,
    assertInsideProject: (path: string, root: string) => assertInsideProject(rt, path, root),
  };
  const resolveMentions = createChatMentionResolver(rt.db, sess.providerId, project.path);
  const safeAttachments = await resolveMentions(await restoreChatImageAttachments(supplied, imageAccess), Boolean(retry));
  const fallbackTitle =
    trimmed ||
    safeAttachments
      .map((a) => (a.kind === "image" ? `[图片] ${a.name}` : a.name))
      .join(" ");

  const prior = retry ? retry.messages.slice(0, retry.fromIndex) : rt.db.listMessages(sessionId);
  const user: MessageInput = {
    sessionId,
    role: "user",
    content: trimmed,
    attachments: safeAttachments.length > 0 ? safeAttachments : undefined,
    providerId: sess.providerId,
  };
  if (!retry) {
    rt.db.addMessage(user);
    const updatedSession = rt.db.updateSessionTitleIfDefault(sessionId, fallbackTitle);
    if (updatedSession) {
      sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
    }
  }
  function saveAssistant(assistant: MessageInput, stopReason: string, acpSessionId?: string) {
    if (!retry) return rt.db.addMessage(assistant);
    if (signal.aborted || stopReason === "cancelled") throw new Error("已停止重新生成，原对话仍可继续使用");
    if (!assistant.content.trim() && !assistant.toolCalls?.some((tool) => tool.status === "completed")) {
      throw new Error("此次重新生成没有有效回复");
    }
    return rt.db.replaceTurnFrom({
      expectedIds: retry.messages.map((message) => message.id),
      fromIndex: retry.fromIndex,
      user,
      assistant,
      acpSessionId,
    });
  }
  const turnStartedAt = Date.now();
  sendEvent(rt, { type: "turn_started", sessionId, providerId: sess.providerId, startedAt: turnStartedAt });

  const profileId = isApiProviderId(sess.providerId) ? extractApiProfileId(sess.providerId) : null;
  const profile = profileId === null
    ? null
    : (await rt.configStore.listApiProfiles()).find((item) => item.id === profileId && item.enabled);
  if (profileId !== null && !profile) {
    const err = `未找到已启用的 API 模型配置「${profileId}」，请到设置 → 模型与引擎中检查。`;
    sendEvent(rt, { type: "turn_error", sessionId, error: err });
    return { ok: false, error: err };
  }

  const activeLinkedPlanId =
    sess.linkedActionId && beginLinkedPlanTurn(rt, project.id, sess.linkedActionId, sessionId)
      ? sess.linkedActionId
      : null;
  const planBeforeFiles = activeLinkedPlanId ? await snapshotProjectFiles(project.path) : null;

  if (profile) {
    let blocks: TimelineBlock[] = [];
    let disposeToolset: (() => Promise<void>) | null = null;
    let tokensReported = false;
    let accInputTokens = 0;
    let accOutputTokens = 0;
    let accThoughtTokens = 0;
    let accCachedTokens = 0;
    let accTotalTokens = 0;
    let maxContextUsed = 0;
    let maxContextSize = 0;
    let accCostAmount = 0;
    let accCostCurrency: string | null = null;

    try {
      sendEvent(rt, { type: "turn_stage", sessionId, stage: "connecting", label: `正在连接 ${profile.name} 与扩展工具…` });
      const skillContext = await loadSkillContext(rt.configStore, project.path, trimmed, { allowCommands: true });
      const turnWrittenFiles: string[] = [];
      const sessionLoomRef = Boolean(sess.loomReferenceEnabled);
      // M7-2: Zero forced Loom prompt pre-injection; expose phase='chat_read' tools ONLY when per-session「脉络引用」is ON
      const permissionPolicy = await rt.configStore.getPermissionPolicy();
      const toolset = await buildApiWorkspaceToolset({
        mcpFetch: electronFetch,
        mcpSignal: rt.extensionConnections.signal,
        projectRoot: project.path,
        projectName: project.name,
        canvasFile: projectCanvasFile(rt.canvasRuntimeDir, project.path),
        loomKernel: sessionLoomRef ? { dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID, phase: "chat_read" } : undefined,
        draftsDir: rt.draftsDir,
        permissionPolicy,
        runtimeEnv: rt.cachedPreferences.runtimeEnv,
        authorize: (permission, connectorSignal) => requestDirectPermission(rt, sessionId, permission, connectorSignal),
        skills: skillContext.skills,
        listMcpServers: () => rt.configStore.listMcpServersWithAuth(),
        onDraft: () => syncNewDraftsFromDisk(rt),
        onWrite: (writtenPath) => {
          markAppWritten(rt, writtenPath);
          turnWrittenFiles.push(relative(project.path, writtenPath));
        },
        signal,
      });
      disposeToolset = toolset.dispose;

      if (toolset.mcpWarnings.length > 0) {
        const warnEv: StreamEvent = {
          type: "notice",
          sessionId,
          severity: "warning",
          title: "部分外部 MCP 服务未连接",
          description: toolset.mcpWarnings.join("；"),
        };
        blocks = applyStreamEventToBlocks(blocks, warnEv);
        sendEvent(rt, warnEv);
      }

      const systemParts = [
        `你是 Veloom 本地工作台中的 AI 助手。当前项目名称：${project.name}，项目根目录：${project.path}。`,
        "请尽量直接给出结构清晰的 Markdown 回复；需要检索、局部修改项目文件、读取公开网页或运行命令时可调用 search_project_files、edit_project_file、web_fetch、veloom_run_command 及外部 MCP 工具；修改用户正在查看的文档时优先调用 veloom_propose_edit 提交可对比采纳的草稿，修改思维导图 (.vmap) 时优先调用 veloom_propose_mindmap_edit 提交可逐项勾选的修订；需要新建正式 Word/Excel/PPT 成品时调用 veloom_generate_docx / veloom_generate_xlsx / veloom_generate_pptx，需要在保留原格式的前提下修改现有 Excel (.xlsx) 或 Word (.docx) 文件时优先调用 veloom_edit_xlsx / veloom_edit_docx。",
      ];
      const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
      if (customInstructions) {
        systemParts.push(`<veloom_user_instructions>\n${customInstructions}\n</veloom_user_instructions>`);
      }
      const recentUserTurns = prior.filter((m) => m.role === "user").slice(-2).map((m) => m.content);
      const gatedLoomRecall = resolveGatedChatLoomRecall(rt.dataDir, sessionLoomRef, trimmed, recentUserTurns);
      if (gatedLoomRecall) {
        systemParts.push(gatedLoomRecall.promptBlock);
        const recallEv = buildLoomRecallStreamEvent(sessionId, gatedLoomRecall);
        blocks = applyStreamEventToBlocks(blocks, recallEv);
        sendEvent(rt, recallEv);
      }
      if (skillContext.prompt) systemParts.push(skillContext.prompt);

      const history = await buildApiChatHistory(prior, (msg) => rt.db.getMessageAttachmentsForPrompt(msg), imageAccess, resolveMentions);
      const promptBlocks = await buildPromptBlocks(rt, {
        text: trimmed,
        attachments: safeAttachments,
        projectRoot: project.path,
        projectId: project.id,
      });
      const currentText = promptBlocks
        .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n\n");
      const currentImages = promptBlocks
        .filter((b): b is Extract<acp.ContentBlock, { type: "image" }> => b.type === "image")
        .map((b) => ({ mimeType: b.mimeType || "image/png", dataBase64: b.data }));

      history.push({
        role: "user",
        content: currentText,
        images: currentImages.length > 0 ? currentImages : undefined,
      });

      const baseCallbacks = apiTurnEvents(sessionId, (event) => {
        blocks = applyStreamEventToBlocks(blocks, event);
        sendEvent(rt, event);
      });
      const turnCallbacks = {
        ...baseCallbacks,
        onUsageProgress: baseCallbacks.onUsage,
        onUsage: (usage: Parameters<NonNullable<typeof baseCallbacks.onUsage>>[0]) => {
          baseCallbacks.onUsage?.(usage);
          tokensReported = true;
          if (usage.inputTokens) accInputTokens += usage.inputTokens;
          if (usage.outputTokens) accOutputTokens += usage.outputTokens;
          if (usage.thoughtTokens) accThoughtTokens += usage.thoughtTokens;
          if (usage.cachedTokens) accCachedTokens += usage.cachedTokens;
          if (usage.totalTokens) accTotalTokens += usage.totalTokens;
          else if (usage.used) accTotalTokens += usage.used;
          if (usage.used > maxContextUsed) {
            maxContextUsed = usage.used;
            maxContextSize = usage.size;
          }
          if (usage.cost?.amount) {
            accCostAmount += usage.cost.amount;
            accCostCurrency = usage.cost.currency || accCostCurrency;
          }
        },
      };

      const executeDirectTurn = (turnMessages: typeof history) =>
        runApiTurn({
          profile,
          modelId: sess.modelId,
          thoughtLevel: sess.thoughtLevel,
          systemPrompt: systemParts.join("\n\n"),
          messages: turnMessages,
          tools: toolset.tools,
          executeTool: toolset.executeTool,
          maxToolRounds: rt.cachedPreferences.agent?.maxToolRounds ?? 12,
          signal,
          fetchImpl: electronFetch,
          callbacks: turnCallbacks,
        });

      let result: { stopReason: string };
      try {
        result = await executeDirectTurn(history);
      } catch (turnErr) {
        const hasModelOutput = blocks.some(
          (b) => b.type === "text" || b.type === "thought" || b.type === "tool"
        );
        if (!isContextOverflowError(turnErr) || hasModelOutput || signal.aborted || prior.length < 2) {
          throw turnErr;
        }
        sendEvent(rt, {
          type: "turn_stage",
          sessionId,
          stage: "waiting_response",
          label: "上下文超出模型上限，正在自动压缩较早历史并重试…",
        });
        let compactedPrior = prior;
        let compactDetail = "已自动裁剪较早历史上下文并重试";
        if (!retry && prior.length >= 6) {
          const compacted = await compactSessionHistory(rt, sessionId, { allowActiveTurn: true, signal }).catch(() => ({
            ok: false,
            compactedCount: 0,
          }));
          if (compacted.ok) {
            sendEvent(rt, { type: "session_compacted", sessionId });
            const latestList = rt.db.listMessages(sessionId);
            compactedPrior = latestList.slice(0, -1);
            compactDetail = `已自动压缩较早的 ${compacted.compactedCount} 条消息以适配模型上下文窗口`;
          }
        }
        const compactNotice: StreamEvent = {
          type: "notice",
          sessionId,
          severity: "info",
          title: "已自动压缩对话上下文",
          description: compactDetail,
        };
        blocks = applyStreamEventToBlocks(blocks, compactNotice);
        sendEvent(rt, compactNotice);

        const reducedHistory = await buildApiChatHistory(
          compactedPrior,
          (msg) => rt.db.getMessageAttachmentsForPrompt(msg),
          imageAccess,
          resolveMentions,
          {
            maxMessages: 10,
            maxTotalChars: 20_000,
            maxMessageChars: 4_500,
            maxHistoricalImages: 1,
            maxRecentImageMessages: 1,
            maxOlderRefChars: 1_200,
          }
        );
        reducedHistory.push({
          role: "user",
          content: currentText,
          images: currentImages.length > 0 ? currentImages : undefined,
        });
        result = await executeDirectTurn(reducedHistory);
      }

      const recordDirectUsage = () => {
        if (!tokensReported && accInputTokens === 0 && accOutputTokens === 0 && accTotalTokens === 0) return;
        try {
          rt.db.recordUsageEvent({
            sessionId,
            projectId: project.id,
            source: "chat",
            providerId: sess.providerId,
            modelId: sess.modelId || profile.defaultModel || profile.models[0] || null,
            tokensReported,
            inputTokens: accInputTokens,
            outputTokens: accOutputTokens,
            thoughtTokens: accThoughtTokens,
            cachedTokens: accCachedTokens,
            totalTokens: accTotalTokens,
            contextUsed: maxContextUsed,
            contextSize: maxContextSize,
            costAmount: accCostAmount > 0 ? accCostAmount : null,
            costCurrency: accCostCurrency,
            durationMs: Date.now() - turnStartedAt,
          });
        } catch {
          // ignore ledger write failure
        }
      };

      await syncNewDraftsFromDisk(rt);
      const persistedBlocks = sanitizeBlocksForPersistence(blocks);
      const summary = extractLegacySummaryFromBlocks(persistedBlocks);
      const wasCancelled = signal.aborted || result.stopReason === "cancelled";
      if (wasCancelled) {
        recordDirectUsage();
        if (retry) throw new Error("已停止重新生成，原对话仍可继续使用");
        const savedCancelled = rt.db.addMessage({
          sessionId,
          role: "assistant",
          content: summary.content || "（已手动停止生成）",
          thought: summary.thought,
          toolCalls: summary.toolCalls,
          blocks: persistedBlocks,
          providerId: sess.providerId,
        });
        if (activeLinkedPlanId) abortLinkedPlanTurn(rt, project.id, activeLinkedPlanId, "已手动停止生成");
        sendEvent(rt, { type: "turn_completed", sessionId, stopReason: "cancelled", message: savedCancelled });
        return { ok: true };
      }
      const saved = saveAssistant({
        sessionId,
        role: "assistant",
        content: summary.content || (retry || persistedBlocks.length > 0 ? "" : "（已完成，无文本输出）"),
        thought: summary.thought,
        toolCalls: summary.toolCalls,
        blocks: persistedBlocks,
        providerId: sess.providerId,
      }, result.stopReason);
      recordDirectUsage();
      sendEvent(rt, {
        type: "turn_completed",
        sessionId,
        stopReason: result.stopReason,
        message: saved,
      });
      if (
        !retry &&
        prior.length === 0 &&
        rt.autoTitleEligibleSessions.has(sessionId) &&
        process.env.VELOOM_SMOKE_TEST !== "1" &&
        (trimmed.length > 0 || saved.content.trim().length > 0)
      ) {
        const titleModelId = sess.modelId || profile.defaultModel || profile.models[0] || null;
        void runApiAutoSessionTitleTask(
          {
            autoTitleEligibleSessions: rt.autoTitleEligibleSessions,
            getSession: (id) => rt.db.getSession(id),
            renameSession: (id, nextTitle) => rt.db.renameSession(id, nextTitle),
            emitSessionUpdated: (id, updated) => sendEvent(rt, { type: "session_updated", sessionId: id, session: updated }),
            recordUsage: (usage, durationMs) => {
              const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
              if (total <= 0) return;
              rt.db.recordUsageEvent({
                sessionId,
                projectId: project.id,
                source: "chat",
                providerId: sess.providerId,
                modelId: titleModelId,
                tokensReported: true,
                inputTokens: usage.inputTokens ?? 0,
                outputTokens: usage.outputTokens ?? 0,
                thoughtTokens: usage.thoughtTokens ?? 0,
                cachedTokens: usage.cachedTokens ?? 0,
                totalTokens: total,
                contextUsed: usage.used ?? total,
                contextSize: usage.size ?? 0,
                costAmount: usage.cost?.amount ?? null,
                costCurrency: usage.cost?.currency ?? null,
                durationMs,
              });
            },
            parentSignal: rt.extensionConnections.signal,
            fetchImpl: electronFetch,
          },
          {
            sessionId,
            profile,
            modelId: titleModelId,
            providerId: sess.providerId,
            userText: trimmed,
            assistantText: saved.content,
            attachments: safeAttachments,
            customInstructions: rt.cachedPreferences.agent?.customInstructions ?? null,
          }
        );
      }
      if (activeLinkedPlanId && planBeforeFiles) {
        const producedArtifacts = await diffProducedArtifacts(project.path, planBeforeFiles, turnWrittenFiles);
        completeLinkedPlanTurn(rt, project.id, activeLinkedPlanId, sessionId, saved.content, producedArtifacts);
      }
      if (sessionLoomRef) {
        const allMsgs = rt.db.listMessages(sessionId);
        rt.postChatDistiller.scheduleAfterTurn({
          projectId: project.id,
          projectRoot: project.path,
          sessionId,
          sessionTitle: sess.title || "未命名对话",
          loomReferenceEnabled: true,
          messages: allMsgs.map((m, idx) => ({
            id: m.originMessageId ?? m.id,
            role: m.role,
            content: m.content,
            createdAt: m.createdAt,
            writtenWorkspaceFiles: idx === allMsgs.length - 1 ? turnWrittenFiles : undefined,
          })),
          writtenWorkspaceFiles: turnWrittenFiles,
        });
      }
      const shouldAutoCompact = Boolean(
        rt.cachedPreferences.agent?.autoCompactEnabled &&
          maxContextSize > 0 &&
          (maxContextUsed / maxContextSize) * 100 >= (rt.cachedPreferences.agent?.autoCompactThresholdPercent ?? 80)
      );
      if (
        rt.cachedPreferences.notifications.chatCompletedInBackground &&
        (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
      ) {
        showDesktopNotification("Veloom 对话已完成", sess.title || "AI 已生成回复", () =>
          sendAppNavigate(rt, { tab: "chat", projectId: sess.projectId, sessionId })
        );
      }
      return { ok: true, shouldAutoCompact };
    } catch (error) {
      if (tokensReported || accInputTokens > 0 || accOutputTokens > 0 || accTotalTokens > 0) {
        try {
          rt.db.recordUsageEvent({
            sessionId,
            projectId: project.id,
            source: "chat",
            providerId: sess.providerId,
            modelId: sess.modelId || profile.defaultModel || profile.models[0] || null,
            tokensReported,
            inputTokens: accInputTokens,
            outputTokens: accOutputTokens,
            thoughtTokens: accThoughtTokens,
            cachedTokens: accCachedTokens,
            totalTokens: accTotalTokens,
            contextUsed: maxContextUsed,
            contextSize: maxContextSize,
            costAmount: accCostAmount > 0 ? accCostAmount : null,
            costCurrency: accCostCurrency,
            durationMs: Date.now() - turnStartedAt,
          });
        } catch {
          // ignore ledger write failure
        }
      }
      if (!retry && signal.aborted) {
        const persistedBlocks = sanitizeBlocksForPersistence(blocks);
        const summary = extractLegacySummaryFromBlocks(persistedBlocks);
        const saved = rt.db.addMessage({
          sessionId,
          role: "assistant",
          content: summary.content || "（已手动停止生成）",
          thought: summary.thought,
          toolCalls: summary.toolCalls,
          blocks: persistedBlocks,
          providerId: sess.providerId,
        });
        if (activeLinkedPlanId) abortLinkedPlanTurn(rt, project.id, activeLinkedPlanId, "已手动停止生成");
        sendEvent(rt, { type: "turn_completed", sessionId, stopReason: "cancelled", message: saved });
        return { ok: true };
      }
      const message = error instanceof Error ? error.message : String(error);
      if (activeLinkedPlanId) abortLinkedPlanTurn(rt, project.id, activeLinkedPlanId, message);
      sendEvent(rt, { type: "turn_error", sessionId, error: message });
      return { ok: false, error: message };
    } finally {
      if (disposeToolset) {
        await disposeToolset().catch(() => {});
      }
    }
  }

  let entry: LiveSessionEntry | null = null;
  try {
    entry = await ensureLiveSession(rt, sessionId, true, Boolean(retry), signal);
    signal.throwIfAborted();
    entry.inTurn = true;
    entry.currentBlocks = [];
    entry.turnWrittenFiles.clear();
    entry.mediaWorkQueue = Promise.resolve();
    entry.turnScreenshotBudget = createTurnScreenshotBudget();
    entry.lastStageKey = null;
    entry.lastTurnUsage = null;
    emitStage(rt, sessionId, entry, "waiting_response", "等待模型响应…");

    const commandName = /^\/([^\s/]+)/u.exec(trimmed)?.[1].toLowerCase();
    const nativeCommand = Boolean(commandName && entry.nativeCommands.has(commandName));
    // M7-2: Zero forced Loom pre-injection on interactive ACP chat; Loom is invoked on demand via phase='chat_read' MCP tools
    entry.loomInjected = true;

    let handoff: string | null = null;
    if (!nativeCommand && !entry.handoffInjected) {
      handoff = buildConversationHandoff(prior);
      entry.handoffInjected = true;
    }

    const skillContext = nativeCommand
      ? null
      : await loadSkillContext(rt.configStore, project.path, trimmed, { allowCommands: true, native: true });
    const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
    const customPrefix =
      !nativeCommand && customInstructions && !entry.customInstructionsInjected
        ? `<veloom_user_instructions>\n${customInstructions}\n</veloom_user_instructions>`
        : "";
    if (customPrefix) {
      entry.customInstructionsInjected = true;
    }
    const recentUserTurns = prior.filter((m) => m.role === "user").slice(-2).map((m) => m.content);
    const gatedLoomRecall = !nativeCommand
      ? resolveGatedChatLoomRecall(rt.dataDir, Boolean(sess.loomReferenceEnabled), trimmed, recentUserTurns)
      : null;
    if (gatedLoomRecall) {
      const recallEv = buildLoomRecallStreamEvent(sessionId, gatedLoomRecall);
      entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, recallEv);
      sendEvent(rt, recallEv);
    }
    const injectedLead = [customPrefix, gatedLoomRecall?.promptBlock ?? "", skillContext?.prompt ?? ""].filter(Boolean).join("\n\n");
    const contentBlocks = await buildPromptBlocks(rt, {
      text: trimmed,
      attachments: safeAttachments,
      projectRoot: project.path,
      projectId: project.id,
      loomInjection: injectedLead,
      handoff,
    });

    signal.throwIfAborted();
    const result = await entry.client.prompt(contentBlocks, signal);
    await entry.mediaWorkQueue.catch(() => {});
    await syncNewDraftsFromDisk(rt);
    entry.inTurn = false;
    const blocks = sanitizeBlocksForPersistence(entry.currentBlocks);
    const summary = extractLegacySummaryFromBlocks(blocks);
    const wasCancelled = signal.aborted || result.stopReason === "cancelled";
    if (wasCancelled) {
      if (retry) throw new Error("已停止重新生成，原对话仍可继续使用");
      const savedCancelled = rt.db.addMessage({
        sessionId,
        role: "assistant",
        content: summary.content || "（已手动停止生成）",
        thought: summary.thought,
        toolCalls: summary.toolCalls,
        blocks,
        providerId: entry.providerId,
      });
      if (activeLinkedPlanId) abortLinkedPlanTurn(rt, project.id, activeLinkedPlanId, "已手动停止生成");
      sendEvent(rt, { type: "turn_completed", sessionId, stopReason: "cancelled", message: savedCancelled });
      return { ok: true };
    }
    const saved = saveAssistant({
      sessionId,
      role: "assistant",
      content: summary.content || (retry || blocks.length > 0 ? "" : "（已完成，无文本输出）"),
      thought: summary.thought,
      toolCalls: summary.toolCalls,
      blocks,
      providerId: entry.providerId,
    }, result.stopReason, entry.client.sessionId ?? undefined);
    try {
      const extracted = extractAcpPromptUsage(result, entry.lastTurnUsage);
      rt.db.recordUsageEvent({
        sessionId,
        projectId: project.id,
        source: "chat",
        providerId: entry.providerId,
        modelId: sess.modelId || entry.configState.currentModelId || null,
        ...extracted,
        costAmount: entry.client.sessionId ? extracted.costAmount : null,
        cumulativeCostSessionId: entry.client.sessionId,
        durationMs: Date.now() - turnStartedAt,
      });
    } catch {
      // ignore ledger write failure
    }
    sendEvent(rt, {
      type: "turn_completed",
      sessionId,
      stopReason: result.stopReason,
      message: saved,
    });
    if (activeLinkedPlanId && planBeforeFiles) {
      const producedArtifacts = await diffProducedArtifacts(project.path, planBeforeFiles, [...entry.turnWrittenFiles]);
      completeLinkedPlanTurn(rt, project.id, activeLinkedPlanId, sessionId, saved.content, producedArtifacts);
    }
    if (sess.loomReferenceEnabled) {
      const allMsgs = rt.db.listMessages(sessionId);
      const acpWrittenFiles = [...entry.turnWrittenFiles];
      rt.postChatDistiller.scheduleAfterTurn({
        projectId: project.id,
        projectRoot: project.path,
        sessionId,
        sessionTitle: sess.title || "未命名对话",
        loomReferenceEnabled: true,
        messages: allMsgs.map((m, idx) => ({
          id: m.originMessageId ?? m.id,
          role: m.role,
          content: m.content,
          createdAt: m.createdAt,
          writtenWorkspaceFiles: idx === allMsgs.length - 1 ? acpWrittenFiles : undefined,
        })),
        writtenWorkspaceFiles: acpWrittenFiles,
      });
    }
    if (
      rt.cachedPreferences.notifications.chatCompletedInBackground &&
      (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
    ) {
      showDesktopNotification("Veloom 对话已完成", sess.title || "AI 已生成回复", () =>
        sendAppNavigate(rt, { tab: "chat", projectId: sess.projectId, sessionId })
      );
    }
    return { ok: true };
  } catch (error) {
    if (entry) {
      await entry.mediaWorkQueue.catch(() => {});
      entry.inTurn = false;
    }
    if (!retry && signal.aborted && entry) {
      const blocks = sanitizeBlocksForPersistence(entry.currentBlocks);
      const summary = extractLegacySummaryFromBlocks(blocks);
      const saved = rt.db.addMessage({
        sessionId,
        role: "assistant",
        content: summary.content || "（已手动停止生成）",
        thought: summary.thought,
        toolCalls: summary.toolCalls,
        blocks,
        providerId: entry.providerId,
      });
      if (activeLinkedPlanId) abortLinkedPlanTurn(rt, project.id, activeLinkedPlanId, "已手动停止生成");
      sendEvent(rt, { type: "turn_completed", sessionId, stopReason: "cancelled", message: saved });
      return { ok: true, forceCloseLiveSession: Boolean(entry.client.cancelTimedOut) };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (activeLinkedPlanId) abortLinkedPlanTurn(rt, project.id, activeLinkedPlanId, message);
    sendEvent(rt, { type: "turn_error", sessionId, error: message });
    return { ok: false, error: message };
  }
}
