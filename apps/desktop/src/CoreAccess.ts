import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { automationConfigured } from "../../../packages/context-loom/src/core/Pulse.js";
import { reviewOriginal } from "./CoreLookback.js";
import { randomUUID } from "node:crypto";
import {
  check,
  hash,
  matchesReportedModel,
  PIPELINE_MAX_CALLS,
  requireItem,
  selectionSchema,
  type Authorization,
  type Binding,
  type Request,
  type ReadIndex,
  type ReadPage,
} from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreCall, CoreOptions, CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import type { ProviderInfo } from "@veloom/shared/Types.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";
import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { excludedLocation, projectBinding, readProject } from "./CoreSources.js";
import { captureBinding, type CaptureIndex, type CaptureReads, readCaptures } from "./CoreCaptures.js";
import { mailBinding, readMailbox } from "./CoreMail.js";
import { visionRequest, visionText } from "./CoreCaptureVision.js";
import { coreEngineCompletion } from "./CoreModel.js";
import { runCoreAcpCompletion } from "./CoreAcpModel.js";
import { coreProvider } from "./CoreProvider.js";
import { planReaders, sameReaders, selectedReader } from "./CoreRoutes.js";
import { chatBinding, readChat } from "./CoreChatSource.js";
import { calendarBinding, readCalendar } from "./CoreCalendar.js";
import {
  autoDetectedLocalCliPlugins,
  grantForBinding,
  listConnectorReads,
  readConnector,
} from "./CoreConnectors.js";
import { sourceFor } from "./CoreConnectorSession.js";
import { trustedIdentityPlugins } from "./CoreConnectorCli.js";
import { discoverOwnerIdentity, type DiscoveredIdentity } from "./CoreAutonomousSensor.js";
import { program, safeConnectorCustomEnv } from "./CoreConnectorProcess.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import { pairedTargets } from "../../../packages/context-loom/src/core/ReadPlan.js";
import { coreAcpProviderCache, invalidateCoreAcpProviderCache } from "./CoreAcpCache.js";
import { coreRoute, observeChatInstances } from "./CoreProvider.js";
import type { HostJob, HostResult } from "./CoreWire.js";

export { invalidateCoreAcpProviderCache };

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
  return !resolve(path)
    .split(sep)
    .some((n) =>
      /^(?:\.|node_modules$|looms?$|loom2$|loom-core$|VeloomLoom$|backups?$|auto-backups$|veloom-backup-)/i.test(
        n.normalize("NFKC")
      )
    );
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
  if (requested.readers) {
    selected.readers = requested.readers.filter((r) =>
      bindings.some((b) => !b.localOnly && b.source === r.source)
    );
    if (explicit) requested.readers = selected.readers;
  }
  const routes = planReaders(prefs, profiles, requested, bindings, acpProviders);
  const { provider, profile, model, thoughtLevel, light } = routes.primary;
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

export class CoreBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoreBudgetError";
  }
}

export function budget(rt: MainRuntime, automatic = true) {
  const preferences = rt.cachedPreferences.budget;
  if (
    !preferences?.pauseBackgroundOnLimit ||
    !((preferences.dailyLimitUsd ?? 0) > 0 || (preferences.monthlyLimitUsd ?? 0) > 0)
  )
    return;
  let status: ReturnType<typeof computeBudgetStatus>;
  try {
    status = computeBudgetStatus(rt);
  } catch {
    throw new CoreBudgetError("无法核对账本中的预算限额，请查看用量与预算");
  }
  if (isBackgroundPausedByBudget(status)) throw new CoreBudgetError("已达预算上限，请核对用量与预算");
  if (automatic && status.loomBudgetGap) {
    const period = status.loomBudgetGap === "daily" ? "今日" : "近 30 天";
    throw new CoreBudgetError(
      period + "有 Loomi 费用无法计入美元预算，无法核实剩余限额。已暂停自动更新，仍可手动更新。"
    );
  }
}

