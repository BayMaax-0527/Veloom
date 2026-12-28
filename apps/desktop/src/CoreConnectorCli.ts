import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hash } from "../../../packages/context-loom/src/core/Contracts.js";
import {
  formatMultiGroupSenseId,
  MAX_CONNECTOR_GROUPS_PER_ACCOUNT,
  parseMultiSelectSetting,
  type PluginCliAuthProbeSpec,
  type PluginDispatchActionSpec,
  type PluginManifest,
  type PluginSenseSourceSpec,
} from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import { buildDeclarativeSenseArgv } from "./PluginCliAuth.js";
import {
  cliOutput,
  configuredValue,
  program,
  safeConnectorCustomEnv,
  type Program,
} from "./CoreConnectorProcess.js";
import { field, pathValue, payload } from "./CoreConnectorRows.js";
import {
  loadSkillGuidesForCli,
  skillGuidesFingerprint,
  type SkillGuideEntry,
} from "./CoreAutonomousSensor.js";
import {
  ConnectorIssue,
  ensure,
  json,
  option,
  record,
  type Capability,
  type ChatDispatchBindingSpec,
  type ConnectorHost,
  type Instance,
  type Query,
  type Session,
  type TaskDispatchBindingSpec,
} from "./CoreConnectorSession.js";

export const AUTONOMOUS_SKILLS_TOOL = "autonomous_skills";

type ReadSpec = PluginSenseSourceSpec & {
  metadataArgsTemplate?: string[];
  settingsOverride?: Record<string, string>;
  targetGroupId?: string;
  targetAccount?: string;
  targetIdentityKind?: "user" | "bot" | "unknown";
  targetGroupLabel?: string;
};
export interface CliTarget extends Instance {
  kind: "cli";
  pluginId: string;
  process: Program;
  commandBase: string;
  activeProfile?: string;
  specs: ReadSpec[];
  chatDispatchAction?: { actionName: string; chatIdPattern?: string };
  taskDispatchAction?: { actionName: string };
  skillGuides: SkillGuideEntry[];
  skillSpecs: ReadSpec[];
  scopes: ReadonlyMap<string, string>;
  settings: Record<string, string>;
  probe?: PluginCliAuthProbeSpec;
  versionArgs: string[];
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
/** Local skills provide guidance only. A read needs a matching host-shipped declaration. */
export async function trustedSource(host: ConnectorHost, plugin: PluginManifest): Promise<PluginManifest> {
  const matches: PluginManifest[] = [];
  try {
    const bundled = await realpath(host.bundledPluginsDir);
    const templates = join(bundled, "templates");
    const files = plugin.bundled
      ? [plugin.path]
      : (await readdir(templates, { withFileTypes: true }).catch(() => []))
          .filter((d) => d.isDirectory())
          .map((d) => join(templates, d.name, "plugin.json"));
    for (const file of files) {
      try {
        const actual = await realpath(file);
        if (!inside(bundled, actual) || (await stat(actual)).size > 256000) continue;
        const source = JSON.parse(await readFile(actual, "utf8")) as PluginManifest;
        if (source.id === plugin.id) matches.push(source);
      } catch {
        /* Missing or malformed declarations are not authority. */
      }
    }
  } catch {
    /* Bundled directory unavailable in test or custom environment */
  }
  ensure(matches.length === 1, "未找到唯一的内置只读插件声明");
  const trusted = matches[0];
  ensure(
    trusted.cli?.command &&
      plugin.cli?.command &&
      trusted.version === plugin.version &&
      basename(trusted.cli.command.trim()) === basename(plugin.cli.command.trim()) &&
      hash(trusted.cli.authProbe ?? null) === hash(plugin.cli.authProbe ?? null),
    "插件程序、版本或账号检查声明未通过核对"
  );
  return trusted;
}

const TRUSTED_CLI_OVERRIDE_UNIX_DIRS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/opt/homebrew/Cellar",
  "/opt/homebrew/opt",
  "/opt/homebrew/lib/node_modules",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/local/Cellar",
  "/usr/local/opt",
  "/usr/local/lib/node_modules",
  "/usr/bin",
  "/bin",
  "/usr/lib/node_modules",
  "/snap/bin",
  "/Applications/LibreOffice.app/Contents/MacOS",
];

