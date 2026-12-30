import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import { basename } from "node:path";
import { extractApiProfileId, isApiProviderId } from "@veloom/acp-gateway";
import { check, hash, requireItem } from "@veloom/context-loom/core/Contracts";
import {
  type Preparation,
  type Presentation,
  present,
  presentation,
  verifyFocus,
} from "@veloom/context-loom/lite/ConversationProducts";
import { openLoomiTask } from "@veloom/context-loom/lite/LoomCoordination";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { type LiteIO, original, permitted } from "@veloom/context-loom/lite/LoomWork";
import { documentIdentity } from "@veloom/shared/DocumentReader.js";
import type { LiteFacets, LiteView } from "@veloom/shared/LoomLite.js";
import { estimateModelCostUsd } from "@veloom/shared/ModelRegistry.js";
import { hasInlineSurface, surfaceProgress } from "@veloom/shared/surface/SurfaceStream.js";
import { checkTaskAccess } from "@veloom/shared/TaskAccess.js";
import { extractLegacySummaryFromBlocks } from "@veloom/shared/Timeline.js";
import { isSafeCitationHttpUrl } from "@veloom/shared/WebSearchTypes.js";
import type { Access } from "./CoreAccess.js";
import { conversationContext, presentTool, takeResponse } from "./LoomiContext.js";
import {
  assertInside,
  parseManagedLoomiWorkspaceId,
  prepareFiles,
  releaseEmptyWorkspace,
  turnProject,
  writtenProducts,
} from "./LoomiFiles.js";
import { recheckAnswer } from "./LoomiRecheck.js";
import type { ChatInput, ForegroundRun } from "./LoomiRuns.js";
import {
  isLocalOnlyModelEndpoint,
  loomiScopeSessionKey,
  runInLoomiScopePool,
  touchLoomiApiScope,
} from "./LoomiSessionPool.js";
import { ensureLiveSession, requestDirectPermission } from "./MainAcpSession.js";
import { buildPromptBlocks } from "./MainPromptBuilder.js";
import { closeLiveSession, electronFetch, extractAcpPromptUsage, type MainRuntime } from "./MainRuntime.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { assertVerifiedQuoteAttachments } from "./SelectionQuoteHost.js";
import {
  apiPrompt,
  executeDirect,
  executeNative,
  openDirectWorkspace,
  type TurnModel,
} from "./SharedTurn.js";
import {
  canonicalLoomiWebSearchScope,
  hasLocalOnlyTurnMaterial,
  prepareTurnWebSearch,
} from "./WebSearchTurnRuntime.js";

export function foregroundModels(access: Access): LiteView["models"] {
  return (access.options.engines ?? []).flatMap((e) =>
    e.models.map((m) => ({
      providerId: e.id,
      modelId: m,
      modes: e.modes,
      currentModeId: e.currentModeId,
      label: m === "default" ? e.label : e.label + " · " + m,
    }))
  );
}
export function foregroundModel(rt: MainRuntime, r: ChatInput, access: Access): TurnModel | null {
  const p = rt.cachedPreferences;
  const providerId = r.providerId || p.defaultProviderId || access.options.provider;
  const model =
    (r.providerId ? r.modelId : p.defaultProviderId ? p.defaultModelId : access.options.model) || null;
  if (!providerId) return null;
  const engine = access.options.engines?.find((e) => e.id === providerId);
  if (!engine && !r.providerId) return null;
  check(engine, "所选前台引擎不可用，请核对模型设置");
  const modelId = model === "default" && !isApiProviderId(providerId) ? null : model;
  checkTaskAccess(r.access, providerId, modelId);
  if (r.modeId)
    check(
      !isApiProviderId(providerId) && engine.modes?.some((m) => m.value === r.modeId),
      "官方模式已变化，请重新选择"
    );
  return {
    providerId,
    modelId,
    ...(r.modeId ? { modeId: r.modeId } : {}),
    thoughtLevel:
      providerId === p.defaultProviderId && modelId === (p.defaultModelId ?? null)
        ? (p.defaultThoughtLevel ?? null)
        : null,
  };
}
const status: Record<string, string> = {
  veloom_read_document: "正在读取材料",
  read_project_file: "正在读取文件",
  search_project_files: "正在检索项目",
  web_search: "正在搜索公开网页",
  web_fetch: "正在查阅网页",
  veloom_run_command: "正在执行命令",
  veloom_loom_search: "正在查阅记忆",
  veloom_loom_work: "正在核对进展",
  veloom_present: "正在整理成果",
  veloom_generate_docx: "正在撰写文档",
  veloom_generate_xlsx: "正在生成表格",
  veloom_generate_pptx: "正在制作演示文稿",
  veloom_edit_xlsx: "正在修订表格",
  veloom_edit_docx: "正在修订文档",
  edit_project_file: "正在修改文件",
  write_project_file: "正在写入文件",
  veloom_read_skill: "正在查阅技能",
  veloom_read_pdf: "正在读取 PDF",
};