type Reader = {
  controller: AbortController;
  pages: Promise<AsyncGenerator<ReadPage>>;
  until: string;
  cursor: string;
  busy: boolean;
};

const READ_SESSION_IDLE_MS = 30 * 60_000;

/** One short-lived capability. Paths, account secrets and network handles remain here. */
export class ReadSession {
  readonly token = randomUUID();
  readonly controller = new AbortController();
  private readonly reviewed = new Set<string>();
  private readonly streams = new Map<string, Reader>();
  private expires = Date.now() + READ_SESSION_IDLE_MS;
  private timer = setTimeout(() => this.close(), READ_SESSION_IDLE_MS).unref();
  private readonly days: CaptureReads = new Map();
  private readonly captureBudget = { images: 0, documents: 0, sent: 0, bytes: 0 };
  private readonly pendingSourceCalls = new Map<string, CoreCall[]>();
  private visionCalls = 0;
  private totalCalls = 0;
  get remainingCalls() {
    return Math.max(0, PIPELINE_MAX_CALLS - this.totalCalls);
  }
  constructor(
    private readonly rt: MainRuntime,
    readonly access: Access,
    private readonly captureIndex: CaptureIndex = new Map(),
    private readonly focus?: string[],
    private readonly trigger = "manual"
  ) {}
  private touch() {
    if (this.controller.signal.aborted) return;
    this.expires = Date.now() + READ_SESSION_IDLE_MS;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), READ_SESSION_IDLE_MS).unref();
  }
  close() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.days.clear();
    this.pendingSourceCalls.clear();
    for (const source of this.streams.keys()) this.release(source);
  }
  private recordSourceCall(source: string, call: CoreCall) {
    const bucket = this.pendingSourceCalls.get(source) ?? [];
    bucket.push(call);
    this.pendingSourceCalls.set(source, bucket);
  }
  private drainSourceCalls(source: string): CoreCall[] | undefined {
    const bucket = this.pendingSourceCalls.get(source);
    if (!bucket?.length) return undefined;
    this.pendingSourceCalls.delete(source);
    return bucket;
  }
  private release(source: string, reader = this.streams.get(source)) {
    if (!reader || this.streams.get(source) !== reader) return;
    this.streams.delete(source);
    // Closing an async iterator alone waits for a blocked next(). Abort its underlying socket first.
    reader.controller.abort();
    void reader.pages.then((pages) => pages.return(undefined)).catch(() => {});
  }
  private async stream(
    b: Binding,
    until: string,
    signal: AbortSignal,
    known: ReadIndex,
    priority?: string[]
  ) {
    const { rt, access } = this;
    check(Date.parse(until) <= Date.now(), "超出授权时点");
    if (b.category === "capture") {
      const mode = access.auth.selection.captureAttachments;
      const engine = access.auth.models?.readers[b.source];
      const readerRoute = selectedReader(access.routes, b.source);
      const routeSupportsVision =
        readerRoute.kind !== "acp" &&
        Boolean(readerRoute.profile || readerRoute.provider.startsWith("api:")) &&
        modelSupportsVision(readerRoute.model) !== false;
      return readCaptures(b, rt.dataDir, until, signal, known, this.captureIndex, this.days, {
        mode,
        engine,
        exportOrigins: access.exportOrigins,
        budget: this.captureBudget,
        visual:
          mode === "vision" && !b.localOnly && routeSupportsVision
            ? async (jpeg, part) => {
                check(++this.visionCalls <= 4, "本轮识图调用已达上限");
                const response = await this.complete(visionRequest(b.source), part, jpeg, false, b.source);
                await this.revalidate(part);
                return visionText(response);
              }
            : undefined,
      });
    }
    if (b.category === "workspace") {
      const project = requireItem(access.options.projects.find((p) => p.id === b.account));
      return readProject(
        b,
        project,
        until,
        signal,
        known,
        access.excludedRoot,
        access.auth.selection.officeProjectIds?.includes(project.id),
        access.exportOrigins,
        priority
      );
    }
    if (b.category === "calendar") {
      const feeds = await rt.configStore.listCalendarFeeds();
      const feed = requireItem(
        feeds.find((f) => f.enabled && f.id === b.account),
        "日历选择已改变"
      );
      return readCalendar(feed, b, until, signal, known);
    }
    if (b.category === "chat") return readChat(rt.db, b, until, signal, known);
    if (b.category === "cli" || b.category === "mcp") {
      const grant = grantForBinding(b, access.auth.selection.connectors ?? []);
      const ownerName =
        access.auth.selection.name.trim() || access.options.suggestedIdentity?.name || undefined;
      const pausedSet = new Set(access.auth.selection.paused ?? []);
      const coveredBuiltInSources = (access.auth.selection.connectors ?? [])
        .filter(
          (other) =>
            other.instance === grant.instance &&
            other.account === grant.account &&
            other.tool !== grant.tool &&
            other.tool !== "__autonomous_cli__" &&
            !pausedSet.has(sourceFor(other).source)
        )
        .map((other) => {
          const otherSource = sourceFor(other).source;
          const otherBinding = access.auth.bindings.find((item) => item.source === otherSource);
          return otherBinding ? `${otherBinding.label} (${other.tool})` : other.tool;
        });
      return readConnector(rt, b, grant, until, signal, known, () => this.revalidate(signal), priority, {
        ownerName,
        events:
          !b.localOnly && access.auth.selection.automation?.events
            ? {
                revision: access.auth.revision,
                cadence: access.auth.selection.automation.cadence,
                rules: access.auth.selection.rules,
              }
            : undefined,
        coveredBuiltInSources,
        complete: (req, callSignal) =>
          this.complete({ ...req, source: b.source }, callSignal, undefined, false, b.source),
      });
    }
    const category = b.category;
    const accounts = await rt.configStore.listMailAccountsWithSecrets();
    const rawAccount = requireItem(
      accounts.find((a: MailAccountConfig) => a.enabled && mailBinding(a, category).source === b.source),
      "邮箱已撤权"
    );
    const account =
      rawAccount.authType === "xoauth2" && rt.mailOAuth
        ? await rt.mailOAuth.ensureFreshAccount(rawAccount, { signal })
        : rawAccount;
    signal.throwIfAborted();
    return readMailbox(account, b, until, signal, known);
  }
  private async revalidate(signal: AbortSignal) {
    signal.throwIfAborted();
    const {
      rt,
      access: { auth },
    } = this;
    const current = await findAccess(rt, auth.selection, auth.revision, false, auth);
    signal.throwIfAborted();
    if (
      current.options.unavailable ||
      hash(current.auth) !== hash(auth) ||
      !sameReaders(this.access.routes, current.routes)
    ) {
      // A restored configuration cannot revalidate a capability that has already been revoked.
      this.close();
      throw new Error("身份、范围或模型配置已经改变，旧授权失效");
    }
  }
  async *thread(source: string, target: string, start: number, until: string, clearedAt?: number) {
    const signal = this.controller.signal;
    const binding = requireItem(this.access.auth.bindings.find((b) => b.source === source));
    const category = binding.category;
    check(
      (category === "mail" || category === "sent") &&
        !binding.localOnly &&
        this.trigger === "event" &&
        Date.parse(until) <= Date.now(),
      "线程不在本轮范围"
    );
    const live = () => {
      signal.throwIfAborted();
      check(this.includesSource(source) && Date.now() < this.expires, "来源已暂停或授权已失效");
    };
    live();
    await this.revalidate(signal);
    const accounts = await this.rt.configStore.listMailAccountsWithSecrets();
    const rawAccount = requireItem(
      accounts.find((a) => a.enabled && mailBinding(a, category).source === source)
    );
    const account =
      rawAccount.authType === "xoauth2" && this.rt.mailOAuth
        ? await this.rt.mailOAuth.ensureFreshAccount(rawAccount, { signal })
        : rawAccount;
    for await (const page of readMailbox(account, binding, until, signal, [], {
      kind: "thread",
      target,
      start,
      live,
      sentThread: true,
      clearedAt,
    })) {
      await this.revalidate(signal);
      live();
      this.touch();
      yield page;
    }
  }
  includesSource(source: string) {
    return (
      (!this.focus || this.focus.includes(source)) && !this.access.auth.selection.paused?.includes(source)
    );
  }
  async handle(job: HostJob, interrupt: AbortSignal): Promise<HostResult> {
    const signal = AbortSignal.any([interrupt, this.controller.signal]);
    const { token, query } = job;
    signal.throwIfAborted();
    check(token === this.token && Date.now() < this.expires, "读取授权已过期");
    this.touch();
    if (query.kind === "release") return this.release(query.source);
    const { rt, access } = this;
    const { auth } = access;
    await this.revalidate(signal);
    if (query.kind === "check") return;
    if (query.kind === "lookback") {
      const { binding, target, until } = query;
      const selected = requireItem(
        auth.bindings.find((b) => b.source === binding.source && hash(b) === hash(binding)),
        "历史原件不在当前授权内"
      );
      check(!selected.localOnly && this.includesSource(selected.source), "来源已暂停或不在本轮范围");
      check(!this.reviewed.has(target.origin), "该版本已定向核对");
      check(this.reviewed.size + this.totalCalls < PIPELINE_MAX_CALLS, "本轮定向核对预算已用完");
      this.reviewed.add(target.origin);
      const part = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const result = await reviewOriginal(rt, access, selected, target, until, part, () =>
        this.revalidate(part)
      );
      await this.revalidate(part);
      return result;
    }
    if (query.kind === "pull") {
      const { binding, until } = query;
      const source = binding.source;
      const selected = requireItem(
        auth.bindings.find((b) => b.source === source && hash(b) === hash(binding)),
        "来源不在授权范围"
      );
      check(this.includesSource(source), "该来源已暂停或不在本轮范围");
      let reader = this.streams.get(source);
      if (!reader) {
        check(!query.cursor, "分页读取缺少起始页");
        const controller = new AbortController();
        check(
          !query.priority ||
            (query.priority.length <= 32 && query.priority.every((id) => /^[a-f0-9]{32}$/.test(id))),
          "事件线索格式错误"
        );
        const pages = this.stream(selected, until, controller.signal, query.known ?? [], query.priority);
        reader = { controller, pages, until, cursor: "", busy: false };
        this.streams.set(source, reader);
      }
      check(
        !reader.busy &&
          reader.cursor === query.cursor &&
          until === reader.until &&
          (!query.cursor || (query.known === undefined && query.priority === undefined)),
        "读取凭证与当前分页不匹配"
      );
      reader.busy = true;
      // A worker timeout belongs to this source only. Cancelling the whole run still closes every reader.
      const stop = () => this.release(source, reader);
      signal.addEventListener("abort", stop, { once: true });
      try {
        const pages = await reader.pages;
        reader.controller.signal.throwIfAborted();
        const next = await pages.next();
        this.touch();
        signal.throwIfAborted();
        reader.controller.signal.throwIfAborted();
        reader.cursor = next.done ? "" : next.value.next;
        if (!reader.cursor) this.release(source, reader);
        if (next.done) return null;
        const s0Calls = this.drainSourceCalls(source);
        return s0Calls ? { ...next.value, calls: [...(next.value.calls ?? []), ...s0Calls] } : next.value;
      } catch (error) {
        this.release(source, reader);
        signal.throwIfAborted();
        throw error;
      } finally {
        reader.busy = false;
        signal.removeEventListener("abort", stop);
      }
    }
    check(
      query.kind === "infer" &&
        ["S1", "S2", "S3", "S4"].includes(query.request?.stage) &&
        query.request.hash === hash(query.request.stage, query.request.system, query.request.input),
      "推理请求与当前阶段或输入不匹配"
    );
    const { source, stage } = query.request;
    if (stage === "S1" && (source || auth.bindings.length)) {
      check(
        source &&
          this.includesSource(source) &&
          auth.bindings.some((b) => b.source === source && !b.localOnly),
        "来源不允许交给初筛模型"
      );
    } else check(!source, "不允许按来源改派关联或判断模型");
    return this.complete(query.request, signal);
  }
  private async complete(
    request: Request,
    signal: AbortSignal,
    jpeg?: string,
    skipPreRevalidate = false,
    s0Source?: string
  ) {
    check(++this.totalCalls <= PIPELINE_MAX_CALLS, "已达到单轮模型调用上限");
    this.touch();
    const { stage, source } = request;
    const { rt, access, token } = this;
    const route =
      stage === "S1" ? selectedReader(access.routes, source) : coreRoute(access.routes.primary, stage);
    const { model, provider } = route;
    const automatic = this.trigger !== "manual" && this.trigger !== "retry";
    budget(rt, automatic);
    const start = Date.now();
    const identity = {
      providerId: provider,
      modelId: model,
      sessionId: "loom:" + token,
      source: automatic ? "loom_auto" : "loom_manual",
    } as const;
    let dispatched = false,
      received = false;
    const send: typeof fetch = (url, init) => {
      // Check again after asynchronous authorization, immediately before the actual dispatch.
      budget(rt, automatic);
      dispatched = true;
      return electronFetch(url, init);
    };
    const acpRunner = async (
      targetRoute: typeof route,
      req: Request,
      callSignal: AbortSignal,
      onUsage?: Parameters<typeof coreEngineCompletion>[4],
      img?: string
    ) => {
      budget(rt, automatic);
      dispatched = true;
      return runCoreAcpCompletion(rt, targetRoute, req, callSignal, onUsage, img);
    };
    try {
      const result = await coreEngineCompletion(
        route,
        request,
        signal,
        send,
        (res, charge) => {
          received = true;
          rt.db.recordUsageEvent({
            ...identity,
            durationMs: Date.now() - start,
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
            totalTokens: res.tokens,
            tokensReported: res.tokens != null,
            costAmount: charge?.amount ?? null,
            costCurrency: charge?.currency ?? null,
          });
        },
        skipPreRevalidate ? undefined : () => this.revalidate(signal),
        jpeg,
        acpRunner
      );
      if (s0Source) {
        const verifiedModel = matchesReportedModel(model, result.reported);
        const rejectedReason = !verifiedModel ? "无法核实响应模型，已停止本次读取规划" : result.rejected;
        this.recordSourceCall(s0Source, {
          stage: "S0",
          source: s0Source,
          provider,
          inputHash: request.hash,
          model,
          reported: result.reported.slice(0, 256),
          attempt: 1,
          elapsedMs: Date.now() - start,
          tokens: result.tokens,
          ...(rejectedReason ? { error: rejectedReason } : {}),
        });
        check(verifiedModel, "无法核实响应模型，已停止本次读取规划");
      }
      this.touch();
      return result;
    } catch (error) {
      // A lost response may still incur a charge. Keep the existing cancellation semantics for
      // manual work, and never mistake an interrupted background call for a free retry.
      if (dispatched && !received && (automatic || !signal.aborted)) {
        rt.db.recordUsageEvent({ ...identity, durationMs: Date.now() - start, tokensReported: false });
        if (s0Source) {
          this.recordSourceCall(s0Source, {
            stage: "S0",
            source: s0Source,
            provider,
            inputHash: request.hash,
            model,
            reported: "",
            attempt: 1,
            elapsedMs: Date.now() - start,
            error: error instanceof Error ? error.message.slice(0, 180) : "调用异常",
          });
        }
      }
      throw error;
    }
  }
}
