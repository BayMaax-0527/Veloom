import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  check,
  selectionSchema,
  type Authorization,
  type Binding,
} from "@veloom/context-loom/core/Contracts.js";
import { automationConfigured } from "@veloom/context-loom/core/Pulse.js";
import { pairedTargets } from "@veloom/context-loom/core/ReadPlan.js";
import type { CoreOptions, CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import type { ProviderInfo } from "@veloom/shared/Types.js";
import { coreAcpProviderCache, invalidateCoreAcpProviderCache } from "./CoreAcpCache.js";
import { discoverOwnerIdentity, type DiscoveredIdentity } from "./CoreAutonomousSensor.js";
import { calendarBinding } from "./CoreCalendar.js";
import { captureBinding, type CaptureIndex } from "./CoreCaptures.js";
import { chatBinding } from "./CoreChatSource.js";
import { trustedIdentityPlugins } from "./CoreConnectorCli.js";
import { program, safeConnectorCustomEnv } from "./CoreConnectorProcess.js";
import { autoDetectedLocalCliPlugins, grantForBinding, listConnectorReads } from "./CoreConnectors.js";
import { mailBinding } from "./CoreMail.js";
import { coreProvider, observeChatInstances } from "./CoreProvider.js";
import { budget, CoreBudgetError, CoreReadSession } from "./CoreReadSession.js";
import { planReaders } from "./CoreRoutes.js";
import { allowedProjectRoot, excludedLocation, projectBinding } from "./CoreSources.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import type { MainRuntime } from "./MainRuntime.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";

export { budget, CoreBudgetError, invalidateCoreAcpProviderCache };

const identityCache = new WeakMap<object, { expiresAt: number; value: DiscoveredIdentity | null }>();

export async function cachedAcpProviders(rt: MainRuntime): Promise<ProviderInfo[]> {
  if (!rt.cliAgentInstaller) return [];
  const sig = JSON.stringify([
    rt.cachedPreferences?.cliOverrides ?? null,
    rt.cachedPreferences?.hiddenCliProviders ?? null,
    rt.cachedPreferences?.cliInstallDir ?? "",
    rt.cachedPreferences?.codexSessionIsolation !== false,
  ]);
  const now = Date.now();
  const hit = coreAcpProviderCache.get(rt);
  if (hit && hit.sig === sig) {
    if (hit.value && hit.expiresAt > now) return hit.value;
    if (hit.inFlight) return hit.inFlight;
  }
  const inFlight = detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true, includeAuthStatus: true })
    .catch((): ProviderInfo[] => (hit?.sig === sig && hit.value ? hit.value : []))
    .then((list) => {
      coreAcpProviderCache.set(rt, { sig, expiresAt: Date.now() + 15_000, value: list });
      return list;
    });
  coreAcpProviderCache.set(rt, {
    sig,
    expiresAt: hit?.expiresAt ?? 0,
    value: hit?.sig === sig ? hit.value : undefined,
    inFlight,
  });
  return inFlight;
}

export async function cachedSuggestedIdentity(
  rt: MainRuntime,
  accounts: readonly MailAccountConfig[]
): Promise<DiscoveredIdentity | null> {
  const hit = identityCache.get(rt);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const allPlugins =
    typeof rt.configStore.listPlugins === "function"
      ? await rt.configStore.listPlugins().catch(() => [])
      : [];
  const autoPlugins = await autoDetectedLocalCliPlugins(rt, allPlugins).catch(() => []);
  const plugins = await trustedIdentityPlugins(rt, [...allPlugins, ...autoPlugins]);
  const value = await discoverOwnerIdentity({
    mailAccounts: accounts,
    plugins,
    resolveProgram: async (plugin) => {
      if (!plugin.cli?.command) return null;
      const dirs = managedConnectorSearchDirs(rt.dataDir);
      const customEnv = safeConnectorCustomEnv(
        rt.cachedPreferences?.runtimeEnv?.customVars,
        plugin.cli.command,
        plugin.cli.allowedEnvPrefixes
      );
      return program(plugin.cli.command, [], customEnv, dirs, {
        keychainFallbackEnv: plugin.cli.keychainFallbackEnv,
      }).catch(() => null);
    },
  }).catch(() => null);
  identityCache.set(rt, { expiresAt: Date.now() + 5 * 60_000, value });
  return value;
}

