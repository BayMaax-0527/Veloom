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
import {
  LOOM_SEARCH_TOOL_NAME,
  LOOM_WATCH_TOOL_NAME,
  LOOM_WORK_TOOL_NAME,
  LOOMI_PRESENT_TOOL_NAME,
  LOOMI_SETTINGS_TOOL_NAME,
  type LoomiSettingsAction,
} from "@veloom/shared/LoomTools.js";
import { estimateModelCostUsd } from "@veloom/shared/ModelRegistry.js";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { hasInlineSurface, surfaceProgress } from "@veloom/shared/surface/SurfaceStream.js";
import { checkTaskAccess } from "@veloom/shared/TaskAccess.js";
import { extractLegacySummaryFromBlocks } from "@veloom/shared/Timeline.js";
import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import { isSafeCitationHttpUrl } from "@veloom/shared/WebSearchTypes.js";
import type { Access } from "./CoreAccess.js";
import { createDynamicToolPiiShield } from "./EgressLedgerService.js";
import {
  buildLoomiDirectTools,
  conversationContext,
  isLoomiControlOnlyToolCall,
  takeResponse,
} from "./LoomiContext.js";
import {
  assertInside,
  parseManagedLoomiWorkspaceId,
  prepareFiles,
  releaseEmptyWorkspace,
  turnProject,
  writtenProducts,
} from "./LoomiFiles.js";
import { recheckAnswer } from "./LoomiRecheck.js";
import { isLoomiReplication, loomiReplicationContext, rememberLoomiInputs } from "./LoomiReplication.js";
import type { ChatInput, ForegroundRun } from "./LoomiRuns.js";
import {
  computeLoomiExecutionScopes,
  isLocalOnlyModelEndpoint,
  runInLoomiScopePool,
  touchLoomiApiScope,
} from "./LoomiSessionPool.js";
import {
  createLoomiAcpForegroundHooks,
  getLoomiPersistedSuites,
  LOOMI_TOOL_STATUS,
} from "./LoomiToolHandlers.js";
import { ensureLiveSession, requestDirectPermission } from "./MainAcpSession.js";
import { buildPromptBlocks } from "./MainPromptBuilder.js";
import { closeLiveSession, electronFetch, extractAcpPromptUsage, type MainRuntime } from "./MainRuntime.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { currentReplicationInputs, replicationPythonArgs } from "./ReplicationPrompt.js";
import { assertVerifiedQuoteAttachments } from "./SelectionQuoteHost.js";
import {
  apiPrompt,
  executeDirect,
  executeNative,
  openDirectWorkspace,
  type TurnModel,
} from "./SharedTurn.js";
import {
  collectAttachmentTexts,
  collectMatchedProtectedPaths,
  resolveConfiguredPrivacyTarget,
} from "./TurnPrivacyRouter.js";
import {
  isExternalLoomOriginal,
  LOOM_PREINJECTED_EXTERNAL_TAINT_SOURCE,
  LOOM_SEARCH_EXTERNAL_TAINT_SOURCE,
} from "./TurnTaintGuard.js";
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
export { computeLoomiExecutionScopes };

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
  const written: string[] = [];
  const round = (request: ChatInput) =>
    executeLoomiRound(rt, store, io, request, run, input, access, latest, model, popup, written);
  let result = await round(r);
  while (isLoomiReplication(run.sessionId) && !run.hasFollowup?.()) {
    (io.signal ?? run.signal).throwIfAborted();
    const text = rt.goalDriver.takeForegroundRound(run.sessionId);
    if (!text) break;
    result = await round({ ...r, text, attachments: undefined, selectedSkillId: undefined });
  }
  return result;
}