function sameCliCommandBasename(a: string, b: string): boolean {
  const ba = basename(a);
  const bb = basename(b);
  if (ba === bb) return true;
  if (process.platform === "win32") {
    const strip = (s: string) => s.replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
    return strip(ba) === strip(bb);
  }
  return false;
}

function trustedCliOverrideRoots(dataDir: string, managedDirs: readonly string[]): string[] {
  const home = homedir();
  const roots: string[] = [...managedDirs];
  if (dataDir.trim()) roots.push(resolve(dataDir));
  if (process.platform === "win32") {
    for (const dir of [
      ...platformAdapter.extraSystemBinDirs(),
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA,
      process.env.APPDATA,
      join(home, "scoop"),
      join(home, ".cargo", "bin"),
      join(home, ".local", "bin"),
    ]) {
      if (dir?.trim()) roots.push(dir.trim());
    }
  } else {
    roots.push(
      ...TRUSTED_CLI_OVERRIDE_UNIX_DIRS,
      join(home, ".local", "bin"),
      join(home, ".volta"),
      join(home, ".nvm"),
      join(home, ".fnm"),
      join(home, ".local", "share", "mise"),
      join(home, ".local", "share", "pnpm"),
      join(home, ".cargo", "bin"),
      join(home, ".npm-global"),
      join(home, ".yarn", "bin"),
      join(home, ".asdf"),
      join(home, "go", "bin"),
      join(home, "bin"),
      join(home, "Applications")
    );
  }
  return Array.from(new Set(roots.map((r) => resolve(r))));
}

/**
 * Validates an optional `settings.cliCommand` override so arbitrary paths outside
 * Veloom's managed runtime/data directory or standard system/user bin directories
 * (e.g. `/tmp/evil/dws`) cannot be executed by a plugin connector.
 */
export async function resolveTrustedCliCommandOverride(
  configuredSetting: unknown,
  defaultCmd: string,
  dataDir: string,
  managedDirs: readonly string[]
): Promise<string> {
  const raw = typeof configuredSetting === "string" ? configuredSetting.trim() : "";
  if (!raw || raw === defaultCmd) return defaultCmd;
  if (!isAbsolute(raw)) {
    if (!sameCliCommandBasename(raw, defaultCmd)) return defaultCmd;
    ensure(!/[\\/]/.test(raw), "自定义插件程序仅支持可执行文件名或受信任目录内的绝对路径");
    return raw;
  }
  ensure(sameCliCommandBasename(raw, defaultCmd), "自定义插件程序文件名与内置声明不一致");
  const resolvedCandidate = resolve(raw);
  const realCandidate = await realpath(resolvedCandidate).catch(() => null);
  ensure(realCandidate !== null, "自定义插件程序不存在或无法访问");
  const roots = trustedCliOverrideRoots(dataDir, managedDirs);
  const realRoots = await Promise.all(roots.map((r) => realpath(r).catch(() => r)));
  const allRoots = Array.from(new Set([...roots, ...realRoots]));
  const inTrustedRoot = (target: string) =>
    allRoots.some((root) => target !== root && isContainedPath(target, root));
  ensure(
    inTrustedRoot(resolvedCandidate) && inTrustedRoot(realCandidate),
    "自定义插件程序路径不在受信任的系统或托管安装目录中"
  );
  return resolvedCandidate;
}

function connectorSearchDirs(host: ConnectorHost, pluginId: string) {
  // Another connector's private installation must not override a binary with the same name.
  return managedConnectorSearchDirs(host.dataDir).filter(
    (path) => basename(path) === "plugin-cli-runtime" || "veloom.connector." + basename(path) === pluginId
  );
}

/** Background identity discovery has no general permission to execute plugin-supplied arguments. */
export async function trustedIdentityPlugins(host: ConnectorHost, plugins: readonly PluginManifest[]) {
  const approved: PluginManifest[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled || !plugin.cli?.command) continue;
    const trusted = await trustedSource(host, plugin).catch(() => undefined);
    if (!trusted?.cli || hash(trusted.cli.identityArgs ?? null) !== hash(plugin.cli.identityArgs ?? null))
      continue;
    const profile = plugin.settings?.[trusted.cli.authProbe?.profileSettingKey ?? "defaultProfile"];
    if (profile && !safeArg(profile)) continue;
    const resolved = await program(trusted.cli.command, [], {}, connectorSearchDirs(host, trusted.id)).catch(
      () => undefined
    );
    if (!resolved) continue;
    if (
      plugin.cli.command !== trusted.cli.command &&
      (!isAbsolute(plugin.cli.command) ||
        (await realpath(plugin.cli.command).catch(() => "")) !== resolved.executable)
    )
      continue;
    approved.push({ ...plugin, cli: { ...trusted.cli, command: resolved.executable } });
  }
  return approved;
}

