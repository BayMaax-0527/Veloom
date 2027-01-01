import { check, matchesReportedModel } from "@veloom/context-loom/core/Contracts.js";
import { compileSignatureRequest, type LoomSignature } from "@veloom/context-loom/lite/LoomSignature";
import { parseWithCompiledSchema } from "@veloom/shared/JsonSchemaTargets.js";
import type { LiteFacets } from "@veloom/shared/LoomLite.js";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import { z } from "zod";
import {
  evaluatePrivacySignals,
  isLocalOnlyModelEndpoint,
  isPrivacyModeEnabled,
} from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { budget, cachedAcpProviders } from "./CoreAccess.js";
import { resolveConfiguredPrivacyTarget } from "./TurnPrivacyRouter.js";
import { runCoreAcpCompletion } from "./CoreAcpModel.js";
import { coreEngineCompletion } from "./CoreModel.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import type { TurnModel } from "./SharedTurn.js";

// Review the exact versions about to be displayed, including any retained edits.
// Do not open files or forward local paths, credentials, seals or execution details.
export function reviewProducts(facets?: LiteFacets) {
  if (!facets) return;
  return {
    drafts: facets.replyDrafts?.map(({ subject, bodyText, recipient, channel, edited, revision }, i) => ({
      number: i + 1,
      subject,
      bodyText,
      recipient,
      channel,
      edited,
      revision,
    })),
    plans: facets.filePlans?.map(({ title, intent, workbook, edited, revision }, i) => ({
      number: i + 1,
      title,
      intent,
      workbook,
      edited,
      revision,
    })),
    artifacts: facets.artifacts?.map(({ title, kind, summary, content, edited, revision, filePath }) => ({
      title,
      kind,
      summary,
      content: filePath ? undefined : content,
      edited,
      revision,
      saved: !!filePath,
    })),
    tables: facets.tables,
    events: facets.events,
    decision: facets.chosenOptionId,
  };
}

const numbers = z.array(z.number().int().positive()).optional();
const review = z.strictObject({
  note: z.string().trim().max(900).describe("无实质影响时留空字符串；有影响时简述更正"),
  affectedDrafts: numbers.describe("仅在未提交草稿依据确已过时时填写对应 drafts[].number"),
  affectedPlans: numbers.describe("仅在文件修订方案依据确已过时时填写对应 plans[].number"),
});

export interface LateEvidenceRecheckContext {
  hasDrafts: boolean;
  hasPlans: boolean;
  hasSavedArtifacts: boolean;
}

export const LateEvidenceRecheckSignature: LoomSignature<
  LateEvidenceRecheckContext,
  z.infer<typeof review>
> = {
  id: "LateEvidenceRecheck",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  wireSchema: review,
  policies: [
    {
      id: "late_recheck.core",
      when: () => true,
      rule: "判断新证据是否实质影响本次答复和成果。本人指定的版本、时点、口径、手改和已确认的决定优先；意见分歧或风险提示不能替本人改变决定。无实质影响时 note 留空，有影响时简述更正。",
    },
    {
      id: "late_recheck.staged_products",
      when: (ctx) => ctx.hasDrafts || ctx.hasPlans,
      rule: "仅在新证据使未提交草稿或文件修订的依据确已过时时，按对应列表中的 number 标出 affectedDrafts 或 affectedPlans。",
    },
    {
      id: "late_recheck.saved_artifacts",
      when: (ctx) => ctx.hasSavedArtifacts,
      rule: "已落盘文件只说明影响，不得声称已修改、发送或办理。",
    },
  ],
};

export function applyReview(facets: LiteFacets | undefined, result: unknown) {
  const { note, affectedDrafts = [], affectedPlans = [] } = review.parse(result);
  check(
    affectedDrafts.every((n) => facets?.replyDrafts?.[n - 1]) &&
      affectedPlans.every((n) => facets?.filePlans?.[n - 1]),
    "复核成果编号无效"
  );
  for (const n of affectedDrafts) facets!.replyDrafts![n - 1].deliveryAvailable = false;
  for (const n of affectedPlans) {
    const plan = facets!.filePlans![n - 1];
    plan.verified = false;
    delete plan.seal;
    plan.error = "依据有变化，请核对并更新修订方案。";
  }
  return [note, affectedDrafts.length || affectedPlans.length ? "已保留受影响的内容，请更新后再提交。" : ""]
    .filter(Boolean)
    .join("\n");
}