export function computeLoomiExecutionScopes(params: {
  providerId: string;
  modelId: string | null | undefined;
  thoughtLevel: string | null | undefined;
  modeId?: string | null;
  credentialFingerprint: string | null;
  projectScope: [string, string] | null;
  domain: LiteView["turns"][number]["domain"];
  ownerName: string;
  bindings: Access["auth"]["bindings"];
  paused?: readonly string[];
}): { poolSessionKey: string; historyGrantScope: string; legacyScope: string } {
  const poolScope = hash(
    "conversation-pool-scope",
    params.providerId,
    params.modelId ?? null,
    params.thoughtLevel ?? null,
    params.modeId ?? null,
    params.credentialFingerprint,
    params.projectScope,
    params.domain,
    params.ownerName,
    params.bindings,
    params.paused
  );
  const historyGrantScope = hash(
    "conversation-grant-scope",
    params.providerId,
    params.credentialFingerprint,
    params.projectScope,
    params.domain,
    params.ownerName,
    params.bindings
  );
  const legacyScope = hash(
    "conversation-scope",
    params.providerId,
    params.modelId ?? null,
    params.thoughtLevel ?? null,
    params.credentialFingerprint,
    params.projectScope,
    params.domain,
    params.ownerName,
    params.bindings,
    params.paused
  );
  return {
    poolSessionKey: loomiScopeSessionKey(poolScope),
    historyGrantScope,
    legacyScope,
  };
}