function safeArg(value: unknown): value is string {
  return configuredValue(value) && (value as string).length <= 1024 && !/^[-@]|\s$|^\s/.test(value as string);
}
function settingNames(argv: string[]) {
  return argv.flatMap((arg) =>
    [...arg.matchAll(/\{\{setting\.([a-zA-Z0-9_]+)\}\}/g)].map((match) => match[1])
  );
}
function supports(args: string[], name: string) {
  return args.some((arg) => arg.includes("{{" + name + "}}"));
}
export async function prepareCli(
  host: ConnectorHost,
  source: Omit<Instance, "local">,
  plugin: PluginManifest
): Promise<CliTarget> {
  ensure(plugin.enabled && plugin.cli?.command, "插件没有声明可读取的程序");
  const [trusted, skillGuides] = await Promise.all([
    trustedSource(host, plugin),
    loadSkillGuidesForCli(host, plugin),
  ]);
  ensure(
    (plugin.senseSources?.length ?? 0) > 0 || skillGuides.length > 0,
    "插件没有声明可读取的来源或匹配的本地技能"
  );
  const probe = trusted.cli?.authProbe;
  const versionArgs = trusted.cli?.versionArgs?.length ? trusted.cli.versionArgs : ["--version"];
  ensure(
    (!probe || (probe.authenticatedPath && probe.statusArgs?.length)) &&
      trusted.cli?.versionArgs?.length &&
      hash(trusted.cli.versionArgs) === hash(plugin.cli.versionArgs),
    "插件程序、版本或账号检查声明未通过核对"
  );
  const settings = plugin.settings ?? {};
  const selectedSettings = (keys: Iterable<string>) =>
    Object.fromEntries([...keys].map((k) => [k, settings[k] ?? ""]));
  const keys = new Set<string>(
    probe ? settingNames([...probe.statusArgs, ...(probe.profileListArgs ?? [])]) : []
  );
  if (probe?.profileSettingKey) keys.add(probe.profileSettingKey);
  const activeProfile = probe?.profileSettingKey
    ? settings[probe.profileSettingKey]?.trim() || undefined
    : settings.defaultProfile?.trim() || undefined;
  const auth = selectedSettings(keys);
  const inputs = new Map<string, Record<string, string>>();
  const specs: ReadSpec[] = [];
  const declarations: ReadSpec[] = trusted.senseSources ?? [];
  for (const spec of declarations) {
    const selected = (plugin.senseSources ?? []).filter((other) => other.senseId === spec.senseId);
    if (selected.length !== 1 || hash(selected[0]) !== hash(spec)) continue;
    const operations = [spec.argsTemplate, spec.detailArgsTemplate, spec.metadataArgsTemplate].filter(
      (args): args is string[] => !!args?.length
    );
    if (
      probe?.profileListArgs?.length &&
      (!supports(probe.statusArgs, "profile") || operations.some((args) => !supports(args, "profile")))
    )
      continue;
    if (spec.detailArgsTemplate?.length && !supports(spec.detailArgsTemplate, "itemId")) continue;
    if (spec.numberedPageArg && !/^--[a-z0-9-]+$/i.test(spec.numberedPageArg)) continue;

    const required = [...(spec.requiredSettings ?? []), ...operations.flatMap(settingNames)];
    const multiEntriesAll =
      spec.multiSettingKey && spec.multiTargetSettingKey
        ? parseMultiSelectSetting(settings[spec.multiSettingKey], {
            maxItems: 100,
          })
        : [];
    // Enforce per-account cap while keeping entries for every configured account isolated
    const multiEntriesByAccount = new Map<string, typeof multiEntriesAll>();
    for (const entry of multiEntriesAll) {
      const bucket = entry.account?.trim() || "";
      const list = multiEntriesByAccount.get(bucket) ?? [];
      if (list.length < MAX_CONNECTOR_GROUPS_PER_ACCOUNT) {
        list.push(entry);
        multiEntriesByAccount.set(bucket, list);
      }
    }
    const multiEntries = Array.from(multiEntriesByAccount.values()).flat();
    if (multiEntries.length > 0 && spec.multiTargetSettingKey) {
      const targetKey = spec.multiTargetSettingKey;
      const otherRequired = required.filter((k) => k !== targetKey);
      if (otherRequired.every((k) => safeArg(settings[k]))) {
        for (const key of otherRequired) keys.add(key);
        const coveredDefaultIds = new Set<string>();
        for (const entry of multiEntries) {
          if (!safeArg(entry.id)) continue;
          const entryAccount = entry.account?.trim() || undefined;
          if (!entryAccount || (activeProfile && entryAccount === activeProfile)) {
            coveredDefaultIds.add(entry.id);
          }
          const expandedSenseId = formatMultiGroupSenseId(spec.senseId, entry.id);
          const labelParts = [entry.label || entry.id, entry.org].filter(Boolean);
          const expandedSpec: ReadSpec = {
            ...spec,
            senseId: expandedSenseId,
            label: `${spec.label} · ${labelParts.join(" / ")}`,
            settingsOverride: { [targetKey]: entry.id },
            targetGroupId: entry.id,
            targetAccount: entryAccount,
            targetIdentityKind: entry.identityKind,
            targetGroupLabel: entry.label || entry.id,
          };
          inputs.set(entryAccount ? `${expandedSenseId}@${entryAccount}` : expandedSenseId, {
            ...selectedSettings(otherRequired),
            [targetKey]: entry.id,
          });
          specs.push(expandedSpec);
        }
        // Preserve legacy single-group defaultGroupId/defaultChatId if not yet duplicated in selectedGroups
        const legacyVal = settings[targetKey]?.trim();
        if (legacyVal && safeArg(legacyVal) && !coveredDefaultIds.has(legacyVal)) {
          keys.add(targetKey);
          inputs.set(spec.senseId, selectedSettings(required));
          specs.push({ ...spec, targetAccount: activeProfile });
        }
      }
      continue;
    }

    if (!required.every((key) => safeArg(settings[key]))) continue;
    for (const key of required) keys.add(key);
    inputs.set(spec.senseId, selectedSettings(required));
    specs.push(spec);
  }
  ensure(specs.length > 0, "没有范围完整且与内置声明一致的只读来源，请核对插件设置");
  const dirs = connectorSearchDirs(host, trusted.id);
  const effectiveCmd = await resolveTrustedCliCommandOverride(
    settings.cliCommand,
    plugin.cli.command,
    host.dataDir,
    dirs
  );
  const customEnv = safeConnectorCustomEnv(
    host.cachedPreferences?.runtimeEnv?.customVars,
    effectiveCmd,
    trusted.cli.allowedEnvPrefixes
  );
  const proc = await program(effectiveCmd, [], customEnv, dirs, {
    keychainFallbackEnv: trusted.cli.keychainFallbackEnv,
  });
  const dispatchSpecs: PluginDispatchActionSpec[] = trusted.dispatchActions ?? [];
  const chatAction = dispatchSpecs.find((d) => {
    const names = d.params.map((p) => p.name);
    const reqs = d.params.filter((p) => p.required).map((p) => p.name);
    const draftField = d.draftParam || (names.includes("text") ? "text" : "");
    return (
      names.includes("chatId") && Boolean(draftField) && reqs.every((r) => r === "chatId" || r === draftField)
    );
  });
  const chatIdParam = chatAction?.params.find((p) => p.name === "chatId");
  const taskAction = dispatchSpecs.find(
    (d) => d.actionName === "create_task" || d.actionName === "create_todo"
  );
  // Credentials and executable are shared. A parameter for a group is not part
  // of an unrelated task grant, even when both use the same installed CLI.
  const shared = hash(
    "cli",
    plugin.id,
    plugin.version,
    plugin.path,
    proc.stamp,
    probe ?? null,
    versionArgs,
    auth
  );
  const specScopeKey = (spec: ReadSpec) =>
    spec.targetAccount ? `${spec.senseId}@${spec.targetAccount}` : spec.senseId;
  const scopes = new Map(
    specs.map((spec) => [specScopeKey(spec), hash(shared, spec, inputs.get(specScopeKey(spec)))])
  );
  // Bind the independent skill grant to verified local declarations, not just an untrusted guide.
  // A configured group belongs to its own scoped grant and cannot become an autonomous target.
  const skillSpecs = specs.filter(
    (spec) => !settingNames(spec.argsTemplate).length && !spec.requiredSettings?.length && !spec.targetGroupId
  );
  if (skillGuides.length > 0 && skillSpecs.length) {
    scopes.set(
      AUTONOMOUS_SKILLS_TOOL,
      hash(shared, AUTONOMOUS_SKILLS_TOOL, skillGuidesFingerprint(skillGuides), skillSpecs)
    );
  }
  return {
    ...source,
    kind: "cli",
    pluginId: plugin.id,
    process: proc,
    commandBase: basename(plugin.cli.command),
    ...(activeProfile ? { activeProfile } : {}),
    ...(chatAction
      ? { chatDispatchAction: { actionName: chatAction.actionName, chatIdPattern: chatIdParam?.pattern } }
      : {}),
    ...(taskAction ? { taskDispatchAction: { actionName: taskAction.actionName } } : {}),
    settings: selectedSettings(keys),
    probe,
    specs,
    skillGuides,
    skillSpecs,
    versionArgs,
    local: hash([...scopes]),
    scopes,
  };
}

