import { basename, resolve } from "node:path";
import { hash, key } from "@veloom/context-loom/core/Contracts";
import { createManual } from "@veloom/context-loom/lite/LoomConversation";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { permitted } from "@veloom/context-loom/lite/LoomWork";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import {
  computeQuoteVersionDigest,
  extractChatMessageQuotableText,
  isValidQuoteSelectionText,
  normalizeQuoteSourceText,
  quoteAttachmentTitle,
  type SelectionQuotePayload,
  type SelectionQuoteSaveRequest,
  type SelectionQuoteSaveResult,
} from "@veloom/shared/SelectionQuote.js";
import type { MessageRecord, PromptAttachment } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { saveQuickInboxCapture } from "./QuickInbox.js";
import type { CaptureRole } from "./QuickInboxStorage.js";

export interface QuoteVerificationContext {
  chatDb?: {
    getSession(id: string):
      | {
          id: string;
          projectId: string;
          archived?: boolean;
          createdAt?: string;
          loomReferenceEnabled?: boolean;
        }
      | null
      | undefined;
    listMessages(sessionId: string): MessageRecord[];
    getProject?(id: string): { id: string; path: string } | null | undefined;
  };
  loomDb?: LoomLiteDb["db"];
  /** When provided, regular chat quote attachments must belong to this active session. */
  activeSessionId?: string;
  /** When provided, Loomi turn and chat quotes must belong to this active domain. */
  activeDomain?: LiteDomain;
  /** Optional host-known local_only project IDs (supplements sources_cursor). */
  localOnlyProjectIds?: ReadonlySet<string>;
  /** Optional host-known local_only chat session IDs (supplements sources_cursor). */
  localOnlyChatIds?: ReadonlySet<string>;
  /** True when the quote is about to leave the device to a cloud/external model. */
  externalModel: boolean;
}

export interface ChatQuoteSourceInfo {
  localOnly: boolean;
  chatDomains: Set<LiteDomain>;
  projectDomains: Set<LiteDomain>;
}

function candidateChatSourceIds(session: { id: string; projectId: string; createdAt?: string }): string[] {
  const ids = [`chat:${session.id}`, `chat:personal:${session.id}`];
  if (session.createdAt) {
    for (const dom of ["work", "personal"] as const) {
      const fp = hash("manual-chat-text-v1", session.id, session.projectId, session.createdAt, dom);
      ids.push(`chat:${key(fp)}`);
    }
  }
  return ids;
}

export function inspectChatQuoteSources(
  loomDb: LoomLiteDb["db"] | undefined,
  session: { id: string; projectId: string; createdAt?: string }
): ChatQuoteSourceInfo {
  const info: ChatQuoteSourceInfo = {
    localOnly: false,
    chatDomains: new Set<LiteDomain>(),
    projectDomains: new Set<LiteDomain>(),
  };
  if (!loomDb || !loomDb.isOpen) return info;
  const candidateIds = candidateChatSourceIds(session);
  const physical = key("clear-v1", "chat", key(session.id));
  const rows = loomDb
    .prepare(
      `SELECT source_id, category, domain, access_tier, collection_state
       FROM sources_cursor
       WHERE collection_state != 'removed'
         AND (
           (category = 'chat' AND (
             source_id IN (SELECT value FROM json_each(?))
             OR json_extract(cursor_token, '$.physical') = ?
           ))
           OR (project_scope_id = ? AND category IN ('workspace', 'chat', 'agent_decision', 'temporary'))
         )`
    )
    .all(JSON.stringify(candidateIds), physical, session.projectId) as Array<{
    source_id: string;
    category: string;
    domain: LiteDomain;
    access_tier: string;
    collection_state: string;
  }>;
  for (const row of rows) {
    if (row.access_tier === "local_only" || row.collection_state === "restored") {
      info.localOnly = true;
    }
    if (row.category === "chat") {
      info.chatDomains.add(row.domain);
    } else if (row.category === "workspace") {
      info.projectDomains.add(row.domain);
    }
  }
  return info;
}

function isPersonalWorkspaceProjectIdOrPath(projectId: string, projectPath?: string | null): boolean {
  if (projectId === "personal-workspace") return true;
  if (!projectPath) return false;
  return basename(resolve(projectPath)).toLowerCase() === "personal-workspace";
}

function normalizeQuoteCompare(raw: string): string {
  return normalizeQuoteSourceText(raw).replace(/[ \t]+/g, " ");
}