export async function executeLoomi(
  rt: MainRuntime,
  store: LoomLiteDb,
  io: LiteIO,
  r: ChatInput,
  run: ForegroundRun,
  input: Preparation,
  access: Access,
  latest: () => Promise<Access>,
  model: TurnModel,
  popup: boolean
) {
  run.connect();
  const { sessionId } = run;
  const signal = io.signal ?? run.signal;
  const { ctx } = input;
  const focus = verifyFocus(input.selected.length === 1 ? input.selected[0] : undefined, r);
  const project = await turnProject(rt, r, focus, popup);
  const managedWorkspace = parseManagedLoomiWorkspaceId(project.id);
  const managed = Boolean(managedWorkspace);
  const isLocalOnlyProject =
    !managed &&
    access.auth.bindings.some((b) => b.category === "workspace" && b.account === project.id && b.localOnly);
  const profileId = isApiProviderId(model.providerId) ? extractApiProfileId(model.providerId) : undefined;
  const selectedProfile = profileId
    ? requireItem(
        (await rt.configStore.listApiProfiles()).find((p) => p.id === profileId && p.enabled),
        "前台模型不可用"
      )
    : undefined;
  const isCloudModel = selectedProfile ? !isLocalOnlyModelEndpoint(selectedProfile.baseUrl) : true;
  if (isLocalOnlyProject && isCloudModel) {
    const allowedLocalOnly = await requestDirectPermission(
      rt,
      sessionId,
      {
        kind: "read",
        title: "允许云端模型访问仅本机项目",
        summary: `项目「${project.name}」在视野设置中标记为「仅本机」。允许后仅本轮前台对话可由云端模型读取，不会加入后台定期巡检。`,
        onceOnly: true,
        permKey: `local_only_cloud::${project.id}`,
      },
      signal
    );
    check(allowedLocalOnly, "该项目已设为仅本机，已取消发送至云端模型");
  }
  const expected = selectedProfile ? hash(selectedProfile) : undefined;
  const credentialFingerprint = selectedProfile
    ? hash(selectedProfile.baseUrl, selectedProfile.apiKey, selectedProfile.headers)
    : null;
  const { poolSessionKey, historyGrantScope, legacyScope } = computeLoomiExecutionScopes({
    providerId: model.providerId,
    modelId: model.modelId,
    thoughtLevel: model.thoughtLevel,
    modeId: model.modeId ?? null,
    credentialFingerprint,
    projectScope: managed ? null : [project.id, project.path],
    domain: ctx.domain,
    ownerName: access.auth.selection.name,
    bindings: access.auth.bindings,
    paused: access.auth.selection.paused,
  });
  run.bind(historyGrantScope, project.id);
  const context = conversationContext(
    store,
    io,
    r,
    input,
    { historyGrantScope, legacyScope, isCloudModel },
    managedWorkspace
  );
  const verifyCardArtifacts = async (cardFacets?: LiteFacets) => {
    for (const p of cardFacets?.artifacts ?? []) {
      if (!p.filePath || !p.digest) continue;
      const path = await assertInside(p.filePath, project.path);
      const identity = await documentIdentity(path, signal);
      check(identity.revision === p.digest, "原成果已被修改，请重新选择最新版");
    }
  };
  const localOnlyProjectIds = new Set(
    access.auth.bindings.filter((b) => b.category === "workspace" && b.localOnly).map((b) => b.account)
  );
  const localOnlyChatIds = new Set(
    access.auth.bindings.filter((b) => b.category === "chat" && b.localOnly).map((b) => b.account)
  );
  const quoteVerifyCtx = {
    chatDb: rt.db,
    loomDb: store.db,
    activeDomain: ctx.domain,
    localOnlyProjectIds,
    localOnlyChatIds,
    externalModel: isCloudModel,
  };
  await verifyCardArtifacts(context.focus);
  assertVerifiedQuoteAttachments(quoteVerifyCtx, r.attachments);
  if (r.attachments?.length) run.update("正在读取 " + r.attachments[0].name);
  let task: ReturnType<typeof openLoomiTask> | undefined;
  const written: string[] = [];
  let operated = false;
  let retainedOutput = false;
  const files = await prepareFiles(rt, project, r, popup, signal);
  try {
    const { documentScopes, sessionAuthorizedPaths } = files;
    const safeAttachments = [...files.safeAttachments, ...context.background];
    const settings = rt.liveSessionRevision;
    const verify = async () => {
      signal.throwIfAborted();
      assertVerifiedQuoteAttachments(quoteVerifyCtx, r.attachments);
      const current = await latest();
      check(
        current.enabled &&
          current.auth.revision === access.auth.revision &&
          rt.liveSessionRevision === settings &&
          hash(current.auth.bindings) === hash(access.auth.bindings),
        "来源或工具授权已更新，请重新核对"
      );
      if (expected)
        check(
          hash((await rt.configStore.listApiProfiles()).find((p) => p.id === profileId)) === expected,
          "模型账户已变化，已停止传输"
        );
      if (!managed) {
        const liveProject = rt.db.listProjects().find((p) => p.id === project.id);
        check(liveProject?.path === project.path, "项目已变化");
      }
      signal.throwIfAborted();
    };
    const instructions =
      context.instructions +
      (managed ? "\n当前是应用托管的临时目录。成果可直接在此生成，不冒充已保存到用户项目。" : "");
    let changedAfterStaging = false;
    const updates = (includeStaged = false, deliveredToModel = false) => {
      const changes = task?.take(ctx, includeStaged);
      if (changes)
        for (const o of changes) {
          const idx = Number(o.id.slice(1)) - 1;
          const item = ctx.os[idx];
          if (!item) continue;
          if (deliveredToModel) {
            ctx.evidenceScope?.markOriginalShown(o.id, idx, item, o.text);
            if (!context.sources.some((s) => s.originalId === item.original_id)) {
              context.sources.push({ originalId: item.original_id });
            }
          }
        }
      return changes;
    };
    const attachUpdate = (output: string) => {
      const fresh = updates(false, true);
      if (fresh && (submitted || written.length)) changedAfterStaging = true;
      return !fresh ? output : output + "\n" + JSON.stringify({ loomiChanges: fresh });
    };
    const loom = async (name: string, query: string) => {
      await verify();
      return attachUpdate(await context.loom(name, query));
    };
    const common = {
      rt,
      sessionId,
      project,
      trimmed: r.text,
      signal,
      sessionAuthorizedPaths,
      documentScopes,
    };
    const start = Date.now();
    let roundStart = start;
    const usage = {
      providerId: model.providerId,
      modelId: model.modelId,
      source: "loom_manual" as const,
      projectId: managed ? null : project.id,
    };
    let text = "",
      submitted: Presentation | undefined;
    const notices: string[] = [];
    task = openLoomiTask(store, ctx.domain, access.auth.revision);
    await verify();
    const hasLocalOnlyAttachments = await hasLocalOnlyTurnMaterial(rt, project.id, safeAttachments);
    const hasLocalOnlySelectedOrCtx = () =>
      isLocalOnlyProject ||
      hasLocalOnlyAttachments ||
      context.usedLocalOnly() ||
      input.selected.some((c) => !permitted(store.db, c, true)) ||
      ctx.facts.some((f) => !permitted(store.db, f, true)) ||
      ctx.os.some((o, idx) => idx > 0 && !original(store.db, o.original_id, ctx.domain, true));
    if (selectedProfile) {
      const profile = selectedProfile;
      assertApiProfileCredentialsAvailable(profile, "chat");
      const modelId = model.modelId || profile.defaultModel || profile.models[0];
      checkTaskAccess(r.access, model.providerId, modelId);
      const loomiWebScope = canonicalLoomiWebSearchScope(
        "loomi:chat",
        managed ? "loomi-managed" : project.id
      );
      let pendingToolSearchCount = 0;
      let pendingNativeSearchCount = 0;
      const webCitations: Array<{ title: string; url: string }> = [];
      const seenWebCitationUrls = new Set<string>();
      const recordGrounding = (g: import("@veloom/shared/WebSearchTypes.js").WebSearchGroundingPayload) => {
        if (g.channelKind === "native") {
          pendingNativeSearchCount = Math.max(pendingNativeSearchCount, Math.max(0, g.searchCount));
        } else {
          pendingToolSearchCount += Math.max(0, g.searchCount);
        }
        if (g.fallbackUsed && g.fallbackNote && !notices.includes(g.fallbackNote)) {
          notices.push(g.fallbackNote);
        }
        if (g.unverifiedNotice && !notices.includes(g.unverifiedNotice)) {
          notices.push(g.unverifiedNotice);
        }
        if (g.persistAllowed !== false) {
          for (const cite of g.citations) {
            if (!isSafeCitationHttpUrl(cite.url) || seenWebCitationUrls.has(cite.url)) continue;
            seenWebCitationUrls.add(cite.url);
            webCitations.push({ title: cite.title || cite.url, url: cite.url });
          }
        }
      };
      const localOnlyTurnMaterial = hasLocalOnlySelectedOrCtx();
      const preparedWebSearch = await prepareTurnWebSearch({
        rt,
        sessionId: loomiWebScope.sessionId,
        projectId: loomiWebScope.projectId,
        providerId: model.providerId,
        modelId,
        profile,
        foreground: true,
        access: r.access,
        request: r.webSearch,
        localOnlyMaterial: localOnlyTurnMaterial,
        // Loomi turns are persisted into Loom SQLite & FTS; Gemini non-persistable grounding is disabled here
        // unless display-only ephemeral surface is active (ToS compliance).
        displayCompliant: false,
        onGrounding: recordGrounding,
      });
      if (preparedWebSearch.plan.forcedSearchModelWarning) {
        throw new Error(preparedWebSearch.plan.forcedSearchModelWarning);
      }
      const blocks = await buildPromptBlocks(rt, {
        text: r.text,
        projectRoot: project.path,
        projectId: project.id,
        attachments: safeAttachments,
        authorizedLocalPaths: sessionAuthorizedPaths,
        signal,
        protectedFilePatterns: files.protectedFilePatterns,
        assertInsideProject: assertInside,
        model: modelId,
      });
      run.update("正在连接模型");
      const recordUsage = (u: import("@veloom/shared/Types.js").UsageInfo) => {
        const nowMs = Date.now();
        const durationMs = Math.max(0, nowMs - roundStart);
        roundStart = nowMs;
        const roundSearchCount =
          pendingToolSearchCount + Math.max(u.searchCount ?? 0, pendingNativeSearchCount);
        pendingToolSearchCount = 0;
        pendingNativeSearchCount = 0;
        try {
          const hasUpstreamCost =
            typeof u.cost?.amount === "number" && Number.isFinite(u.cost.amount) && u.cost.amount > 0;
          const estUsd =
            !hasUpstreamCost && (u.inputTokens ?? 0) + (u.outputTokens ?? 0) > 0
              ? estimateModelCostUsd(modelId, {
                  inputTokens: u.inputTokens ?? 0,
                  outputTokens: u.outputTokens ?? 0,
                  cachedTokens: u.cachedTokens ?? 0,
                })
              : null;
          rt.db.recordUsageEvent({
            ...usage,
            modelId,
            tokensReported: true,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            thoughtTokens: u.thoughtTokens,
            cachedTokens: u.cachedTokens,
            totalTokens: u.totalTokens ?? u.used,
            contextUsed: u.used,
            contextSize: u.size,
            costAmount: hasUpstreamCost ? u.cost?.amount : estUsd && estUsd > 0 ? estUsd : undefined,
            costCurrency: hasUpstreamCost ? u.cost?.currency : estUsd && estUsd > 0 ? "USD" : undefined,
            costEstimated: !hasUpstreamCost && Boolean(estUsd && estUsd > 0),
            actorKind: "loomi",
            searchCount: roundSearchCount,
            durationMs,
          });
        } catch {
          // Ignore usage DB write errors so the foreground reply is never lost.
        }
      };
      const guardedFetch: typeof fetch = async (url, init) => {
        await verify();
        return electronFetch(url, init);
      };
      const { toolset, systemParts } = await openDirectWorkspace({
        reviewConnection: { profile, fetchImpl: guardedFetch, onUsage: recordUsage },
        providerId: model.providerId,
        ...common,
        approvalCacheKey: sessionId,
        access: r.access,
        modelId,
        verify,
        turnWrittenFiles: written,
        loom,
        managed: managed && !context.focus?.execution,
        webSearch: preparedWebSearch.workspaceBinding,
      });
      try {
        if (toolset.mcpWarnings.length) notices.push("部分外部工具未连接");
        const panel = surfaceProgress();
        const wrapLoomiExecuteTool = (
          innerExecuteTool: typeof toolset.executeTool
        ): typeof toolset.executeTool => {
          return async (name, args) => {
            await verify();
            run.update(status[name] ?? "正在调用已授权工具");
            if (name === presentTool.name) {
              try {
                submitted = context.validate(args);
                return {
                  outputText: attachUpdate("已暂存。请简短总结，不要重复列出成果。尚未执行任何交付或外发。"),
                };
              } catch (e) {
                return { isError: true, outputText: e instanceof Error ? e.message : "成果格式无效" };
              }
            }
            operated = true;
            const before = written.length;
            const output = await innerExecuteTool(name, args);
            const saved = written.slice(before);
            for (const path of saved) run.receipt("已写入 " + basename(path));
            if (saved.length && managed && !context.focus?.execution)
              run.saved(await writtenProducts(rt, project, saved));
            return { ...output, outputText: attachUpdate(output.outputText) };
          };
        };
        const loomiExecuteTool = wrapLoomiExecuteTool(toolset.executeTool);
        const result = await executeDirect(rt, model, profile, {
          chatSessionKey: run.sessionId,
          systemPrompt: [...systemParts, instructions].join("\n\n"),
          messages: [apiPrompt(blocks)],
          tools: [...toolset.tools, presentTool],
          getTools: () => [...toolset.getTools(), presentTool],
          nativeSearch: preparedWebSearch.nativeSearchOptions(async (svc) => {
            const rebuilt = await toolset.activateFallbackSearch(svc);
            if (!rebuilt) return null;
            return {
              ...rebuilt,
              tools: [...rebuilt.tools, presentTool],
              executeTool: wrapLoomiExecuteTool(rebuilt.executeTool),
            };
          }),
          signal,
          fetchImpl: guardedFetch,
          executeTool: loomiExecuteTool,
          callbacks: {
            onTextDelta: (t) => {
              text += t;
              const label = panel(t);
              if (label) run.update(label);
            },
            onToolCall: () => {
              text = "";
            },
            onStage: (stage) => {
              if (stage === "responding" || stage === "thinking") run.update("正在整理结果");
            },
            onMaterialProgress: (p) => {
              run.checkpoint(p);
              if (!p.complete) run.update("正在核对剩余材料");
            },
            onWebGrounding: recordGrounding,
            onUsage: recordUsage,
          },
        });
        if (webCitations.length > 0) {
          const refsLine =
            "参考网页来源：" +
            webCitations
              .slice(0, 6)
              .map((c, idx) => `[${idx + 1}] [${c.title.replace(/[[\]]/g, "")}](${c.url})`)
              .join(" · ");
          notices.push(refsLine);
        }
        check(result.stopReason !== "cancelled", "已停止");
        checkTurnCompletion(result.stopReason);
      } catch (e) {
        if ((!written.length && !submitted) || signal.aborted) throw e;
        notices.push("总结未完成，已保留生成的成果");
      } finally {
        await toolset.dispose().catch(() => {});
        rt.apiSessionApprovedPermissions?.delete(sessionId);
        touchLoomiApiScope(rt, poolSessionKey);
      }
    } else {
      await runInLoomiScopePool(rt, poolSessionKey, signal, async () => {
        const unbind = run.bindSession(poolSessionKey);
        let entry: Awaited<ReturnType<typeof ensureLiveSession>> | undefined;
        try {
          entry = await ensureLiveSession(rt, poolSessionKey, true, true, signal, {
            model,
            project,
            loom,
            verify,
          });
          entry.activeEventSessionId = sessionId;
          await verify();
          const result = await executeNative({
            ...common,
            sessionId,
            liveSessionKey: poolSessionKey,
            entry,
            safeAttachments,
            prior: [],
            instructions,
            strictProjectFiles: true,
            verifyAcp: verify,
            onMaterialProgress: run.checkpoint,
          }).finally(async () => {
            const paths = [...entry!.turnWrittenFiles];
            for (const path of paths) run.receipt("已写入 " + basename(path));
            if (paths.length && managed && !context.focus?.execution)
              run.saved(await writtenProducts(rt, project, paths));
          });
          const summary = extractLegacySummaryFromBlocks(entry.currentBlocks);
          text = summary.content;
          operated = Boolean(summary.toolCalls?.length);
          written.push(...entry.turnWrittenFiles);
          try {
            rt.db.recordUsageEvent({
              ...usage,
              ...extractAcpPromptUsage(result, entry.lastTurnUsage),
              durationMs: Date.now() - start,
              modelId: model.modelId || entry.configState?.currentModelId,
              cumulativeCostSessionId: entry.client.sessionId,
            });
          } catch {
            // Ignore usage DB write errors so the foreground reply is never lost.
          }
          check(result.stopReason !== "cancelled", "已停止");
          checkTurnCompletion(result.stopReason);
        } catch (err) {
          if (signal.aborted || !entry?.client.isConnected) {
            await closeLiveSession(rt, poolSessionKey).catch(() => {});
          }
          throw err;
        } finally {
          if (entry) {
            entry.activeEventSessionId = undefined;
            entry.approvedPermissionKeys.clear();
          }
          rt.apiSessionApprovedPermissions.delete(poolSessionKey);
          rt.onComputerUseTurnEnded?.(poolSessionKey);
          unbind();
        }
      });
    }
    await verify();
    const targetPrevious = context.previous();
    if (
      targetPrevious &&
      targetPrevious.card_id !== (input.selected.length === 1 ? input.selected[0]?.card_id : undefined)
    ) {
      await verifyCardArtifacts(JSON.parse(targetPrevious.facets_json) as LiteFacets);
    }
    const artifacts = await writtenProducts(rt, project, written);
    let raw = takeResponse(text, submitted, context.validate);
    if (raw.setting && (raw.facets || operated || written.length || !input.standalone)) {
      raw = presentation.parse({ answer: "请单独告诉我需要调整的设置。本次没有改动设置。" });
    }
    if (!raw.answer && !raw.setting) raw.answer = raw.facets || artifacts.length ? "成果已整理好。" : "";
    if (!raw.answer && !raw.setting) throw new Error("模型未返回可用结果");
    if (raw.answer && raw.answer.length > 900 && !hasInlineSurface(raw.answer)) {
      const result = (raw.facets ??= {});
      if (!result.artifacts?.some((p) => p.content === raw.answer))
        (result.artifacts ??= []).push({ kind: "document", title: "完整答复", content: raw.answer });
      raw.answer = "完整内容已整理在下方，可打开查看。";
    }
    if (notices.length) raw.answer = [raw.answer, ...notices].filter(Boolean).join("\n");
    let output: Awaited<ReturnType<typeof present>>;
    try {
      output = await present(store, io, ctx, access.auth, raw, artifacts, targetPrevious);
    } catch (error) {
      signal.throwIfAborted();
      if (!raw.answer && !artifacts.length) throw error;
      raw = presentation.parse({
        answer: [raw.answer, "部分成果未能核验，相关操作未提交。"].filter(Boolean).join("\n"),
        title: raw.title,
        facets: {
          artifacts: raw.facets?.artifacts?.map((p) => ({ ...p, id: undefined })),
          sensitive: raw.facets?.sensitive,
        },
      });
      output = await present(store, io, ctx, access.auth, raw, artifacts);
    }
    const late = !raw.setting && updates(changedAfterStaging && !!output.facets);
    if (late) {
      let note = "";
      try {
        note = await recheckAnswer(
          rt,
          model,
          selectedProfile,
          r.text,
          raw.answer ?? "",
          late,
          output.facets,
          signal,
          verify
        );
      } catch {
        signal.throwIfAborted();
        note = "处理期间收到新材料，尚未核对其对本次结果的影响。";
      }
      if (updates()) note = [note, "复核期间又有新材料，尚未计入本次结果。"].filter(Boolean).join("\n");
      if (note) raw.answer = [raw.answer, note].filter(Boolean).join("\n");
    }
    if (output.facets) {
      retainedOutput = true;
      output.facets.execution = {
        ...(managedWorkspace ? { workspace: managedWorkspace } : { projectId: project.id }),
        previousCardId: output.previous?.card_id,
        scope: historyGrantScope,
      };
    }
    if (
      ctx.os[0]?.original_id &&
      (raw.workOps.length > 0 ||
        raw.memoryOps.length > 0 ||
        artifacts.length > 0 ||
        Boolean(output.facets?.filePlans?.length))
    ) {
      store.db
        .prepare(
          "UPDATE originals SET metadata_json=json_remove(metadata_json,'$.question') WHERE original_id=?"
        )
        .run(ctx.os[0].original_id);
    }
    const finalTurnLocalOnly = hasLocalOnlySelectedOrCtx();
    output.references.push(...context.sources);
    await verify();
    return { ...output, outcome: raw, title: raw.title, localOnly: finalTurnLocalOnly };
  } finally {
    task?.close();
    if (managed && !operated && !written.length && !retainedOutput && !context.focus?.execution) {
      releaseEmptyWorkspace(rt, project);
    }
    files.release();
  }
}