function argv(
  source: CliTarget,
  args: string[],
  profile?: string,
  input?: Query,
  itemId?: string,
  settingsOverride?: Record<string, string>
) {
  const effectiveSettings = settingsOverride ? { ...source.settings, ...settingsOverride } : source.settings;
  for (const key of settingNames(args)) ensure(safeArg(effectiveSettings[key]), "插件读取参数尚未配置");
  if (itemId !== undefined) ensure(safeArg(itemId), "详情编号不能作为只读参数");
  if (input?.cursor) ensure(safeArg(input.cursor), "分页游标不能作为只读参数");
  if (supports(args, "profile")) ensure(safeArg(profile), "请明确选择授权账号");
  ensure(
    args.every(
      (arg) =>
        !arg
          .replace(/\{\{(?:profile|fromIso|untilIso|itemId|cursor|page|setting\.[a-zA-Z0-9_]+)\}\}/g, "")
          .includes("{{")
    ),
    "插件读取参数未识别"
  );
  return buildDeclarativeSenseArgv(args, {
    fromIso: input?.from,
    untilIso: input?.until,
    page: input?.page,
    cursor: input?.cursor,
    profile,
    itemId,
    settings: effectiveSettings,
  });
}
async function profiles(source: CliTarget, session: Session, selected?: string) {
  const { probe } = source;
  if (!probe?.profileListArgs?.length) return [""];
  const response = json(await cliOutput(session, source.process, argv(source, probe.profileListArgs)));
  const data = payload(response);
  const path = probe.profileItemsPath || "profiles";
  const rows = Array.isArray(data) ? data : (pathValue(data, path) ?? pathValue(response, path));
  ensure(Array.isArray(rows) && rows.length > 0, "没有可核实的已登录账号，请先在前台登录");
  const ids = rows.map((row) => field(row, probe.profileIdPath || "profile"));
  ensure(ids.every(safeArg) && new Set(ids).size === ids.length, "插件返回了空账号或重名账号");
  const defaultProfile = probe.profileSettingKey
    ? source.settings[probe.profileSettingKey]?.trim()
    : source.settings.defaultProfile?.trim();
  const effectiveSelected = selected || defaultProfile || undefined;
  if (effectiveSelected) {
    ensure(ids.includes(effectiveSelected), "选定的插件账号不可用");
    return [effectiveSelected];
  }
  ensure(ids.length <= 16, "插件账号过多，请先限定授权范围");
  return ids;
}
async function status(source: CliTarget, session: Session, profile: string) {
  const { probe } = source;
  if (!probe?.authenticatedPath || !probe.statusArgs?.length) {
    const account = profile || "default";
    return { account, fingerprint: hash(account, source.commandBase) };
  }
  const raw = json(await cliOutput(session, source.process, argv(source, probe.statusArgs, profile)));
  const data = payload(raw);
  const ok = pathValue(data, probe.authenticatedPath) ?? pathValue(raw, probe.authenticatedPath);
  const canAutoRefresh = record(data) && data.refresh_token_valid === true;
  ensure(
    record(data) && ok === true && ((data.token_valid !== false && data.expired !== true) || canAutoRefresh),
    "账号未授权或授权过期，请先在前台登录"
  );
  const profileId = field(data, "profile|profileId|profile_id");
  const user = field(data, "accountId|account_id|userId|user_id|openId|open_id|user.id|account");
  const tenant = field(data, "tenantId|tenant_id|tenant_key|corpId|corp_id");
  const account = profile || profileId || user;
  ensure(safeArg(account) && (!profile || !profileId || profile === profileId), "无法核实插件当前账号");
  return { account, fingerprint: hash(account, user, tenant) };
}
export async function verifyCliDispatchIdentity(params: {
  commandBase: string;
  proc: Program;
  probe?: PluginCliAuthProbeSpec;
  settings: Record<string, string>;
  profile?: string;
  session: Session;
}): Promise<{ account: string; fingerprint: string }> {
  const { probe, settings, proc, session, commandBase } = params;
  const profile = params.profile?.trim() || settings.defaultProfile?.trim() || "";
  if (!probe?.authenticatedPath || !probe.statusArgs?.length) {
    const account = profile || "default";
    return { account, fingerprint: hash(account, commandBase) };
  }
  const statusArgv = buildDeclarativeSenseArgv(probe.statusArgs, {
    profile,
    settings,
  });
  const raw = json(await cliOutput(session, proc, statusArgv));
  const data = payload(raw);
  const ok = pathValue(data, probe.authenticatedPath) ?? pathValue(raw, probe.authenticatedPath);
  const canAutoRefresh = record(data) && data.refresh_token_valid === true;
  ensure(
    record(data) && ok === true && ((data.token_valid !== false && data.expired !== true) || canAutoRefresh),
    "账号未授权或授权过期，请先在前台登录"
  );
  const profileId = field(data, "profile|profileId|profile_id");
  const user = field(data, "accountId|account_id|userId|user_id|openId|open_id|user.id|account");
  const tenant = field(data, "tenantId|tenant_id|tenant_key|corpId|corp_id");
  const account = profile || profileId || user;
  ensure(safeArg(account) && (!profile || !profileId || profile === profileId), "无法核实插件当前账号");
  return { account, fingerprint: hash(account, user, tenant) };
}