async function executeLoomiRound(
  rt: MainRuntime,
  store: LoomLiteDb,
  io: LiteIO,
  r: ChatInput,
  run: ForegroundRun,
  input: Preparation,
  access: Access,
  latest: () => Promise<Access>,
  model: TurnModel,
  popup: boolean,
  written: string[]
) {
  const { sessionId } = run;
  const previous = await loomiReplicationContext(rt, store.db, sessionId, r);
  if (previous?.restored.length) r = { ...r, attachments: [...previous.restored, ...(r.attachments ?? [])] };
  const signal = io.signal ?? run.signal;
  const { ctx } = input;
  const focus = verifyFocus(input.selected.length === 1 ? input.selected[0] : undefined, r);
  const explicitProjectId =
    focus?.execution?.projectId ?? (focus?.execution?.workspace ? undefined : r.projectId);
  const explicitProject = explicitProjectId ? await turnProject(rt, r, focus, popup) : undefined;
  const isLocalOnlyProject =
    Boolean(explicitProject) &&
    access.auth.bindings.some(
      (b) => b.category === "workspace" && b.account === explicitProject!.id && b.localOnly
    );
  const allProfiles = await rt.configStore.listApiProfiles();
  const privacyModeEnabled = isPrivacyModeEnabled(rt.cachedPreferences);
  const initialAttachments = r.attachments ?? [];
  const initialProtectedPatterns =
    privacyModeEnabled && initialAttachments.length && rt.configStore.getPermissionPolicy
      ? (await rt.configStore.getPermissionPolicy().catch(() => null))?.protectedFilePatterns
      : undefined;
  const initialAttachPaths = initialAttachments.map((a) => a.path ?? "").filter(Boolean);
  const initialHasLocalOnly =
    isLocalOnlyProject ||
    input.selected.some((c) => !permitted(store.db, c, true)) ||
    ctx.facts.some((f) => !permitted(store.db, f, true)) ||
    ctx.os.some((o, idx) => idx > 0 && !original(store.db, o.original_id, ctx.domain, true)) ||
    (privacyModeEnabled &&
      initialAttachments.length > 0 &&
      (await hasLocalOnlyTurnMaterial(rt, explicitProject?.id ?? "", initialAttachments)));
  const loomiNeedsPrivacy =
    privacyModeEnabled &&
    evaluatePrivacySignals({
      texts: [r.text, ...collectAttachmentTexts(initialAttachments)],
      hasLocalOnlyMaterial: initialHasLocalOnly,
      matchedProtectedPaths: collectMatchedProtectedPaths(initialAttachPaths, initialProtectedPatterns),
    }).isPrivate;
  let effectiveModel = model;
  let loomiPrivacyShieldEnabled = false;
  if (loomiNeedsPrivacy) {
    const resolvedPrivacy = resolveConfiguredPrivacyTarget({
      prefs: rt.cachedPreferences,
      scope: "loomi",
      profiles: allProfiles,
    });
    if (resolvedPrivacy.configured && !resolvedPrivacy.target) {
      throw new Error(resolvedPrivacy.unavailableError || "隐私信息模型不可用，请核对模型设置");
    }
    if (resolvedPrivacy.target) {
      effectiveModel = {
        providerId: resolvedPrivacy.target.providerId,
        modelId: resolvedPrivacy.target.modelId,
        thoughtLevel: resolvedPrivacy.target.thoughtLevel,
      };
    }
  }
  const profileId = isApiProviderId(effectiveModel.providerId)
    ? extractApiProfileId(effectiveModel.providerId)
    : undefined;
  const selectedProfile = profileId
    ? requireItem(
        allProfiles.find((p) => p.id === profileId && p.enabled),
        "前台模型不可用"
      )
    : undefined;
  const isCloudModel = selectedProfile ? !isLocalOnlyModelEndpoint(selectedProfile.baseUrl) : true;
  if (loomiNeedsPrivacy && isCloudModel) {
    loomiPrivacyShieldEnabled = true;
  }
  if (
    privacyModeEnabled &&
    isLocalOnlyProject &&
    isCloudModel &&
    explicitProject &&
    effectiveModel === model
  ) {
    const allowedLocalOnly = await requestDirectPermission(
      rt,
      sessionId,
      {
        kind: "read",
        title: "允许云端模型访问仅本机项目",
        summary: `项目「${explicitProject.name}」在视野设置中标记为「仅本机」。允许后仅本轮前台对话可由云端模型读取，不会加入后台定期巡检。`,
        onceOnly: true,
        permKey: `local_only_cloud::${explicitProject.id}`,
      },
      signal
    );
    check(allowedLocalOnly, "该项目已设为仅本机，已取消发送至云端模型");
  }
  model = effectiveModel;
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
    projectScope: explicitProject ? [explicitProject.id, explicitProject.path] : null,
    domain: ctx.domain,
    ownerName: access.auth.selection.name,
    bindings: access.auth.bindings,
    paused: access.auth.selection.paused,
  });
  const workspace = parseManagedLoomiWorkspaceId(previous?.workspace ?? "");
  const project =
    explicitProject ?? (await turnProject(rt, r, focus, popup, historyGrantScope, workspace ?? undefined));
  const managedWorkspace = parseManagedLoomiWorkspaceId(project.id);
  const managed = Boolean(managedWorkspace);
  if (previous?.scope && previous.scope !== historyGrantScope)
    rt.apiSessionApprovedPermissions?.delete(sessionId);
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
    let activeMarkExternalTainted: ((source: string) => void) | undefined;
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
            if (isExternalLoomOriginal(item)) {
              activeMarkExternalTainted?.(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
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
      const res = await context.executeLoomTool(name, { query });
      if (res.hasExternalOriginals) {
        activeMarkExternalTainted?.(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
      }
      return attachUpdate(res.outputText);
    };
    const restoredPaths = new Set(previous?.restored.map((file) => file.path));
    const common = {
      rt,
      sessionId,
      project,
      trimmed: r.text,
      selectedSkillId: r.selectedSkillId,
      anchorMessageId: run.userId,
      replicationInputs: (anchor?: string, _supplements?: string[], currentOnly?: boolean) =>
        currentOnly
          ? currentReplicationInputs(
              r.text,
              files.safeAttachments.filter((a) => !restoredPaths.has(a.path)),
              [],
              sessionAuthorizedPaths
            )
          : isLoomiReplication(sessionId)
            ? rememberLoomiInputs(
                store.db,
                r.text,
                run.userId,
                files.safeAttachments,
                sessionAuthorizedPaths,
                files.verifiedFiles,
                anchor
              )
            : currentReplicationInputs(r.text, files.safeAttachments, [], sessionAuthorizedPaths),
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
      submitted: Presentation | undefined,
      stagedSetting: LoomiSettingsAction | undefined;
    const notices: string[] = [];
    if (previous?.missing.length)
      notices.push(
        "原材料已移动、被替换或暂不可读，请重新选择：" + previous.missing.map((a) => a.name).join("、")
      );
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
      const blocks = await buildPromptBlocks(rt, {
        text: r.text,
        projectRoot: project.path,
        projectId: project.id,
        attachments: files.safeAttachments,
        authorizedLocalPaths: sessionAuthorizedPaths,
        signal,
        protectedFilePatterns: files.protectedFilePatterns,
        assertInsideProject: assertInside,
        model: modelId,
      });
      const localOnlyTurnMaterial = hasLocalOnlySelectedOrCtx();
      const lateCompiledTexts = blocks
        .filter(
          (b): b is Extract<typeof b, { type: "text" }> => b.type === "text" && typeof b.text === "string"
        )
        .map((b) => b.text);
      const latePrivacyTriggered =
        privacyModeEnabled &&
        evaluatePrivacySignals({
          texts: lateCompiledTexts,
          hasLocalOnlyMaterial: localOnlyTurnMaterial,
          matchedProtectedPaths: collectMatchedProtectedPaths(
            [...sessionAuthorizedPaths],
            files.protectedFilePatterns
          ),
        }).isPrivate;
      if (latePrivacyTriggered && isCloudModel) {
        loomiPrivacyShieldEnabled = true;
      }
      const preparedWebSearch = await prepareTurnWebSearch({
        rt,
        sessionId: loomiWebScope.sessionId,
        projectId: loomiWebScope.projectId,
        providerId: model.providerId,
        modelId,
        profile,
        foreground: true,
        access: r.access,
        request: loomiNeedsPrivacy || latePrivacyTriggered ? { enabled: false } : r.webSearch,
        localOnlyMaterial: localOnlyTurnMaterial || loomiNeedsPrivacy || latePrivacyTriggered,
        // Loomi turns are persisted into Loom SQLite & FTS; Gemini non-persistable grounding is disabled here
        // unless display-only ephemeral surface is active (ToS compliance).
        displayCompliant: false,
        onGrounding: recordGrounding,
      });
      if (preparedWebSearch.plan.forcedSearchModelWarning) {
        throw new Error(preparedWebSearch.plan.forcedSearchModelWarning);
      }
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
      const loomiShield = createDynamicToolPiiShield({
        initialEnabled: loomiPrivacyShieldEnabled,
        privacyModeEnabled,
        isCloudModel,
        extraVettedToolNames: new Set([LOOMI_PRESENT_TOOL_NAME, LOOMI_SETTINGS_TOOL_NAME]),
      });
      const persistedSuites = getLoomiPersistedSuites(rt, poolSessionKey);
      const { toolset, systemParts, dynamicTurnParts, markExternalTainted, replicationPaths } =
        await openDirectWorkspace({
          reviewConnection: { profile, fetchImpl: guardedFetch, onUsage: recordUsage },
          turnModel: model,
          currentShield: () => loomiShield.shield,
          connectorScope: {
            domain: ctx.domain,
            busyCalendarIds: access.auth.bindings
              .filter((b) => b.category === "calendar" && b.localOnly)
              .map((b) => b.account),
          },
          providerId: model.providerId,
          ...common,
          approvalCacheKey: sessionId,
          access: r.access,
          modelId,
          verify,
          turnWrittenFiles: written,
          managed: managed && !context.focus?.execution,
          webSearch: preparedWebSearch.workspaceBinding,
          persistedSuites,
          deferBuiltinToolSuites: true,
        });
      activeMarkExternalTainted = markExternalTainted;
      if (context.hasExternalPreinjectedOriginals) {
        markExternalTainted(LOOM_PREINJECTED_EXTERNAL_TAINT_SOURCE);
      }
      const loomiDirectTools = buildLoomiDirectTools({
        standalone: input.standalone,
        readOnly: r.access?.readOnly,
      });
      const loomiDirectToolNames = new Set(loomiDirectTools.map((toolDef) => toolDef.name));
      try {
        if (toolset.mcpWarnings.length) notices.push("部分外部工具未连接");
        const panel = surfaceProgress();
        const dataMessages = context.buildDataMessages(apiPrompt(blocks), dynamicTurnParts);
        loomiShield.maskMessages(dataMessages);
        const maskLoomiToolOut = (rawOut: string) => loomiShield.maskToolOutput(rawOut);
        const wrapLoomiExecuteTool = (
          innerExecuteTool: typeof toolset.executeTool
        ): typeof toolset.executeTool => {
          return async (name, args) => {
            await verify();
            run.update(LOOMI_TOOL_STATUS[name] ?? "正在调用已授权工具");
            const cleanArgs =
              name === "veloom_run_python"
                ? replicationPythonArgs(args, replicationPaths, loomiShield.shield)
                : loomiShield.unmaskArgsForTool(name, args);
            if (name === LOOMI_PRESENT_TOOL_NAME) {
              const res = context.present(cleanArgs);
              if (!res.ok) return { isError: true, outputText: maskLoomiToolOut(res.outputText) };
              submitted = res.presentation;
              return { outputText: maskLoomiToolOut(attachUpdate(res.outputText)) };
            }
            if (name === LOOMI_SETTINGS_TOOL_NAME) {
              const res = context.stageSettings(cleanArgs);
              if (!res.ok) return { isError: true, outputText: maskLoomiToolOut(res.outputText) };
              stagedSetting = res.setting;
              return { outputText: maskLoomiToolOut(attachUpdate(res.outputText)) };
            }
            if (
              loomiDirectToolNames.has(name) &&
              (name === LOOM_SEARCH_TOOL_NAME ||
                name === LOOM_WORK_TOOL_NAME ||
                name === LOOM_WATCH_TOOL_NAME)
            ) {
              operated = true;
              const res = await context.executeLoomTool(name, cleanArgs);
              if (res.hasExternalOriginals) {
                markExternalTainted(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
              }
              return {
                ...(res.isError ? { isError: true } : {}),
                outputText: maskLoomiToolOut(attachUpdate(res.outputText)),
              };
            }
            operated = true;
            const before = written.length;
            const output = await innerExecuteTool(name, cleanArgs);
            const saved = written.slice(before);
            for (const path of saved) run.receipt("已写入 " + basename(path));
            if (saved.length && managed && !context.focus?.execution)
              run.saved(await writtenProducts(rt, project, saved));
            return { ...output, outputText: maskLoomiToolOut(attachUpdate(output.outputText)) };
          };
        };
        const loomiExecuteTool = wrapLoomiExecuteTool(toolset.executeTool);
        const result = await executeDirect(rt, model, profile, {
          chatSessionKey: poolSessionKey,
          systemPrompt: [context.instructions, ...systemParts].join("\n\n"),
          messages: dataMessages,
          tools: [...toolset.tools, ...loomiDirectTools],
          getTools: () => [...toolset.getTools(), ...loomiDirectTools],
          resolveDeferredTool: toolset.resolveDeferredTool,
          nativeSearch: preparedWebSearch.nativeSearchOptions(async (svc) => {
            const rebuilt = await toolset.activateFallbackSearch(svc);
            if (!rebuilt) return null;
            return {
              ...rebuilt,
              tools: [...rebuilt.tools, ...loomiDirectTools],
              executeTool: wrapLoomiExecuteTool(rebuilt.executeTool),
            };
          }),
          signal,
          fetchImpl: guardedFetch,
          executeTool: loomiExecuteTool,
          callbacks: {
            onTextDelta: (chunk) => {
              const restored = loomiShield.pushStream(chunk);
              if (!restored) return;
              text += restored;
              const label = panel(restored);
              if (label) run.update(label);
            },
            onToolCall: () => {
              loomiShield.flushStream();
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
        const tail = loomiShield.flushStream();
        if (tail) text += tail;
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
        if (!isLoomiReplication(sessionId)) rt.apiSessionApprovedPermissions?.delete(sessionId);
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
          activeMarkExternalTainted = (source: string) => {
            entry?.turnTaintGuard?.markTainted(source);
          };
          const acpHooks = createLoomiAcpForegroundHooks({
            base: entry.foregroundHooks ?? { verify, loom },
            verify,
            onStatus: (label) => run.update(label),
            present: context.present,
            stageSettings: context.stageSettings,
            onPresent: (p) => {
              submitted = p;
            },
            onSetting: (s) => {
              stagedSetting = s;
            },
            attachUpdate,
          });
          entry.foregroundHooks = acpHooks;
          const lateAcpPrivacy =
            privacyModeEnabled &&
            (hasLocalOnlySelectedOrCtx() ||
              collectMatchedProtectedPaths([...sessionAuthorizedPaths], files.protectedFilePatterns).length >
                0);
          if (lateAcpPrivacy && isCloudModel) {
            loomiPrivacyShieldEnabled = true;
          }
          const result = await executeNative({
            ...common,
            sessionId,
            liveSessionKey: poolSessionKey,
            entry,
            safeAttachments,
            prior: [],
            instructions: context.acpInstructions,
            strictProjectFiles: true,
            verifyAcp: verify,
            onMaterialProgress: run.checkpoint,
            ...(loomiPrivacyShieldEnabled ? { enablePiiShield: true } : {}),
            initialTaintSources: context.hasExternalPreinjectedOriginals
              ? [LOOM_PREINJECTED_EXTERNAL_TAINT_SOURCE]
              : undefined,
          }).finally(async () => {
            const paths = [...entry!.turnWrittenFiles];
            for (const path of paths) run.receipt("已写入 " + basename(path));
            if (paths.length && managed && !context.focus?.execution)
              run.saved(await writtenProducts(rt, project, paths));
          });
          const summary = extractLegacySummaryFromBlocks(entry.currentBlocks);
          text = summary.content;
          operated = Boolean(summary.toolCalls?.some((tc) => !isLoomiControlOnlyToolCall(tc)));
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
          activeMarkExternalTainted = undefined;
          if (entry) {
            entry.activeEventSessionId = undefined;
            entry.approvedPermissionKeys.clear();
            entry.foregroundHooks = undefined;
            entry.turnTaintGuard = undefined;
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
    if (stagedSetting) {
      const mixed = Boolean(
        raw.facets ||
          raw.memoryOps.length ||
          raw.workOps.length ||
          raw.workDecisions.length ||
          operated ||
          written.length ||
          !input.standalone
      );
      raw = mixed
        ? presentation.parse({ answer: "请单独告诉我需要调整的设置。本次没有改动设置。" })
        : presentation.parse({ setting: stagedSetting, answer: raw.answer || "" });
    } else if (raw.setting && (raw.facets || operated || written.length || !input.standalone)) {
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
    const goal = isLoomiReplication(sessionId) ? rt.goalDriver.getGoal(sessionId) : null;
    if (
      managed &&
      !operated &&
      !written.length &&
      !retainedOutput &&
      !context.focus?.execution &&
      (!goal || goal.status === "complete")
    ) {
      releaseEmptyWorkspace(rt, project);
    }
    files.release();
  }
}