const within = (outer: string, inner: string) => {
  const rel = relative(resolve(outer), resolve(inner));
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

export function eligibleProject(dataDir: string, path: string) {
  const appData = dirname(dataDir);
  if (within(path, appData) || dirname(resolve(path)) === resolve(path)) return false;
  if (within(appData, path) && !within(join(dataDir, "personal-workspace"), path)) return false;
  return allowedProjectRoot(path);
}

export async function findAccess(
  rt: MainRuntime,
  selection: CoreSelection,
  revision: number,
  explicit: boolean,
  previous?: Authorization
) {
  const requested = selectionSchema.parse(selection);
  const prefs = rt.cachedPreferences;
  const [profiles, accounts, { enabled, mailEnabled, calendarEnabled, excludedRoot }, acpProviders] =
    await Promise.all([
      rt.configStore.listApiProfiles(),
      rt.configStore.listMailAccounts(),
      rt.configStore.loomSwitches(),
      cachedAcpProviders(rt),
    ]);
  const [feeds, discovery, suggestedIdentity, permissionPolicy] = await Promise.all([
    calendarEnabled ? rt.configStore.listCalendarFeeds() : [],
    enabled ? listConnectorReads(rt, requested.connectors) : { options: [], bindings: [] },
    enabled && !requested.name.trim() ? cachedSuggestedIdentity(rt, accounts) : Promise.resolve(null),
    rt.configStore.getPermissionPolicy?.().catch(() => undefined),
  ]);
  const calendars = feeds
    .filter((f) => f.enabled)
    .map((f) => ({
      id: f.id,
      name: f.name,
      kind: f.sourceKind,
      domain: f.domainScope ?? ("work" as const),
    }));
  const chats = enabled ? (rt.db.matterChatOptions?.() ?? []) : [];
  const projects = rt.db
    .listProjects()
    .filter((p) => eligibleProject(rt.dataDir, p.path) && !excludedLocation(p.path, excludedRoot))
    .map(({ id, name, path }) => ({ id, name, path }));
  const mail = accounts
    .filter((a) => mailEnabled && a.enabled)
    .map(({ id, name, email, hasPassword, authType, oauthNeedsReauth, domainScope }) => ({
      domain: domainScope ?? "work",
      id,
      name,
      email,
      ...(oauthNeedsReauth
        ? { unavailable: "邮箱浏览器授权已失效，请在邮箱设置中重新登录" }
        : !hasPassword
          ? {
              unavailable:
                authType === "xoauth2"
                  ? "请在邮箱设置中完成浏览器登录授权"
                  : "请在邮箱设置中补充密码或授权码",
            }
          : {}),
    }));
  const bindings: Binding[] = [];
  const missing: string[] = [];
  const absent = (kind: string) => {
    if (explicit) throw new Error(kind + "不可用，请更新选择");
    missing.push(kind);
  };
  // Implicit refreshes can only narrow access. A folder re-created at the old path or
  // an account with changed server credentials must be explicitly selected again.
  const selected: CoreSelection = { ...requested, projectIds: [], mailIds: [] };
  const admit = (items: Binding[]) => {
    if (
      previous &&
      items.some(
        (b) =>
          !previous.bindings.some(
            (x) =>
              x.source === b.source &&
              x.category === b.category &&
              x.fingerprint === b.fingerprint &&
              x.domain === b.domain &&
              x.account === b.account
          )
      )
    ) {
      absent("来源身份已改变");
      return false;
    }
    bindings.push(...items);
    return true;
  };
  const {
    personalProjectIds = [],
    officeProjectIds = [],
    busyCalendarIds = [],
    personalChatIds = [],
  } = requested;
  check(
    officeProjectIds.every((id) => requested.projectIds.includes(id)),
    "文档读取须在授权项目内"
  );
  check(
    busyCalendarIds.every((id) => requested.calendarIds?.includes(id)),
    "忙闲时段须在授权日历内"
  );
  check(
    personalChatIds.every((id) => requested.chatIds?.includes(id)),
    "个人对话须在授权范围内"
  );
  check(
    personalProjectIds.every((id) => requested.projectIds.includes(id)),
    "个人项目须在授权范围内"
  );
  for (const id of requested.projectIds) {
    const project = projects.find((item) => item.id === id);
    if (!project) {
      absent("项目");
      continue;
    }
    try {
      const binding = await projectBinding(
        project,
        personalProjectIds.includes(id) ? "personal" : "work",
        excludedRoot,
        officeProjectIds.includes(id)
      );
      if (admit([binding])) selected.projectIds.push(id);
    } catch {
      absent("项目 " + project.name);
    }
  }
  for (const id of requested.mailIds) {
    const account = accounts.find((a) => mailEnabled && a.id === id && a.enabled);
    if (!account) {
      absent("邮箱");
      continue;
    }
    if (!account.hasPassword) {
      absent("邮箱凭据");
      continue;
    }
    if (admit([mailBinding(account, "mail"), mailBinding(account, "sent")])) selected.mailIds.push(id);
  }
  if (requested.officeProjectIds)
    selected.officeProjectIds = officeProjectIds.filter((id) => selected.projectIds.includes(id));
  if (requested.calendarIds) {
    selected.calendarIds = [];
    for (const id of requested.calendarIds) {
      const feed = feeds.find((f) => f.id === id && f.enabled);
      if (!feed) {
        absent("日历");
        continue;
      }
      try {
        const binding = calendarBinding(feed, busyCalendarIds.includes(id) ? "busy" : "details");
        if (admit([binding])) selected.calendarIds.push(id);
      } catch {
        absent("日历 " + feed.name);
      }
    }
    if (requested.busyCalendarIds)
      selected.busyCalendarIds = busyCalendarIds.filter((id) => selected.calendarIds!.includes(id));
  }
  if (requested.chatIds) {
    selected.chatIds = [];
    for (const id of requested.chatIds) {
      if (!chats.some((c) => c.id === id)) {
        absent("对话");
        continue;
      }
      const b = chatBinding(rt.db, id, personalChatIds.includes(id) ? "personal" : "work");
      if (admit([b])) selected.chatIds.push(id);
    }
    if (requested.personalChatIds)
      selected.personalChatIds = personalChatIds.filter((id) => selected.chatIds!.includes(id));
  }
  if (requested.autoProjectChats) {
    selected.autoProjectChats = true;
    const explicitChats = new Set(selected.chatIds ?? []);
    for (const c of chats) {
      if (explicitChats.has(c.id) || !selected.projectIds.includes(c.projectId)) continue;
      const domain =
        personalProjectIds.includes(c.projectId) || personalChatIds.includes(c.id) ? "personal" : "work";
      const b = chatBinding(rt.db, c.id, domain);
      const coveredByPriorAutoProject =
        !!previous?.selection.autoProjectChats &&
        previous.bindings.some(
          (x) => x.category === "workspace" && x.account === c.projectId && x.domain === domain
        );
      if (coveredByPriorAutoProject) bindings.push(b);
      else admit([b]);
    }
  }
  if (requested.connectors) {
    selected.connectors = [];
    for (const binding of discovery.bindings) {
      const grant = grantForBinding(binding, requested.connectors);
      if (admit([binding])) selected.connectors.push(grant);
    }
    if (discovery.bindings.length !== requested.connectors.length) absent("插件账号、版本或授权");
  }
  if (requested.personalProjectIds)
    selected.personalProjectIds = personalProjectIds.filter((id) => selected.projectIds.includes(id));
  check(!requested.captureAttachments || requested.captures, "附件识别须在速记授权范围内");
  if (requested.captures)
    selected.captures = admit([
      captureBinding("work", requested.captureAttachments),
      captureBinding("personal", requested.captureAttachments),
    ]);
  bindings.sort((a, b) => a.source.localeCompare(b.source));
  if (requested.paused) {
    const ids = pairedTargets(
      bindings,
      requested.paused.filter((s) => bindings.some((b) => b.source === s))
    ).sort();
    selected.paused = ids;
    if (explicit) requested.paused = ids;
  }
  const privacyEnabled = typeof prefs.privacyModeEnabled === "boolean" ? prefs.privacyModeEnabled : true;
  if (requested.readers) {
    selected.readers = requested.readers.filter((r) =>
      bindings.some((b) => (!b.localOnly || !privacyEnabled) && b.source === r.source)
    );
    if (explicit) requested.readers = selected.readers;
  }
  const routes = planReaders(prefs, profiles, requested, bindings, acpProviders);
  const { provider, profile, model, thoughtLevel, light, privacy, privacyModeEnabled, privacyInherited } =
    routes.primary;
  const automation = requested.automation;
  const automaticEngine = explicit
    ? automationConfigured(automation)
      ? routes.engine
      : undefined
    : previous?.automaticEngine;
  const auth: Authorization = {
    selection: requested,
    revision,
    engine: routes.engine,
    models: routes.models,
    bindings,
    ...(automaticEngine ? { automaticEngine } : {}),
  };
  const scopeIssue = missing.length
    ? missing.length + " 个来源已离线、移除或身份改变。已暂停读取，请核对并重新保存范围。"
    : undefined;
  const unavailable = !enabled ? "Loomi 已停用" : routes.primary.unavailable;
  const sourceSelection = (b: Binding) => {
    if (b.category === "cli" || b.category === "mcp") {
      const grant = grantForBinding(b, selected.connectors ?? []);
      return { selectionId: grant.instance, tool: grant.tool };
    }
    const kind = b.category;
    if (kind === "mail" || kind === "sent")
      return { selectionId: accounts.find((a) => mailBinding(a, kind).source === b.source)?.id };
    return { selectionId: kind === "capture" ? "captures" : b.account };
  };
  const sources = bindings.map((b) => ({
    ...sourceSelection(b),
    source: b.source,
    category: b.category,
    label: b.label,
    account: b.account,
    domain: b.domain,
    paused: selected.paused?.includes(b.source),
    localOnly: b.localOnly,
    canSignal:
      ["workspace", "chat", "capture"].includes(b.category) ||
      ((b.category === "cli" || b.category === "mcp") &&
        grantForBinding(b, selected.connectors ?? []).revision.endsWith(".1")),
    unavailable: routes.approved.get(b.source)?.unavailable,
  }));
  const engines = [
    ...profiles
      .filter((p) => p.enabled && !p.credentialsUnavailable)
      .map((p) => ({
        id: "api:" + p.id,
        label: p.name,
        models: [...new Set([p.defaultModel, ...p.models].filter(Boolean))],
      })),
    ...acpProviders
      .filter((p) => p.ready)
      .map((p) => {
        const cached = rt.providerConfigCache?.anyState?.(p.id) ?? null;
        const cachedModels = cached?.models?.map((m: { value: string }) => m.value).filter(Boolean) ?? [];
        const models = [
          ...new Set([
            ...cachedModels,
            ...(cached?.currentModelId ? [cached.currentModelId] : []),
            "default",
          ]),
        ];
        return {
          id: p.id,
          label: p.label,
          models,
          modes: cached?.modes,
          currentModeId: cached?.currentModeId,
        };
      }),
  ];
  const chatInstances = observeChatInstances(rt, profiles).ids;
  const reader =
    light ?? (prefs.loomLightProviderId ? coreProvider(prefs, profiles, acpProviders).light : undefined);
  const options: CoreOptions = {
    chatInstances,
    enabled,
    provider: provider ?? "",
    model,
    projects,
    mail,
    calendars,
    chats,
    connectors: discovery.options,
    sources,
    engines,
    thoughtLevel,
    lightThoughtLevel: light?.thoughtLevel,
    lightModel: light?.model,
    lightProvider: light?.provider,
    privacyModeEnabled: privacyModeEnabled !== false,
    ...(privacy?.provider
      ? {
          privacyProvider: privacy.provider,
          privacyModel: privacy.model,
          privacyThoughtLevel: privacy.thoughtLevel,
          ...(privacy.unavailable ? { privacyUnavailable: privacy.unavailable } : {}),
        }
      : {}),
    ...(typeof privacyInherited === "boolean" ? { privacyInherited } : {}),
    ...(reader?.provider ? { defaultReader: { provider: reader.provider, model: reader.model } } : {}),
    selection: selected,
    revision,
    unavailable,
    scopeIssue,
    ...(previous && automationConfigured(automation) && previous.automaticEngine !== routes.engine
      ? { automationReview: routes.engine }
      : {}),
    ...(suggestedIdentity ? { suggestedIdentity } : {}),
  };
  return {
    options,
    auth,
    enabled,
    missing,
    profile,
    provider,
    thoughtLevel,
    routes,
    excludedRoot,
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
  };
}

export type Access = Awaited<ReturnType<typeof findAccess>> & { exportOrigins?: ReadonlySet<string> };

/** One short-lived capability bound to `findAccess` revalidation. */
export class ReadSession extends CoreReadSession {
  constructor(
    rt: MainRuntime,
    access: Access,
    captureIndex: CaptureIndex = new Map(),
    focus?: string[],
    trigger = "manual"
  ) {
    super(rt, access, findAccess, captureIndex, focus, trigger);
  }
}