export async function recheckAnswer(
  rt: MainRuntime,
  model: TurnModel,
  profile: ApiProviderProfile | undefined,
  request: string,
  answer: string,
  changes: unknown,
  facets: LiteFacets | undefined,
  signal: AbortSignal,
  verify: () => Promise<void>,
  options?: { forcePrivacyShield?: boolean; hasLocalOnlyMaterial?: boolean }
) {
  let effectiveModel = model;
  let effectiveProfile = profile;
  const allAcpProviders = await cachedAcpProviders(rt);
  const privacyEnabled = isPrivacyModeEnabled(rt.cachedPreferences);
  const productsPayload = reviewProducts(facets);
  const recheckTexts = [
    request,
    answer,
    JSON.stringify(changes ?? ""),
    JSON.stringify(productsPayload ?? ""),
  ];
  const needsPrivacy =
    privacyEnabled &&
    (Boolean(options?.forcePrivacyShield) ||
      Boolean(options?.hasLocalOnlyMaterial) ||
      evaluatePrivacySignals({
        texts: recheckTexts,
        hasLocalOnlyMaterial: options?.hasLocalOnlyMaterial,
      }).isPrivate);
  if (needsPrivacy) {
    const allProfiles = await rt.configStore.listApiProfiles().catch(() => []);
    const resolved = resolveConfiguredPrivacyTarget({
      prefs: rt.cachedPreferences,
      scope: "loomi",
      profiles: allProfiles,
      acpProviders: allAcpProviders,
    });
    if (resolved.configured && !resolved.target) {
      throw new Error(resolved.unavailableError || "隐私信息模型不可用，已停止发送复核内容");
    }
    if (resolved.target) {
      effectiveModel = {
        providerId: resolved.target.providerId,
        modelId: resolved.target.modelId,
        thoughtLevel: resolved.target.thoughtLevel,
      };
      effectiveProfile = resolved.target.profile ?? undefined;
    }
  }
  const provider = effectiveModel.providerId;
  const acpProvider = effectiveProfile ? undefined : allAcpProviders.find((p) => p.id === provider);
  const selected =
    effectiveModel.modelId || effectiveProfile?.defaultModel || effectiveProfile?.models[0] || "default";
  const isLocalEndpoint = Boolean(effectiveProfile && isLocalOnlyModelEndpoint(effectiveProfile.baseUrl));
  const shield = needsPrivacy && !isLocalEndpoint ? createReversiblePiiShield() : null;
  const recheckCtx: LateEvidenceRecheckContext = {
    hasDrafts: Boolean(facets?.replyDrafts?.length),
    hasPlans: Boolean(facets?.filePlans?.length),
    hasSavedArtifacts: Boolean(facets?.artifacts?.some((a) => Boolean(a.filePath))),
  };
  const compiled = compileSignatureRequest(
    {
      now: Date.now(),
      owner: "",
      role: "",
      infer: async () => "",
    },
    LateEvidenceRecheckSignature,
    recheckCtx,
    { request, answer, changes, products: productsPayload },
    { omitOwnerContext: true }
  );
  const effectiveRequest =
    shield && compiled.request.input
      ? { ...compiled.request, input: shield.mask(compiled.request.input).text }
      : compiled.request;
  const start = Date.now();
  const result = await coreEngineCompletion(
    {
      provider,
      model: selected,
      engine: "loomi",
      kind: effectiveProfile ? "api" : "acp",
      acpProvider,
      profile: effectiveProfile,
      thoughtLevel: effectiveModel.thoughtLevel ?? null,
    },
    effectiveRequest,
    signal,
    async (url, init) => {
      await verify();
      budget(rt, false);
      return electronFetch(url, init);
    },
    (r, charge) =>
      rt.db.recordUsageEvent({
        providerId: provider,
        modelId: selected,
        source: "loom_manual",
        durationMs: Date.now() - start,
        tokensReported: r.tokens != null,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        thoughtTokens: r.thoughtTokens,
        cachedTokens: r.cachedTokens,
        totalTokens: r.tokens,
        costAmount: charge?.amount ?? null,
        costCurrency: charge?.currency ?? null,
      }),
    async () => {
      await verify();
      budget(rt, false);
    },
    undefined,
    (route, req, s, onUsage) => runCoreAcpCompletion(rt, route, req, s, onUsage)
  );
  await verify();
  check(!result.rejected && matchesReportedModel(selected, result.reported), "前台复核模型不可用");
  const unmaskedText = shield ? shield.unmask(result.text) : result.text;
  const parsed = parseWithCompiledSchema(compiled.wireSchema, unmaskedText);
  check(parsed.success, parsed.success ? "" : parsed.error);
  return applyReview(facets, parsed.data);
}
