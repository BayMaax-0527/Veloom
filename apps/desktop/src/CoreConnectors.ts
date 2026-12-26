import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import {
  hash,
  key,
  type Original,
  type Binding,
  type ReadIndex,
  type ReadPage,
} from "../../../packages/context-loom/src/core/Contracts.js";
import { windowStart } from "../../../packages/context-loom/src/core/WindowAging.js";
import type { McpReadServer } from "../../../packages/config-store/src/StoreMcp.js";
import {
  connectorReadGrantSchema,
  type ConnectorChangeSet,
  type ConnectorReadGrant,
  type ConnectorReadOption,
} from "../../../packages/shared/src/ConnectorReadTypes.js";
import {
  isPluginCompatibleWithEngine,
  type PluginManifest,
} from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import { AUTONOMOUS_SKILLS_TOOL, openCli, prepareCli, type CliTarget } from "./CoreConnectorCli.js";
import { openMcp, prepareMcp, validateMcp, verifyMcpToken, type McpTarget } from "./CoreConnectorMcp.js";
import { program, safeConnectorCustomEnv } from "./CoreConnectorProcess.js";
import {
  adaptProbe,
  invalidateProbe,
  nextProbe,
  planProbe,
  probeFor,
  requireTraceConsent,
  scanProbe,
  type ProbeContext,
  type ProbePolicy,
} from "./CoreConnectorProbe.js";
import { watchProbe } from "./CoreConnectorWatch.js";
import { historicalDetail, metadata, readRows, temporaryDetail } from "./CoreConnectorRows.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import {
  loadSkillGuidesForCli,
  runAutonomousCliCollection,
  type AutonomousCollectorComplete,
  type AutonomousPlanCacheEntry,
} from "./CoreAutonomousSensor.js";
import {
  bindingFor,
  ensure,
  issueText,
  publicIssue,
  Session,
  type Capability,
  type ConnectorGuard,
  type ConnectorHost,
  type Instance,
} from "./CoreConnectorSession.js";

export { confirmConnectorCapture } from "./CoreConnectorProbe.js";
export type { ConnectorChangeSet, ConnectorReadGrant, ConnectorReadOption };
type Target = CliTarget | McpTarget;
type Entry = Omit<Instance, "local"> & {
  plugin?: PluginManifest;
  server?: McpReadServer;
  hasSkills?: boolean;
};
const mcpInstance = (id: string, source: McpReadServer["source"]) => "mcp:" + key("mcp", source, id);
function visible(v: string): string {
  return v
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/https?:\/\/\S+/gi, "插件")
    .slice(0, 120);
}
function label(name: string, id: string) {
  return visible(name) + (name === id ? "" : " · " + visible(id));
}
function insideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

/**
 * Generically auto-discover locally installed CLI binaries matching any host-shipped
 * connector template under `plugins/templates/*` that is not yet installed in `allPlugins`.
 */