function inferProfileFlag(probe?: PluginCliAuthProbeSpec): string | undefined {
  const args = probe?.statusArgs ?? [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].includes("{{profile}}") && i > 0 && args[i - 1].startsWith("-")) {
      return args[i - 1];
    }
  }
  return undefined;
}
export async function openCli(source: CliTarget, session: Session, selected?: string) {
  const version = (await cliOutput(session, source.process, source.versionArgs)).trim();
  ensure(!!version && version.length <= 512, "无法核实插件程序版本");
  const capabilities: Capability[] = [];
  const profileFlag = inferProfileFlag(source.probe);
  for (const profile of await profiles(source, session, selected)) {
    let actor: Awaited<ReturnType<typeof status>>;
    try {
      actor = await status(source, session, profile);
    } catch (error) {
      session.check();
      if (selected) throw error;
      continue;
    }
    if (selected) ensure(actor.account === selected, "选定账号与当前插件身份不符");
    const verifyActor = async () => {
      try {
        const current = await status(source, session, profile);
        ensure(current.fingerprint === actor.fingerprint, "插件账号已改变，未接受返回结果");
      } catch (error) {
        session.check();
        const reason = error instanceof ConnectorIssue ? error : new ConnectorIssue("无法核验插件账号授权");
        session.close(reason);
        throw reason;
      }
    };
    const command = async (args: string[]) => {
      // Verify identity immediately before and after each deterministic read to prevent
      // mid-session profile reassignment (TOCTOU) from mixing another account's rows.
      await verifyActor();
      const raw = await cliOutput(session, source.process, args);
      await verifyActor();
      return json(raw);
    };
    for (const spec of source.specs) {
      const currentActorAccount = profile || actor.account;
      if (spec.targetAccount && spec.targetAccount !== currentActorAccount) {
        continue;
      }
      if (
        !spec.targetAccount &&
        spec.targetGroupId &&
        source.activeProfile &&
        currentActorAccount !== source.activeProfile
      ) {
        continue;
      }
      const settings = settingNames(spec.argsTemplate);
      const metadata = spec.metadataArgsTemplate ?? [];
      const events =
        supports(metadata, "fromIso") &&
        supports(metadata, "untilIso") &&
        settings.every((key) => settingNames(metadata).includes(key));
      const scopeLookupKey = spec.targetAccount ? `${spec.senseId}@${spec.targetAccount}` : spec.senseId;
      const seen = option(
        { ...source, local: source.scopes.get(scopeLookupKey)! },
        spec.senseId,
        actor.account,
        [version, actor.fingerprint, spec],
        events,
        spec.label
      );
      seen.effects = spec.readEffects;
      const scope =
        spec.targetGroupId ??
        (spec.threadPath && settings.length === 1 ? source.settings[settings[0]] : undefined);
      const chatDispatch: ChatDispatchBindingSpec | undefined =
        source.chatDispatchAction && spec.threadPath
          ? {
              pluginId: source.pluginId,
              actionName: source.chatDispatchAction.actionName,
              ...(profile ? { profile } : {}),
              ...(source.chatDispatchAction.chatIdPattern
                ? { chatIdPattern: source.chatDispatchAction.chatIdPattern }
                : {}),
              ...(spec.targetGroupLabel ? { groupName: spec.targetGroupLabel } : {}),
              ...(spec.targetIdentityKind ? { identityKind: spec.targetIdentityKind } : {}),
            }
          : undefined;
      const taskDispatch: TaskDispatchBindingSpec | undefined = source.taskDispatchAction
        ? {
            pluginId: source.pluginId,
            actionName: source.taskDispatchAction.actionName,
            ...(profile ? { profile } : {}),
          }
        : undefined;
      capabilities.push({
        option: seen,
        paths: spec,
        description: spec.description,
        scope,
        ...(chatDispatch ? { chatDispatch } : {}),
        ...(taskDispatch ? { taskDispatch } : {}),
        cost: 3,
        maxPages: Math.min(10, Math.max(1, spec.maxPages ?? 5)),
        cursor: supports(spec.argsTemplate, "cursor"),
        numbered: !!spec.numberedPageArg,
        async list(input) {
          const template = input.metadataOnly ? spec.metadataArgsTemplate : spec.argsTemplate;
          ensure(template?.length, "该插件未声明只读变化元数据");
          const args = argv(source, template, profile, input, undefined, spec.settingsOverride);
          if (spec.numberedPageArg) args.push(spec.numberedPageArg, String(input.page));
          return command(args);
        },
        detail: spec.detailArgsTemplate?.length
          ? (id, input) =>
              command(argv(source, spec.detailArgsTemplate!, profile, input, id, spec.settingsOverride))
          : undefined,
      });
    }
    if (source.skillGuides.length > 0 && source.scopes.has(AUTONOMOUS_SKILLS_TOOL)) {
      const skillScope = source.scopes.get(AUTONOMOUS_SKILLS_TOOL)!;
      const seen = option(
        { ...source, local: skillScope },
        AUTONOMOUS_SKILLS_TOOL,
        actor.account,
        [version, actor.fingerprint, skillGuidesFingerprint(source.skillGuides)],
        false,
        `技能自主只读采集（${source.skillGuides.length} 项技能）`
      );
      const autoChatDispatch: ChatDispatchBindingSpec | undefined = source.chatDispatchAction
        ? {
            pluginId: source.pluginId,
            actionName: source.chatDispatchAction.actionName,
            ...(profile ? { profile } : {}),
            ...(source.chatDispatchAction.chatIdPattern
              ? { chatIdPattern: source.chatDispatchAction.chatIdPattern }
              : {}),
          }
        : undefined;
      capabilities.push({
        option: seen,
        paths: {},
        cost: 2,
        maxPages: 1,
        cursor: false,
        numbered: false,
        autonomous: {
          commandBase: source.commandBase,
          program: source.process,
          profile: profile || undefined,
          profileFlag,
          guides: source.skillGuides,
          reads: source.skillSpecs.map((spec) => ({
            label: spec.label,
            effects: spec.readEffects,
            argvTemplate: argv(source, spec.argsTemplate, profile, {
              from: "{{fromIso}}",
              until: "{{untilIso}}",
              metadataOnly: false,
              page: 1,
              cursor: "",
            }),
          })),
          ...(autoChatDispatch ? { chatDispatch: autoChatDispatch } : {}),
          verifyActor,
        },
        async list() {
          return { items: [] };
        },
      });
    }
  }
  if (!capabilities.length) throw new ConnectorIssue("未找到可核实且已授权的账户，请在插件设置中核对登录");
  return capabilities;
}
