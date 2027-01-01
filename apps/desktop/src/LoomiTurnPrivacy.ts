import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { extractApiProfileId, isApiProviderId } from "@veloom/acp-gateway";
import { requireItem } from "@veloom/context-loom/core/Contracts";
import type { Preparation } from "@veloom/context-loom/lite/ConversationProducts";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { original, permitted } from "@veloom/context-loom/lite/LoomWork";
import type { LiteFacets } from "@veloom/shared/LoomLite.js";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import type { ApiProviderProfile, ProviderInfo } from "@veloom/shared/Types.js";
import type { Access } from "./CoreAccess.js";
import { isLocalOnlyModelEndpoint } from "./LoomiSessionPool.js";
import { type Project, turnProject } from "./LoomiFiles.js";
import type { ChatInput } from "./LoomiRuns.js";
import type { MainRuntime } from "./MainRuntime.js";
import {
  collectAttachmentTexts,
  collectMatchedProtectedPaths,
  extractAttachmentPrivacySnippets,
  resolveConfiguredPrivacyTarget,
} from "./TurnPrivacyRouter.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

export interface LoomiTurnModelChoice {
  providerId: string;
  modelId: string | null;
  thoughtLevel: string | null;
}

export async function resolveLoomiAuthorizedProject(params: {
  rt: MainRuntime;
  r: ChatInput;
  focus?: LiteFacets;
  access: Access;
  domain: "work" | "personal";
  popup: boolean;
}): Promise<{
  explicitProjectId?: string;
  explicitProject?: Project;
  isLocalOnlyProject: boolean;
}> {
  const { rt, r, focus, access, domain, popup } = params;
  const candidateProjectId =
    focus?.execution?.projectId ?? (focus?.execution?.workspace ? undefined : r.projectId);
  const isPathInsideRoot = (candidatePath: string, rootPath: string): boolean => {
    const canonical = (p: string) => {
      const abs = resolve(p);
      try {
        return realpathSync(abs);
      } catch {
        return abs;
      }
    };
    const normRoot = canonical(rootPath);
    const normPath = canonical(candidatePath);
    const rel = relative(
      process.platform === "win32" ? normRoot.toLowerCase() : normRoot,
      process.platform === "win32" ? normPath.toLowerCase() : normPath
    );
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  const hasExplicitProjectAttachment = Boolean(
    candidateProjectId &&
      r.attachments?.some((a) => {
        if (a.kind !== "file" || !a.path) return false;
        const proj = rt.db.listProjects().find((p) => p.id === candidateProjectId);
        if (!proj?.path) return false;
        return isPathInsideRoot(a.path, proj.path);
      })
  );
  const projectAuthorizedInDomain = Boolean(
    candidateProjectId &&
      access.auth.bindings.some(
        (b) => b.category === "workspace" && b.account === candidateProjectId && b.domain === domain
      )
  );
  // Prevent Loomi sidebar/popup or stale cards from mounting excluded or cross-domain projects.
  const explicitProjectId =
    candidateProjectId && (projectAuthorizedInDomain || hasExplicitProjectAttachment)
      ? candidateProjectId
      : undefined;
  const explicitProject = explicitProjectId
    ? await turnProject(rt, { ...r, projectId: explicitProjectId }, focus, popup)
    : undefined;
  const isLocalOnlyProject =
    Boolean(explicitProject) &&
    access.auth.bindings.some(
      (b) => b.category === "workspace" && b.account === explicitProject!.id && b.localOnly
    );
  return { explicitProjectId, explicitProject, isLocalOnlyProject };
}

export async function resolveLoomiTurnPrivacyRoute<TModel extends LoomiTurnModelChoice>(params: {
  rt: MainRuntime;
  store: LoomLiteDb;
  r: ChatInput;
  input: Preparation;
  explicitProject?: Project;
  isLocalOnlyProject: boolean;
  model: TModel;
  extraTexts?: readonly string[];
}): Promise<{
  allProfiles: ApiProviderProfile[];
  acpProviders: ProviderInfo[];
  privacyModeEnabled: boolean;
  loomiNeedsPrivacy: boolean;
  effectiveModel: TModel;
  selectedProfile?: ApiProviderProfile;
  profileId?: string;
  isCloudModel: boolean;
  loomiPrivacyShieldEnabled: boolean;
}> {
  const { rt, store, r, input, explicitProject, isLocalOnlyProject, model, extraTexts } = params;
  const { ctx } = input;
  const allProfiles = await rt.configStore.listApiProfiles();
  const acpProviders = await import("./MainIpcCliAgents.js")
    .then((m) => m.detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true }))
    .catch(() => []);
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
  const attachmentFileSnippets = privacyModeEnabled
    ? await extractAttachmentPrivacySnippets(initialAttachments)
    : [];
  const preinjectedTexts: string[] = [];
  if (privacyModeEnabled) {
    let budget = 64_000;
    const pushBounded = (val: string | null | undefined) => {
      if (!val || budget <= 0) return;
      const slice = val.slice(0, budget);
      preinjectedTexts.push(slice);
      budget -= slice.length;
    };
    for (const c of input.selected) {
      pushBounded(c.title);
      pushBounded(c.prepared_summary);
      pushBounded(c.facets_json);
    }
    for (const f of ctx.facts.slice(0, 80)) {
      pushBounded(f.narrative);
      pushBounded(f.correction_note);
    }
    for (const o of ctx.os.slice(0, 20)) {
      pushBounded(o.title);
      pushBounded(o.raw_text?.slice(0, 4_000));
    }
    for (const w of ctx.works.slice(0, 40)) {
      pushBounded(w.title);
      pushBounded(w.counterparty_name);
      pushBounded(w.progress_note);
    }
    for (const h of input.history.slice(-12)) {
      pushBounded(h.content_md?.slice(0, 4_000));
    }
  }
  const loomiNeedsPrivacy =
    privacyModeEnabled &&
    evaluatePrivacySignals({
      texts: [
        r.text,
        ...collectAttachmentTexts(initialAttachments),
        ...attachmentFileSnippets,
        ...preinjectedTexts,
        ...(extraTexts ?? []),
      ],
      hasLocalOnlyMaterial: initialHasLocalOnly,
      matchedProtectedPaths: collectMatchedProtectedPaths(initialAttachPaths, initialProtectedPatterns),
      explicitMarked: Boolean((r as { privacyProtected?: boolean }).privacyProtected),
    }).isPrivate;
  let effectiveModel = model;
  let loomiPrivacyShieldEnabled = false;
  if (loomiNeedsPrivacy) {
    const resolvedPrivacy = resolveConfiguredPrivacyTarget({
      prefs: rt.cachedPreferences,
      scope: "loomi",
      profiles: allProfiles,
      acpProviders,
    });
    if (resolvedPrivacy.configured && !resolvedPrivacy.target) {
      throw new Error(resolvedPrivacy.unavailableError || "隐私信息模型不可用，请核对模型设置");
    }
    if (resolvedPrivacy.target) {
      effectiveModel = {
        ...model,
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
  return {
    allProfiles,
    acpProviders,
    privacyModeEnabled,
    loomiNeedsPrivacy,
    effectiveModel,
    selectedProfile,
    profileId,
    isCloudModel,
    loomiPrivacyShieldEnabled,
  };
}