export async function autoDetectedLocalCliPlugins(
  rt: ConnectorHost,
  allPlugins: readonly PluginManifest[]
): Promise<PluginManifest[]> {
  if (typeof rt.configStore.listSkills !== "function" || !rt.bundledPluginsDir) return [];
  let bundledRoot: string;
  try {
    bundledRoot = await realpath(rt.bundledPluginsDir);
  } catch {
    return [];
  }
  const templatesDir = join(bundledRoot, "templates");
  const entries = (await readdir(templatesDir, { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!entries.length) return [];

  const installedIds = new Set(allPlugins.map((p) => p.id));
  const installedCmds = new Set(
    allPlugins.map((p) => (p.cli?.command ? basename(p.cli.command).toLowerCase() : "")).filter(Boolean)
  );
  const dirs = managedConnectorSearchDirs(rt.dataDir);
  const detected: PluginManifest[] = [];

  for (const dirEntry of entries) {
    const tplPath = join(templatesDir, dirEntry.name, "plugin.json");
    let raw: PluginManifest;
    try {
      const actual = await realpath(tplPath);
      if (!insideDir(bundledRoot, actual) || (await stat(actual)).size > 256_000) continue;
      raw = JSON.parse(await readFile(actual, "utf8")) as PluginManifest;
    } catch {
      continue;
    }
    const rawCmd = raw?.cli?.command?.trim();
    if (!raw?.id || !rawCmd || !isPluginCompatibleWithEngine(raw.engineScope, "veloom")) continue;
    const cmdBase = basename(rawCmd).toLowerCase();
    if (installedIds.has(raw.id) || installedCmds.has(cmdBase)) continue;
    const customEnv = safeConnectorCustomEnv(
      rt.cachedPreferences?.runtimeEnv?.customVars,
      rawCmd,
      raw.cli?.allowedEnvPrefixes
    );
    const bin = await program(rawCmd, [], customEnv, dirs, {
      keychainFallbackEnv: raw.cli?.keychainFallbackEnv,
    }).catch(() => null);
    if (!bin) continue;

    installedIds.add(raw.id);
    installedCmds.add(cmdBase);
    detected.push({
      ...raw,
      category: raw.category ?? "connector",
      skillsCount: raw.skillsCount ?? 0,
      mcpServersCount: raw.mcpServersCount ?? 0,
      enabled: true,
      bundled: false,
      path: tplPath,
      cli: { ...raw.cli!, command: bin.executable },
      settings: { ...(raw.settings ?? {}), cliCommand: bin.executable },
    });
  }
  return detected;
}

async function catalog(rt: ConnectorHost, selected: string[], cliOnly = false) {
  const store = rt.configStore;
  const allPlugins = typeof store.listPlugins === "function" ? await store.listPlugins() : [];
  // Autonomous discovery runs in the desktop without a native engine session.
  const plugins = allPlugins.filter(
    (p) => p.enabled && isPluginCompatibleWithEngine(p.engineScope, "veloom")
  );
  const autoPlugins = await autoDetectedLocalCliPlugins(rt, allPlugins);
  plugins.push(...autoPlugins);
  const servers =
    cliOnly || typeof store.listMcpServers !== "function"
      ? []
      : selected.length && store.listMcpServersForRead
        ? await store.listMcpServersForRead(
            (id, source) => selected.includes(mcpInstance(id, source)),
            "veloom"
          )
        : await store.listMcpServers("veloom");
  const entries: Entry[] = [];
  for (const plugin of plugins) {
    if (plugin.cli) {
      // Workspace tools can ship chat instructions without providing any autonomous read operation.
      if (plugin.category === "workspace" && !plugin.senseSources?.length) continue;
      const guides = await loadSkillGuidesForCli(rt, plugin).catch(() => []);
      entries.push({
        instance: "cli:" + key("cli", plugin.id),
        kind: "cli",
        plugin,
        hasSkills: guides.length > 0,
        label: label(plugin.name, plugin.id),
      });
    }
  }
  for (const server of servers) {
    if (!server.enabled) continue;
    const owners = plugins.filter((p) => p.mcpServers?.some((m) => m.enabled && m.id === server.id));
    // Do not resolve a hidden plugin server through a colliding user registration.
    const owner = server.source === "plugin" && owners.length === 1 ? owners[0] : undefined;
    // Pure workspace utility plugins (e.g. charts) without declared senseSources are chat tools, not Loomi background sources.
    if (owner?.category === "workspace" && !owner.senseSources?.length) continue;
    entries.push({
      instance: mcpInstance(server.id, server.source),
      kind: "mcp",
      server,
      plugin: owner,
      label: label(server.name, server.id),
    });
  }
  return entries;
}
function basic(entry: Entry, entries: Entry[], masked: boolean) {
  ensure(entries.filter((e) => e.instance === entry.instance).length === 1, "插件实例标识重复");
  if (entry.kind === "cli") {
    ensure(entry.plugin?.senseSources?.length, "此插件尚未声明可独立读取的只读来源");
  } else {
    const server = entry.server!;
    ensure(server.source !== "plugin" || entry.plugin, "无法确认 MCP 服务所属插件");
    validateMcp(server, masked);
  }
}
async function prepare(rt: ConnectorHost, entries: Entry[], instance: string): Promise<Target> {
  const entry = entries.find((e) => e.instance === instance);
  ensure(entry, "插件已停用或移除");
  basic(entry, entries, false);
  const { label, kind } = entry;
  const source = { label, kind, instance };
  if (kind === "cli") return prepareCli(rt, source, entry.plugin!);
  ensure(rt.configStore.listMcpServersForRead, "无法在不刷新其他实例的情况下核对凭据");
  return prepareMcp(source, entry.server!, entry.plugin?.version ?? "");
}
async function current(rt: ConnectorHost, instance: string) {
  return prepare(rt, await catalog(rt, [instance], instance.startsWith("cli:")), instance);
}
function checkGrant(target: Target, grant: ConnectorReadGrant) {
  const local = target.kind === "cli" ? target.scopes.get(grant.tool) : target.local;
  ensure(
    local &&
      target.kind === grant.kind &&
      target.instance === grant.instance &&
      grant.revision.startsWith(local + "."),
    "插件、凭据或读取范围已改变，请重新核对授权"
  );
  let label = grant.tool;
  if (target.kind === "cli") {
    if (grant.tool === AUTONOMOUS_SKILLS_TOOL) {
      label = `技能自主只读采集（${target.skillGuides.length} 项技能）`;
    } else {
      const spec = target.specs.find((s) => s.senseId === grant.tool);
      ensure(spec, "原只读声明已不可用");
      label = spec.label;
    }
  }
  return target.label + " · " + grant.account + " · " + label;
}

/** Offline catalog. No subprocess, login, remote inventory, grant refresh or tool call. */
export async function listConnectorReads(rt: ConnectorHost, grants: ConnectorReadGrant[] = []) {
  const options: ConnectorReadOption[] = [],
    bindings: Binding[] = [];
  const selected = grants.map((g) => connectorReadGrantSchema.parse(g));
  const detailed = selected.filter((g) => g.kind === "mcp").map((g) => g.instance);
  const entries = await catalog(rt, detailed).catch((error) => {
    throw publicIssue(error);
  });
  const distinct = new Set<string>();
  for (const entry of entries) {
    const { instance, kind, label } = entry;
    if (distinct.has(instance)) continue;
    distinct.add(instance);
    const root: ConnectorReadOption = { instance, kind, label };
    if (entry.plugin && visible(entry.plugin.id) === entry.plugin.id)
      root.pluginKey = "veloom:" + entry.plugin.id;
    else if (entry.server?.source === "user" && visible(entry.server.id) === entry.server.id)
      root.pluginKey = "mcp:" + entry.server.id;
    const chosen = selected.filter((g) => g.instance === instance);
    let target: Target | undefined;
    try {
      basic(entry, entries, !detailed.includes(instance));
      if (chosen.length) target = await prepare(rt, entries, instance);
      root.inspect = true;
    } catch (e) {
      root.unavailable = issueText(e);
    }
    options.push(root);
    for (const grant of chosen) {
      const saved: ConnectorReadOption = { instance, kind, label: label + " · " + grant.tool, grant };
      try {
        ensure(target, root.unavailable ?? "所选插件不可用");
        ensure(
          chosen.filter((g) => g.tool === grant.tool && g.account === grant.account).length === 1,
          "同一账号的工具重复授权"
        );
        saved.label = checkGrant(target, grant);
        saved.events = grant.revision.endsWith(".1");
        saved.effects = probeFor(rt, bindingFor(grant, saved.label).source).effects;
        bindings.push(bindingFor(grant, saved.label));
      } catch (e) {
        saved.unavailable = issueText(e);
      }
      options.push(saved);
    }
  }
  for (const grant of selected.filter((g) => !distinct.has(g.instance)))
    options.push({
      grant,
      label: grant.account + " · " + grant.tool,
      kind: grant.kind,
      instance: grant.instance,
      unavailable: "原插件已停用或移除",
    });
  return { options, bindings };
}
export function grantForBinding(binding: Binding, grants: ConnectorReadGrant[]) {
  const matches = grants.filter((g) => hash(bindingFor(g, binding.label)) === hash(binding));
  ensure(matches.length === 1, "未找到唯一匹配的插件授权");
  return connectorReadGrantSchema.parse(matches[0]);
}

function signalFor(rt: ConnectorHost, signal: AbortSignal) {
  return rt.extensionConnections ? AbortSignal.any([signal, rt.extensionConnections.signal]) : signal;
}
async function capabilities(target: Target, session: Session, account?: string) {
  return target.kind === "cli" ? openCli(target, session, account) : openMcp(target, session);
}

/** Renewal belongs to a requested session, never an overview. Stable authority
 * permits future sessions; the connection itself stays on one actual bearer. */
function operation(
  rt: ConnectorHost,
  instance: string,
  signal: AbortSignal,
  metadata: boolean,
  grant?: ConnectorReadGrant,
  guard?: ConnectorGuard
) {
  let pinned: string | undefined;
  const session = new Session(
    signalFor(rt, signal),
    async () => {
      await guard?.();
      if (!grant && !pinned) return;
      const target = await current(rt, instance);
      if (grant) checkGrant(target, grant);
      if (pinned) {
        ensure(
          target.kind === "mcp" &&
            target.server.readAuth &&
            hash(target.local, target.server.headers?.Authorization) === pinned,
          "读取期间凭据已改变，已停止旧连接"
        );
        verifyMcpToken(target.server);
      }
    },
    metadata
  );
  const open = async () => {
    let target = await session.wait(() => current(rt, instance));
    if (grant) checkGrant(target, grant);
    if (target.kind !== "mcp" || !target.server.readAuth) return target;
    const { id, readAuth } = target.server;
    if (readAuth.due) {
      const store = rt.configStore;
      ensure(store.renewMcpServerForRead, "此实例无法独立续期，请在前台核对授权");
      const status = await session.call((cancel) =>
        store.renewMcpServerForRead!(id, readAuth.identity, cancel)
      );
      ensure(status !== "later" && status !== "cooldown", "插件续期暂不可用，请稍后重试");
      ensure(status !== "revoked", "插件授权已撤销，请在前台核对账号");
      const fresh = await session.wait(() => current(rt, instance));
      ensure(
        fresh.kind === "mcp" &&
          fresh.local === target.local &&
          fresh.server.readAuth?.identity === readAuth.identity,
        "续期期间插件配置或授权已改变"
      );
      target = fresh;
    }
    verifyMcpToken(target.server);
    pinned = hash(target.local, target.server.headers?.Authorization);
    return target;
  };
  return { session, open };
}

/** Only from an explicit foreground action. Metadata and auth checks, never a data call. */
export async function inspectConnectorReads(
  rt: ConnectorHost,
  instance: string,
  signal: AbortSignal
): Promise<ConnectorReadOption[]> {
  const { session, open } = operation(rt, instance, signal, true);
  let label = "插件";
  try {
    const target = await open();
    label = target.label;
    const list = await capabilities(target, session);
    ensure(
      (await session.wait(() => current(rt, instance))).local === target.local,
      "插件配置在核对期间发生变化"
    );
    await session.verify();
    return list.map((item) => item.option);
  } catch (e) {
    if (signal.aborted) throw publicIssue(e);
    return [
      { instance, kind: instance.startsWith("cli:") ? "cli" : "mcp", label, unavailable: issueText(e) },
    ];
  } finally {
    session.close();
  }
}

async function selectedCapability(
  binding: Binding,
  input: ConnectorReadGrant,
  until: string,
  run: ReturnType<typeof operation>
) {
  const { session, open } = run;
  session.check();
  ensure(
    new Date(until).toISOString() === until && Date.parse(until) <= Date.now(),
    "插件读取时间超出本轮范围"
  );
  const grant = grantForBinding(binding, [input]);
  const target = await open();
  checkGrant(target, grant);
  const list = await capabilities(target, session, grant.account);
  const matches = list.filter(
    (c) =>
      c.option.grant?.revision === grant.revision &&
      c.option.grant.tool === grant.tool &&
      c.option.grant.account === grant.account
  );
  ensure(matches.length === 1, "服务版本、原始工具或账号权限已改变，请重新核对");
  const capability: Capability = matches[0];
  await session.verify();
  return capability;
}

const autonomousPlanCaches = new WeakMap<ConnectorHost, Map<string, AutonomousPlanCacheEntry>>();

function hostPlanCache(rt: ConnectorHost): Map<string, AutonomousPlanCacheEntry> {
  let cache = autonomousPlanCaches.get(rt);
  if (!cache) {
    cache = new Map();
    autonomousPlanCaches.set(rt, cache);
  }
  return cache;
}

export async function* readConnector(
  rt: ConnectorHost,
  binding: Binding,
  grant: ConnectorReadGrant,
  until: string,
  signal: AbortSignal,
  known: ReadIndex = [],
  guard?: ConnectorGuard,
  priority?: string[],
  autonomous?: {
    complete: AutonomousCollectorComplete;
    events?: ProbePolicy;
    ownerName?: string;
    coveredBuiltInSources?: readonly string[];
  }
): AsyncGenerator<ReadPage> {
  const run = operation(rt, grant.instance, signal, false, grant, guard);
  const { session } = run;
  try {
    const capability = await selectedCapability(binding, grant, until, run);
    const policy = autonomous?.events;
    const probe = probeFor(rt, binding.source, policy?.revision);
    requireTraceConsent(probe, grant, capability.option.effects);
    if (capability.autonomous) {
      ensure(autonomous?.complete, "技能自主只读采集需要可用的推理模型，请先在模型设置中配置引擎");
      const from = windowStart(until);
      const { items, gaps } = await runAutonomousCliCollection({
        binding,
        programSpec: capability.autonomous.program,
        commandBase: capability.autonomous.commandBase,
        profile: capability.autonomous.profile,
        profileFlag: capability.autonomous.profileFlag,
        ownerName: autonomous.ownerName,
        coveredBuiltInSources: autonomous.coveredBuiltInSources,
        guides: capability.autonomous.guides,
        reads: capability.autonomous.reads,
        chatDispatch: capability.autonomous.chatDispatch,
        from,
        until,
        session,
        complete: autonomous.complete,
        verifyActor: capability.autonomous.verifyActor,
        planCache: hostPlanCache(rt),
        checkEffects: (effects) => requireTraceConsent(probe, grant, effects, false),
      });
      if (policy) {
        const entries = [
          ...known,
          ...items.map(({ object, version, title }) => ({ object, version, title, id: "" })),
        ];
        await planProbe(
          probe,
          capability,
          policy,
          entries,
          autonomous.complete,
          session,
          until,
          hostPlanCache(rt).get(binding.source)
        );
        requireTraceConsent(probe, grant);
      }
      const hints = new Map(known.map((item) => [item.object, item]));
      const freshItems = [];
      const unchanged: string[] = [];
      for (const item of items) {
        const prev = hints.get(item.object);
        if (prev?.version === item.version) unchanged.push(prev.id);
        else freshItems.push(item);
      }
      await session.verify();
      yield {
        source: binding.source,
        fingerprint: binding.fingerprint,
        cursor: "",
        next: "",
        from,
        until,
        items: freshItems,
        unchanged,
        gaps,
        complete: gaps.length === 0,
      };
      return;
    }
    if (policy && autonomous) {
      await planProbe(probe, capability, policy, known, autonomous.complete, session, until);
      requireTraceConsent(probe, grant);
    }
    try {
      const reader = policy ? adaptProbe(capability, probe, session) : capability;
      for await (const page of readRows(reader, binding, until, known, session, priority)) {
        session.check();
        if (page.gaps.length && policy) invalidateProbe(probe, "原件字段或分页无法核实");
        yield page;
      }
    } catch (error) {
      if (policy && !signal.aborted) invalidateProbe(probe, issueText(error));
      throw error;
    }
  } catch (e) {
    throw publicIssue(e);
  } finally {
    session.close();
  }
}

export function connectorChanges(
  rt: ConnectorHost,
  binding: Binding,
  grant: ConnectorReadGrant,
  until: string,
  signal: AbortSignal,
  guard?: ConnectorGuard,
  windows?: import("./CoreConnectorRows.js").MetadataWindows,
  lower?: string
): Promise<ConnectorChangeSet>;
export function connectorChanges(
  rt: ConnectorHost,
  binding: Binding,
  grant: ConnectorReadGrant,
  until: string,
  signal: AbortSignal,
  guard: ConnectorGuard | undefined,
  windows: import("./CoreConnectorRows.js").MetadataWindows | undefined,
  lower: string | undefined,
  context: ProbeContext
): Promise<ConnectorChangeSet<Original>>;
export async function connectorChanges(
  rt: ConnectorHost,
  binding: Binding,
  grant: ConnectorReadGrant,
  until: string,
  signal: AbortSignal,
  guard?: ConnectorGuard,
  windows?: import("./CoreConnectorRows.js").MetadataWindows,
  lower?: string,
  context?: ProbeContext
): Promise<ConnectorChangeSet<Original>> {
  const probe = probeFor(rt, binding.source, context?.revision);
  const plan = probe.plan;
  if (context) {
    await guard?.();
    signal.throwIfAborted();
    context.listenerSignal.throwIfAborted();
    if (plan?.mode === "review" && probe.reviewAt && probe.reviewAt > Date.parse(until)) {
      return { status: "limited", changes: [], nextProbeAt: new Date(probe.reviewAt).toISOString() };
    }
    if (plan?.mode === "off")
      return {
        status: "limited",
        changes: [],
        nextProbeAt: new Date(Date.parse(until) + 86400000).toISOString(),
      };
    if (!plan || probe.expires <= Date.parse(until) || plan.mode === "review") {
      const expires = plan && probe.expires <= Date.parse(until);
      if (expires) invalidateProbe(probe, "临时计划已到期，请复核频率、读取对象和继续关注的依据");
      const nextProbeAt = nextProbe(probe, context, until);
      if (plan?.mode === "review")
        invalidateProbe(probe, "按计划低频复核，检查是否有更可靠信号或可结束专项复查");
      return { status: "limited", changes: [], review: "due", nextProbeAt };
    }
  }
  const read = async (
    time: string,
    part: AbortSignal,
    check: ConnectorGuard | undefined,
    live?: ProbeContext,
    push = false
  ) => {
    const run = operation(rt, grant.instance, part, true, grant, check);
    try {
      ensure(live || grant.revision.endsWith(".1"), "该来源未声明独立元数据，不触发后台读取");
      const cap = await selectedCapability(binding, grant, time, run);
      requireTraceConsent(probe, grant, cap.option.effects);
      const result = live
        ? await scanProbe(cap, probe, binding, time, run.session, live, push ? undefined : windows, lower)
        : await metadata(cap, binding, time, run.session, windows, lower);
      await run.session.verify();
      return result;
    } finally {
      run.session.close();
    }
  };
  try {
    if (context && plan?.mode === "push" && !probe.stop) {
      const check = async () => {
        await context.guardListener();
      };
      const listener = operation(rt, grant.instance, context.listenerSignal, false, grant, check);
      await watchProbe(
        probe,
        context,
        listener.session,
        async () => {
          const cap = await selectedCapability(binding, grant, until, listener);
          requireTraceConsent(probe, grant, cap.option.effects);
          return cap;
        },
        (eventQuota) =>
          read(new Date().toISOString(), listener.session.signal, check, { ...context, eventQuota }, true),
        signal
      );
    }
    const result: ConnectorChangeSet<Original> = await read(until, signal, guard, context);
    connectorRetryFailures.delete(connectorRetryKey(binding));
    if (context && probe.listening) result.listening = true;
    return result;
  } catch (e) {
    if (signal.aborted || context?.listenerSignal.aborted) throw publicIssue(e);
    if (context && plan === probe.plan) invalidateProbe(probe, issueText(e));
    const retry = computeConnectorRetryMs(binding);
    return {
      status: "limited",
      changes: [],
      reason: retry.quarantined
        ? `连接器连续异常，已停止自动重试并隔离，需手动重试或修改配置（${issueText(e)}）`
        : issueText(e),
      ...(context
        ? {
            review: "failed" as const,
            ...(!retry.quarantined
              ? { nextProbeAt: new Date(Date.parse(until) + retry.delayMs).toISOString() }
              : {}),
          }
        : {}),
    };
  }
}

const connectorRetryFailures = new Map<string, number>();

function connectorRetryKey(binding: Binding): string {
  return `${binding.source}::${binding.fingerprint}`;
}

function computeConnectorRetryMs(binding: Binding): { delayMs: number; quarantined: boolean } {
  const k = connectorRetryKey(binding);
  const count = (connectorRetryFailures.get(k) ?? 0) + 1;
  connectorRetryFailures.delete(k);
  connectorRetryFailures.set(k, count);
  if (connectorRetryFailures.size > 256) {
    const oldest = connectorRetryFailures.keys().next().value;
    if (oldest !== undefined) connectorRetryFailures.delete(oldest);
  }
  const delayMs = Math.min(600_000, 30_000 * 2 ** Math.min(count - 1, 5));
  return { delayMs, quarantined: count >= 6 };
}

export async function historicalConnector(
  rt: ConnectorHost,
  binding: Binding,
  grant: ConnectorReadGrant,
  target: import("../../../packages/context-loom/src/core/Lookback.js").LookbackTarget,
  until: string,
  signal: AbortSignal,
  guard?: ConnectorGuard
) {
  const run = operation(rt, grant.instance, signal, false, grant, guard);
  try {
    const cap = await selectedCapability(binding, grant, until, run);
    requireTraceConsent(probeFor(rt, binding.source), grant, cap.option.effects);
    const item = await historicalDetail(cap, binding, target);
    await run.session.verify();
    return item;
  } catch (e) {
    throw publicIssue(e);
  } finally {
    run.session.close();
  }
}

export async function temporaryConnector(
  rt: ConnectorHost,
  binding: Binding,
  grant: ConnectorReadGrant,
  id: string,
  until: string,
  signal: AbortSignal,
  guard: ConnectorGuard,
  inspect: boolean
) {
  const run = operation(rt, grant.instance, signal, false, grant, guard);
  try {
    const cap = await selectedCapability(binding, grant, until, run);
    ensure(cap.detail && !cap.autonomous, "该来源不能按对象读取");
    requireTraceConsent(probeFor(rt, binding.source), grant, cap.option.effects);
    if (inspect) return;
    const item = await temporaryDetail(cap, binding, id, until);
    await run.session.verify();
    return item;
  } catch (e) {
    throw publicIssue(e);
  } finally {
    run.session.close();
  }
}