function stripQuoteMarkdownTokens(raw: string): string {
  return raw
    .replace(/[*_`~#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchesQuotedSourceExcerpt(
  currentText: string,
  quote: Pick<SelectionQuotePayload, "text" | "startOffset" | "endOffset" | "truncated">
): boolean {
  const normSource = normalizeQuoteSourceText(currentText);
  const normQuote = normalizeQuoteSourceText(quote.text);
  if (!normQuote) return false;
  if (
    Number.isInteger(quote.startOffset) &&
    Number.isInteger(quote.endOffset) &&
    quote.startOffset >= 0 &&
    quote.endOffset >= quote.startOffset &&
    quote.endOffset <= normSource.length
  ) {
    const slice = normalizeQuoteSourceText(normSource.slice(quote.startOffset, quote.endOffset));
    if (slice === normQuote || (quote.truncated && slice.startsWith(normQuote))) return true;
    const flatSlice = normalizeQuoteCompare(slice);
    const flatQuote = normalizeQuoteCompare(normQuote);
    if (flatSlice === flatQuote || (quote.truncated && flatSlice.startsWith(flatQuote))) return true;
  }
  if (normSource.includes(normQuote)) return true;
  if (normalizeQuoteCompare(normSource).includes(normalizeQuoteCompare(normQuote))) return true;
  const strippedQuote = stripQuoteMarkdownTokens(normQuote);
  return strippedQuote.length >= 2 && stripQuoteMarkdownTokens(normSource).includes(strippedQuote);
}

export type QuoteVerificationResult =
  | {
      ok: true;
      sourceText: string;
      domain?: LiteDomain;
      sourceRole?: string;
      hasExternalCitations?: boolean;
      localOnly?: boolean;
    }
  | { ok: false; reason: "revoked" | "version_changed" | "invalid"; message: string };

interface TurnQuoteRow {
  turn_id: string;
  domain: LiteDomain;
  role: string;
  content_md: string;
  citations_json: string;
}

/**
 * Re-verifies a user-selected quote against live desktop state before sending to a model
 * or saving to todos/Loomi. Never leaks restricted source text in error messages.
 */
export function verifySelectionQuote(
  ctx: QuoteVerificationContext,
  quote: SelectionQuotePayload
): QuoteVerificationResult {
  if (!quote || !isValidQuoteSelectionText(quote.text)) {
    return { ok: false, reason: "invalid", message: "引用片段无效或长度不足，请重新划词选择。" };
  }
  if (
    !Number.isFinite(quote.startOffset) ||
    !Number.isFinite(quote.endOffset) ||
    quote.startOffset < 0 ||
    quote.endOffset < quote.startOffset
  ) {
    return { ok: false, reason: "invalid", message: "引用选区范围无效，请重新划词选择。" };
  }

  if (quote.sourceKind === "chat_message") {
    const sessionId = quote.sessionId?.trim();
    if (!sessionId || !ctx.chatDb) {
      return { ok: false, reason: "revoked", message: "所引用对话已不可用，请移除引用后重试。" };
    }
    if (ctx.activeSessionId && sessionId !== ctx.activeSessionId) {
      return {
        ok: false,
        reason: "revoked",
        message: "引用来自其他会话，不能跨会话直接附带，请移除引用后重试。",
      };
    }
    const session = ctx.chatDb.getSession(sessionId);
    if (!session || session.archived) {
      return {
        ok: false,
        reason: "revoked",
        message: "所引用会话已归档、已删除或不可用，请移除引用后重试。",
      };
    }
    const sourceInfo = inspectChatQuoteSources(ctx.loomDb, session);
    const project = ctx.chatDb.getProject?.(session.projectId);
    const isPersonalProject = isPersonalWorkspaceProjectIdOrPath(session.projectId, project?.path);
    const resolvedDomain: LiteDomain | undefined =
      sourceInfo.chatDomains.size === 1
        ? [...sourceInfo.chatDomains][0]
        : sourceInfo.projectDomains.size === 1
          ? [...sourceInfo.projectDomains][0]
          : isPersonalProject
            ? "personal"
            : quote.domain;
    if (ctx.activeDomain) {
      if (quote.domain && quote.domain !== ctx.activeDomain) {
        return {
          ok: false,
          reason: "revoked",
          message: "引用来自其他域，不能跨工作/个人域直接附带，请移除引用后重试。",
        };
      }
      if (sourceInfo.chatDomains.size > 0 && !sourceInfo.chatDomains.has(ctx.activeDomain)) {
        return {
          ok: false,
          reason: "revoked",
          message: "引用来自其他域，不能跨工作/个人域直接附带，请移除引用后重试。",
        };
      }
      if (
        sourceInfo.chatDomains.size === 0 &&
        sourceInfo.projectDomains.size > 0 &&
        !sourceInfo.projectDomains.has(ctx.activeDomain)
      ) {
        return {
          ok: false,
          reason: "revoked",
          message: "引用来自其他域，不能跨工作/个人域直接附带，请移除引用后重试。",
        };
      }
      if (
        sourceInfo.chatDomains.size === 0 &&
        sourceInfo.projectDomains.size === 0 &&
        isPersonalProject &&
        ctx.activeDomain !== "personal"
      ) {
        return {
          ok: false,
          reason: "revoked",
          message: "引用来自其他域，不能跨工作/个人域直接附带，请移除引用后重试。",
        };
      }
    }
    const isLocalOnly =
      sourceInfo.localOnly ||
      Boolean(ctx.localOnlyProjectIds?.has(session.projectId)) ||
      Boolean(ctx.localOnlyChatIds?.has(session.id));
    if (ctx.externalModel && isLocalOnly) {
      return {
        ok: false,
        reason: "revoked",
        message: "所引用内容仅限本机查看，无法随消息发给所选模型。",
      };
    }
    const message = ctx.chatDb.listMessages(sessionId).find((item) => item.id === quote.sourceId);
    if (!message) {
      return { ok: false, reason: "revoked", message: "所引用消息已删除或不可用，请移除引用后重试。" };
    }
    const currentText = extractChatMessageQuotableText(message);
    if (computeQuoteVersionDigest(currentText) !== quote.versionDigest) {
      return {
        ok: false,
        reason: "version_changed",
        message: "所引用原文已变更，请重新划词选择后再发送。",
      };
    }
    if (!matchesQuotedSourceExcerpt(currentText, quote)) {
      return {
        ok: false,
        reason: "invalid",
        message: "所引用文本与原文不匹配，请重新划词选择。",
      };
    }
    return {
      ok: true,
      sourceText: currentText,
      domain: resolvedDomain,
      sourceRole: message.role,
      localOnly: isLocalOnly,
    };
  }

  if (quote.sourceKind === "loomi_turn") {
    if (!ctx.loomDb) {
      return { ok: false, reason: "revoked", message: "所引用记录的来源已不可用，请移除引用后重试。" };
    }
    const row = ctx.loomDb
      .prepare("SELECT turn_id, domain, role, content_md, citations_json FROM agent_turns WHERE turn_id=?")
      .get(quote.sourceId) as TurnQuoteRow | undefined;
    if (!row || !permitted(ctx.loomDb, row, false)) {
      return {
        ok: false,
        reason: "revoked",
        message: "所引用内容的来源权限已撤回或已清除，请移除引用后重试。",
      };
    }
    if (
      (ctx.activeDomain && row.domain !== ctx.activeDomain) ||
      (quote.domain && quote.domain !== row.domain)
    ) {
      return {
        ok: false,
        reason: "revoked",
        message: "引用来自其他域，不能跨工作/个人域直接附带，请移除引用后重试。",
      };
    }
    const turnLocalOnly = !permitted(ctx.loomDb, row, true);
    if (ctx.externalModel && turnLocalOnly) {
      return {
        ok: false,
        reason: "revoked",
        message: "所引用内容仅限本机查看，无法随消息发给所选模型。",
      };
    }
    const currentText = normalizeQuoteSourceText(String(row.content_md ?? ""));
    if (computeQuoteVersionDigest(currentText) !== quote.versionDigest) {
      return {
        ok: false,
        reason: "version_changed",
        message: "所引用原文已变更，请重新划词选择后再发送。",
      };
    }
    if (!matchesQuotedSourceExcerpt(currentText, quote)) {
      return {
        ok: false,
        reason: "invalid",
        message: "所引用文本与原文不匹配，请重新划词选择。",
      };
    }
    const hasExternalCitations = Boolean(
      row.citations_json &&
        row.citations_json !== "[]" &&
        ctx.loomDb
          .prepare(
            "SELECT 1 FROM json_each(?) j JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId') WHERE o.origin_class!='owner' LIMIT 1"
          )
          .get(row.citations_json)
    );
    return {
      ok: true,
      sourceText: currentText,
      domain: row.domain,
      sourceRole: row.role,
      hasExternalCitations,
      localOnly: turnLocalOnly,
    };
  }

  return { ok: false, reason: "invalid", message: "不支持的引用来源类型。" };
}

export function assertVerifiedQuoteAttachments(
  ctx: QuoteVerificationContext,
  attachments: readonly PromptAttachment[] | undefined
): void {
  if (!attachments?.length) return;
  for (const att of attachments) {
    if (att.kind !== "quote") continue;
    if (!att.quote) {
      throw new Error("引用附件缺少原文定位信息，请重新划词选择。");
    }
    const verdict = verifySelectionQuote(ctx, att.quote);
    if (!verdict.ok) {
      throw new Error(verdict.message);
    }
  }
}

export async function saveVerifiedSelectionQuote(
  rt: MainRuntime,
  store: LoomLiteDb,
  input: SelectionQuoteSaveRequest
): Promise<SelectionQuoteSaveResult> {
  const verdict = verifySelectionQuote(
    {
      chatDb: rt.db,
      loomDb: store.db,
      activeDomain: input.domain,
      externalModel: false,
    },
    input.quote
  );
  if (!verdict.ok) {
    return {
      ok: false,
      target: input.target,
      domain: input.domain,
      error: verdict.message,
      reason: verdict.reason,
    };
  }

  const excerpt = input.quote.text.trim();
  const title = quoteAttachmentTitle(input.quote);
  const now = Date.now();

  if (input.target === "todo") {
    const todoExternalVerdict = verifySelectionQuote(
      {
        chatDb: rt.db,
        loomDb: store.db,
        activeDomain: input.domain,
        externalModel: true,
      },
      input.quote
    );
    const todoChatSessId =
      input.quote.sourceKind === "chat_message" ? input.quote.sessionId?.trim() : undefined;
    const todoChatSess = todoChatSessId ? rt.db.getSession(todoChatSessId) : null;
    const todoLocalOnly =
      !todoExternalVerdict.ok ||
      Boolean(todoChatSess && inspectChatQuoteSources(store.db, todoChatSess).localOnly);
    const workId = createManual(
      store,
      {
        op: "create",
        requestId: input.requestId,
        title,
        domain: input.domain,
      },
      now,
      {
        note: excerpt,
        projectId: input.projectId,
        local: todoLocalOnly,
      }
    );
    return {
      ok: true,
      target: "todo",
      domain: input.domain,
      id: workId,
      title,
    };
  }

  const isExternalClip =
    verdict.sourceRole !== "user" ||
    Boolean(verdict.hasExternalCitations) ||
    /\bhttps?:\/\/\S+/i.test(excerpt);
  const captureRole: CaptureRole = isExternalClip ? "external_clip" : "owner_note";

  const externalVerdict = verifySelectionQuote(
    {
      chatDb: rt.db,
      loomDb: store.db,
      activeDomain: input.domain,
      externalModel: true,
    },
    input.quote
  );
  const chatSessionId = input.quote.sourceKind === "chat_message" ? input.quote.sessionId?.trim() : undefined;
  const chatSession = chatSessionId ? rt.db.getSession(chatSessionId) : null;
  const localOnlyChatSource = Boolean(
    chatSession && inspectChatQuoteSources(store.db, chatSession).localOnly
  );
  if (!externalVerdict.ok || verdict.localOnly || localOnlyChatSource) {
    const localSourceId = `owner:${input.domain}:local`;
    const externalObject = `quote:${key(input.requestId)}`;
    const localId = store.tx(() => {
      store.source({
        source_id: localSourceId,
        domain: input.domain,
        category: "agent_decision",
        collection_state: "active",
        access_tier: "local_only",
        project_scope_id: null,
      });
      const existing = store.db
        .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object=? AND active=1")
        .get(localSourceId, externalObject) as { original_id?: string } | undefined;
      if (existing?.original_id) return existing.original_id;
      const origId = store.ingest({
        source_id: localSourceId,
        domain: input.domain,
        external_object: externalObject,
        version_stamp: key(excerpt, captureRole),
        title,
        raw_text: excerpt,
        locator: externalObject,
        origin_class: captureRole === "external_clip" ? "group_or_cc" : "owner",
        metadata_json: JSON.stringify(
          captureRole === "external_clip" ? { captureRole: "external_clip" } : {}
        ),
        observed_at: now,
        occurred_at: now,
        ingest_status: "processed",
      });
      store.fact(
        {
          domain: input.domain,
          fact_kind: "event",
          basis_kind: captureRole === "external_clip" ? "evidence" : "owner",
          topic_key: title,
          narrative: excerpt,
          valid_from: now,
          citations_json: JSON.stringify([{ originalId: origId, quote: excerpt.slice(0, 240) }]),
        },
        now,
        { invalidate: false }
      );
      return origId;
    });
    return {
      ok: true,
      target: "loomi",
      domain: input.domain,
      id: localId,
      title,
    };
  }

  const workspace = input.projectId ? rt.db.getProject(input.projectId) : null;
  const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
  const { result } = await saveQuickInboxCapture({
    dataDir: rt.dataDir,
    projectId: GLOBAL_LOOM_ID,
    projectRoot: workspace?.path ?? null,
    workspaceId: workspace?.id ?? null,
    allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
    protectedFilePatterns: policy?.protectedFilePatterns,
    captureRole,
    input: {
      projectId: input.projectId,
      domainScope: input.domain,
      text: excerpt,
    },
    ownerPrincipal: null,
  });
  if (!result.ok) {
    return {
      ok: false,
      target: "loomi",
      domain: input.domain,
      error: result.error || "存入 Loomi 失败",
    };
  }
  rt.loomCore.captureSaved(input.domain, result.entryId);
  return {
    ok: true,
    target: "loomi",
    domain: input.domain,
    id: result.entryId,
    title,
  };
}
