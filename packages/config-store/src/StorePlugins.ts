import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  assertAllowedCliProvider,
  getBlockedClaudePolicyReason,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedMcpServer,
} from "@veloom/shared/BlockedProviders.js";
import { isPluginCompatibleWithEngine, isPluginEngineScope } from "@veloom/shared/PluginMarketplaceTypes.js";
import {
  isExistingFile,
  moveProjectEntryExclusive,
  resolveProjectPath,
} from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import { sharedLogger } from "@veloom/shared/StructuredLogger.js";
import type {
  CliPluginCreateInput,
  PluginCapability,
  PluginCliConfig,
  PluginDispatchActionSpec,
  PluginManifest,
  PluginSenseSourceSpec,
  PluginSettingFieldSpec,
  SkillInfo,
} from "@veloom/shared/Types.js";
import {
  dirExists,
  isLocalCliManifest,
  maskRecord,
  type PersistedPluginState,
  type RawPluginJson,
  readJson,
} from "./StoreHelpers.js";
import { invalidateMcpGrants, readMcpFile } from "./StoreMcp.js";
import { listManagedPersonalSkillsOp, readPersonalSkillsRegistry } from "./StorePersonalSkills.js";
import {
  assertNoSymlinksUnder,
  findPluginJsonFiles,
  parsePluginMcpServers,
  parseSkillFrontmatter,
  scanSkillsDir,
} from "./StorePluginFs.js";

export interface StorePluginContext {
  configDir: string;
  bundledPluginsDir: string;
  pluginStatePath: string;
  mcpFilePath: string;
  mcpTokensPath: string;
  serialize: <T>(operation: () => Promise<T>) => Promise<T>;
  listPlugins: (includeMcpSecrets?: boolean) => Promise<PluginManifest[]>;
}

export async function readPluginState(pluginStatePath: string): Promise<PersistedPluginState> {
  const parsed = await readJson<PersistedPluginState>(pluginStatePath);
  return {
    enabled: Object.assign(Object.create(null), parsed?.enabled ?? {}),
    settings: Object.assign(Object.create(null), parsed?.settings ?? {}),
  };
}

export async function writePluginState(pluginStatePath: string, state: PersistedPluginState): Promise<void> {
  await writeStateJson(pluginStatePath, state);
}

export async function writePluginSettingOp(
  pluginStatePath: string,
  id: string,
  key: string,
  value: string
): Promise<void> {
  if (key === "cliCommand" && value.trim()) {
    const cleanCmd = value.trim();
    const resolvedCmd = await realpath(cleanCmd).catch(() => cleanCmd);
    assertAllowedCliProvider({ command: cleanCmd, resolvedPath: resolvedCmd });
  }
  const state = await readPluginState(pluginStatePath);
  state.settings[id] = { ...(state.settings[id] ?? {}), [key]: value };
  await writePluginState(pluginStatePath, state);
}

async function pluginMcpIds(ctx: StorePluginContext, plugin: PluginManifest): Promise<string[]> {
  const { mcpServers } = await readMcpFile(ctx.mcpFilePath);
  return (plugin.mcpServers ?? []).map((server) => server.id).filter((id) => !Object.hasOwn(mcpServers, id));
}

const BUNDLED_SKIP_DIRS = new Set(["templates"]);
const LEGACY_DINGTALK_PLUGIN_ID = "veloom.connector.dingtalk";

function collectStringArgs(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out = input
    .filter((a): a is string => typeof a === "string")
    .map((a) => a.trim())
    .filter(Boolean);
  return out.length > 0 ? out : undefined;
}

function collectPluginCliArgGroups(params: {
  versionArgs?: unknown;
  loginArgs?: unknown;
  authStatusArgs?: unknown;
  identityArgs?: unknown;
  dispatchActions?: unknown;
  senseSources?: unknown;
}): string[][] {
  const groups: string[][] = [];
  for (const candidate of [
    params.versionArgs,
    params.loginArgs,
    params.authStatusArgs,
    params.identityArgs,
  ]) {
    const cleaned = collectStringArgs(candidate);
    if (cleaned) groups.push(cleaned);
  }
  if (Array.isArray(params.dispatchActions)) {
    for (const action of params.dispatchActions) {
      if (action && typeof action === "object") {
        const cleaned = collectStringArgs((action as { argsTemplate?: unknown }).argsTemplate);
        if (cleaned) groups.push(cleaned);
      }
    }
  }
  if (Array.isArray(params.senseSources)) {
    for (const source of params.senseSources) {
      if (source && typeof source === "object") {
        const cleaned = collectStringArgs((source as { argsTemplate?: unknown }).argsTemplate);
        if (cleaned) groups.push(cleaned);
      }
    }
  }
  return groups;
}

async function isBlockedPluginCliTarget(
  command: string | null | undefined,
  argGroups: ReadonlyArray<ReadonlyArray<string>>
): Promise<boolean> {
  const cmd = command?.trim() || "";
  const resolvedPath = cmd && isAbsolute(cmd) ? await realpath(cmd).catch(() => cmd) : undefined;
  if (cmd && isBlockedCliCommand(cmd, undefined, resolvedPath)) return true;
  for (const group of argGroups) {
    if (group.length > 0 && isBlockedCliCommand(cmd || undefined, group, resolvedPath)) {
      return true;
    }
  }
  return false;
}

async function migrateLegacyEnabledDingtalkIfNeeded(
  ctx: StorePluginContext,
  state: PersistedPluginState,
  userPluginsDir: string
): Promise<void> {
  if (state.enabled[LEGACY_DINGTALK_PLUGIN_ID] !== true) return;
  const targetDir = join(userPluginsDir, LEGACY_DINGTALK_PLUGIN_ID);
  if (await dirExists(targetDir)) return;
  const templateDir = join(ctx.bundledPluginsDir, "templates", "dingtalk");
  const templateManifest = join(templateDir, "plugin.json");
  const hasTemplate = await stat(templateManifest)
    .then((s) => s.isFile())
    .catch(() => false);
  if (!hasTemplate) return;
  try {
    await mkdir(userPluginsDir, { recursive: true });
    await cp(templateDir, targetDir, { recursive: true, force: false, errorOnExist: true });
  } catch (error) {
    if (!isExistingFile(error)) {
      sharedLogger.warn("config-store", "旧版钉钉连接器自动迁移到用户插件目录失败", { error });
    }
  }
}

export async function listPluginsOp(
  ctx: StorePluginContext,
  includeMcpSecrets = false
): Promise<PluginManifest[]> {
  const state = await readPluginState(ctx.pluginStatePath);
  const userPluginsDir = join(ctx.configDir, "plugins");
  await migrateLegacyEnabledDingtalkIfNeeded(ctx, state, userPluginsDir);
  const bundledFiles = await findPluginJsonFiles(ctx.bundledPluginsDir, 3, BUNDLED_SKIP_DIRS);
  const userFiles = await findPluginJsonFiles(userPluginsDir);
  const templateFiles = await findPluginJsonFiles(join(ctx.bundledPluginsDir, "templates"), 2);
  const templateById = new Map<string, RawPluginJson>();
  await Promise.all(
    templateFiles.map(async (tplPath) => {
      try {
        const parsed = JSON.parse(await readFile(tplPath, "utf8")) as RawPluginJson;
        if (parsed?.id) templateById.set(parsed.id, parsed);
      } catch {
        // ignore invalid template manifest
      }
    })
  );

  const loadOne = async (filePath: string, bundled: boolean): Promise<PluginManifest | null> => {
    try {
      const raw = JSON.parse(await readFile(filePath, "utf8")) as RawPluginJson;
      if (!raw.id || !raw.name || (raw.engineScope !== undefined && !isPluginEngineScope(raw.engineScope)))
        return null;
      if (isBlockedCliProviderId(raw.id)) return null;
      // Context Loom has been promoted to a first-class core framework capability and is never listed as a plugin.
      if (raw.id === "veloom.context-loom") return null;
      const tpl = !bundled ? templateById.get(raw.id) : undefined;
      const enabled = state.enabled[raw.id] ?? Boolean(raw.defaultEnabled);
      const mergedSettings = { ...(raw.settings ?? {}), ...(state.settings[raw.id] ?? {}) };
      if (!Object.hasOwn(state.settings[raw.id] ?? {}, "marketplaceDirectory"))
        delete mergedSettings.marketplaceDirectory;
      const pluginDir = dirname(filePath);
      const discovered = await scanSkillsDir(join(pluginDir, "skills"), "plugin");
      const scannedSkills = !isLocalCliManifest(raw)
        ? discovered
        : discovered.filter((skill) =>
            raw.skills?.includes(relative(pluginDir, dirname(skill.path)).split(sep).join("/"))
          );
      const effectiveAuthProbe = raw.cli?.authProbe ?? tpl?.cli?.authProbe;
      const validAuthProbe =
        effectiveAuthProbe &&
        Array.isArray(effectiveAuthProbe.statusArgs) &&
        effectiveAuthProbe.statusArgs.length > 0
          ? effectiveAuthProbe
          : undefined;
      const sanitizeCliArgs = (input: unknown): string[] | undefined => {
        if (!Array.isArray(input)) return undefined;
        const cleaned = input
          .filter((a): a is string => typeof a === "string")
          .map((a) => a.trim())
          .filter(
            (a) =>
              a.length > 0 &&
              a.length <= 120 &&
              Array.from(a).every((ch) => {
                const code = ch.charCodeAt(0);
                return code >= 0x20 && code !== 0x7f;
              })
          )
          .slice(0, 16);
        return cleaned.length > 0 ? cleaned : undefined;
      };
      const sanitizeCliEnvMap = (input: unknown): Record<string, string> | undefined => {
        if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
          if (
            /^[A-Z][A-Z0-9_]{1,63}$/.test(k) &&
            typeof v === "string" &&
            v.trim().length > 0 &&
            v.trim().length <= 120 &&
            !/[\0\r\n]|\$\{|\{\{/.test(v)
          ) {
            out[k] = v.trim();
          }
        }
        return Object.keys(out).length > 0 ? out : undefined;
      };
      const sanitizePrefixList = (input: unknown, upper: boolean): string[] | undefined => {
        if (!Array.isArray(input)) return undefined;
        const cleaned = input
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) =>
            upper ? /^[A-Z][A-Z0-9_]{0,31}_?$/.test(item) : /^[a-z0-9][a-z0-9_-]{0,48}$/i.test(item)
          )
          .slice(0, 12);
        return cleaned.length > 0 ? cleaned : undefined;
      };
      const validLoginArgs = sanitizeCliArgs(raw.cli?.loginArgs ?? tpl?.cli?.loginArgs);
      const validIdentityArgs = sanitizeCliArgs(raw.cli?.identityArgs ?? tpl?.cli?.identityArgs);
      const validKeychainFallbackEnv = sanitizeCliEnvMap(
        raw.cli?.keychainFallbackEnv ?? tpl?.cli?.keychainFallbackEnv
      );
      const validAllowedEnvPrefixes = sanitizePrefixList(
        raw.cli?.allowedEnvPrefixes ?? tpl?.cli?.allowedEnvPrefixes,
        true
      );
      const validSkillPrefixes = sanitizePrefixList(raw.cli?.skillPrefixes ?? tpl?.cli?.skillPrefixes, false);
      const effectiveVersionArgs = Array.isArray(raw.cli?.versionArgs)
        ? raw.cli.versionArgs.filter((a): a is string => typeof a === "string")
        : Array.isArray(tpl?.cli?.versionArgs)
          ? tpl.cli.versionArgs.filter((a): a is string => typeof a === "string")
          : undefined;
      const matchesTemplateCli = Boolean(
        tpl && raw.cli?.command?.trim() && raw.cli.command.trim() === tpl.cli?.command?.trim()
      );
      const rawDispatchForCheck =
        matchesTemplateCli && tpl?.dispatchActions?.length
          ? tpl.dispatchActions
          : (raw.dispatchActions ?? tpl?.dispatchActions);
      const rawSenseForCheck =
        matchesTemplateCli && tpl?.senseSources?.length
          ? tpl.senseSources
          : (raw.senseSources ?? tpl?.senseSources);
      const allCliArgGroups = collectPluginCliArgGroups({
        versionArgs: effectiveVersionArgs,
        loginArgs: validLoginArgs ?? raw.cli?.loginArgs,
        authStatusArgs: validAuthProbe?.statusArgs ?? raw.cli?.authProbe?.statusArgs,
        identityArgs: validIdentityArgs ?? raw.cli?.identityArgs,
        dispatchActions: rawDispatchForCheck,
        senseSources: rawSenseForCheck,
      });
      const rawSettingCliCmd = mergedSettings.cliCommand?.trim() || "";
      const safeSettingCliCmd =
        rawSettingCliCmd && !(await isBlockedPluginCliTarget(rawSettingCliCmd, allCliArgGroups))
          ? rawSettingCliCmd
          : "";
      if (rawSettingCliCmd && !safeSettingCliCmd) {
        delete mergedSettings.cliCommand;
      }
      if (await isBlockedPluginCliTarget(raw.cli?.command, allCliArgGroups)) {
        return null;
      }
      const cliConfig: PluginCliConfig | undefined = raw.cli?.command
        ? {
            command: safeSettingCliCmd || raw.cli.command.trim(),
            versionArgs: effectiveVersionArgs,
            hint: typeof raw.cli.hint === "string" ? raw.cli.hint : undefined,
            installCommand: typeof raw.cli.installCommand === "string" ? raw.cli.installCommand : undefined,
            loginCommand: typeof raw.cli.loginCommand === "string" ? raw.cli.loginCommand : undefined,
            loginArgs: validLoginArgs,
            ...(validIdentityArgs ? { identityArgs: validIdentityArgs } : {}),
            ...(validKeychainFallbackEnv ? { keychainFallbackEnv: validKeychainFallbackEnv } : {}),
            ...(validAllowedEnvPrefixes ? { allowedEnvPrefixes: validAllowedEnvPrefixes } : {}),
            ...(validSkillPrefixes ? { skillPrefixes: validSkillPrefixes } : {}),
            authProbe: validAuthProbe,
          }
        : safeSettingCliCmd
          ? {
              command: safeSettingCliCmd,
              loginArgs: validLoginArgs,
              ...(validIdentityArgs ? { identityArgs: validIdentityArgs } : {}),
              ...(validKeychainFallbackEnv ? { keychainFallbackEnv: validKeychainFallbackEnv } : {}),
              ...(validAllowedEnvPrefixes ? { allowedEnvPrefixes: validAllowedEnvPrefixes } : {}),
              ...(validSkillPrefixes ? { skillPrefixes: validSkillPrefixes } : {}),
              authProbe: validAuthProbe,
            }
          : undefined;
      const templateVersionSync = Boolean(matchesTemplateCli && tpl?.version);
      const baseManifest: PluginManifest = {
        engineScope: raw.engineScope ?? tpl?.engineScope,
        id: raw.id,
        name: raw.name,
        version: templateVersionSync ? tpl!.version! : (raw.version ?? "0.1.0"),
        description: raw.description ?? "",
        bundled,
        enabled,
        category: raw.category ?? (bundled ? "workspace" : "external"),
        path: filePath,
        settings: mergedSettings,
        skillsCount: Math.max(scannedSkills.length, raw.skills?.length ?? 0),
        mcpServersCount: raw.mcpServers?.length ?? 0,
      };
      const parsedMcp = parsePluginMcpServers(baseManifest, raw);
      const capabilities: PluginCapability[] = [];
      if (baseManifest.skillsCount > 0 || scannedSkills.length > 0) capabilities.push("skill");
      if (parsedMcp.length > 0) capabilities.push("mcp");
      if (cliConfig) capabilities.push("cli");
      const rawDispatch =
        matchesTemplateCli && tpl?.dispatchActions?.length
          ? tpl.dispatchActions
          : (raw.dispatchActions ?? tpl?.dispatchActions);
      const parsedDispatch: PluginDispatchActionSpec[] | undefined = Array.isArray(rawDispatch)
        ? rawDispatch.filter((a): a is PluginDispatchActionSpec =>
            Boolean(
              a &&
                typeof a.actionName === "string" &&
                Array.isArray(a.argsTemplate) &&
                typeof a.receiptPath === "string"
            )
          )
        : undefined;
      const dispatchActions = parsedDispatch;
      const rawSense =
        matchesTemplateCli && tpl?.senseSources?.length
          ? tpl.senseSources
          : (raw.senseSources ?? tpl?.senseSources);
      const senseSources: PluginSenseSourceSpec[] | undefined = Array.isArray(rawSense)
        ? rawSense.filter((s): s is PluginSenseSourceSpec =>
            Boolean(
              s &&
                typeof s.senseId === "string" &&
                typeof s.label === "string" &&
                Array.isArray(s.argsTemplate) &&
                s.argsTemplate.length > 0
            )
          )
        : undefined;
      const rawSchema =
        matchesTemplateCli && tpl?.settingsSchema?.length
          ? tpl.settingsSchema
          : (raw.settingsSchema ?? tpl?.settingsSchema);
      const settingsSchema: PluginSettingFieldSpec[] | undefined = Array.isArray(rawSchema)
        ? rawSchema.filter((f): f is PluginSettingFieldSpec =>
            Boolean(f && typeof f.key === "string" && typeof f.label === "string")
          )
        : undefined;
      return {
        ...baseManifest,
        settingsSchema,
        mcpServersCount: parsedMcp.length,
        capabilities,
        cli: cliConfig,
        dispatchActions,
        senseSources,
        skills: scannedSkills.map((skill) =>
          baseManifest.engineScope ? { ...skill, engineScope: baseManifest.engineScope } : skill
        ),
        mcpServers: includeMcpSecrets
          ? parsedMcp
          : parsedMcp.map((server) => ({
              ...server,
              env: maskRecord(server.env),
              headers: maskRecord(server.headers),
            })),
        removable: !bundled,
      };
    } catch {
      return null;
    }
  };

  const all = await Promise.all([
    ...bundledFiles.map((f) => loadOne(f, true)),
    ...userFiles.map((f) => loadOne(f, false)),
  ]);
  const unique = new Map<string, PluginManifest>();
  for (const plugin of all) {
    if (plugin && !unique.has(plugin.id)) unique.set(plugin.id, plugin);
  }
  return [...unique.values()];
}

export async function togglePluginUnlocked(
  ctx: StorePluginContext,
  id: string,
  enabled: boolean
): Promise<PluginManifest[]> {
  const state = await readPluginState(ctx.pluginStatePath);
  if (!enabled) {
    const plugin = (await ctx.listPlugins()).find((item) => item.id === id && item.enabled);
    if (plugin) await invalidateMcpGrants(ctx.mcpTokensPath, await pluginMcpIds(ctx, plugin), true);
  }
  state.enabled[id] = enabled;
  await writePluginState(ctx.pluginStatePath, state);
  return ctx.listPlugins();
}

export function togglePluginOp(
  ctx: StorePluginContext,
  id: string,
  enabled: boolean
): Promise<PluginManifest[]> {
  return ctx.serialize(() => togglePluginUnlocked(ctx, id, enabled));
}

export async function listSkillsOp(
  ctx: StorePluginContext,
  projectPath?: string,
  providerId?: string
): Promise<SkillInfo[]> {
  const home = homedir();
  const dirs: Array<{ dir: string; scope: SkillInfo["scope"] }> = [];
  if (projectPath) {
    dirs.push(
      { dir: join(projectPath, ".agents", "skills"), scope: "project" },
      { dir: join(projectPath, ".codex", "skills"), scope: "project" }
    );
  }
  dirs.push(
    { dir: join(ctx.configDir, "skills"), scope: "global" },
    { dir: join(home, ".agents", "skills"), scope: "global" },
    { dir: join(home, ".codex", "skills"), scope: "global" },
    { dir: join(home, ".gemini", "skills"), scope: "global" }
  );
  const plugins = await ctx.listPlugins();
  const registry = await readPersonalSkillsRegistry(ctx.configDir);
  const managedPersonal = await listManagedPersonalSkillsOp(ctx.configDir, registry.skills);
  // Match the original directory as scanned even if the profile path has a realpath alias.
  const managedByPath = new Map(
    registry.skills.map((item) => [join(ctx.configDir, "skills", item.slug, "SKILL.md"), item.id])
  );
  const managedById = new Map(
    managedPersonal
      .filter((item) => item.enabled && !item.pendingRestoreApproval && !item.externallyModified)
      .map((item) => [item.id, item])
  );
  const lists = await Promise.all(dirs.map(({ dir, scope }) => scanSkillsDir(dir, scope)));
  lists.push(
    ...plugins
      .filter((plugin) => plugin.enabled && isPluginCompatibleWithEngine(plugin.engineScope, providerId))
      .map((plugin) => plugin.skills ?? [])
  );
  const seen = new Set<string>();
  const merged: SkillInfo[] = [];
  for (const list of lists) {
    for (const skill of list) {
      const managedId = managedByPath.get(skill.path);
      if (managedId) {
        const managed = managedById.get(managedId);
        // A legacy reference still has SKILL.md. Only list it via its managed record below.
        if (!managed || managed.kind === "replication") continue;
        skill.managedPersonalId = managed.id;
        if (managed.kind) skill.kind = managed.kind;
        if (managed.shards) skill.shards = managed.shards;
        if (managed.targetFormat) skill.targetFormat = managed.targetFormat;
        skill.enabled = managed.enabled;
        skill.externallyModified = managed.externallyModified;
        skill.pendingRestoreApproval = managed.pendingRestoreApproval;
      }
      const key = [skill.scope, skill.name, skill.engineScope ?? "all"].join(":");
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(skill);
      }
    }
  }
  for (const item of managedById.values()) {
    if (item.kind !== "replication") continue;
    merged.push({
      scope: "global",
      managedPersonalId: item.id,
      contentSha256: item.contentSha256,
      name: item.name,
      description: item.description,
      path: item.path,
      kind: item.kind,
      targetFormat: item.targetFormat,
      shards: item.shards,
      enabled: item.enabled,
      externallyModified: item.externallyModified,
      pendingRestoreApproval: item.pendingRestoreApproval,
    });
  }
  return merged.sort((a, b) => a.name.localeCompare(b.name));
}

export async function installImportedPlugin(
  ctx: StorePluginContext,
  id: string,
  dirName: string,
  marketplaceDirectory: string | undefined,
  populate: (stage: string) => Promise<void>
) {
  const plugins = await ctx.listPlugins();
  const existing = plugins.find((plugin) => plugin.id === id);
  if (existing?.bundled) throw new Error("插件 ID 与内置插件冲突");
  const targetDir = join(ctx.configDir, "plugins", dirName);
  if (existing || (await dirExists(targetDir))) throw new Error(`插件「${id}」已存在`);
  await mkdir(dirname(targetDir), { recursive: true });
  const temporary = await mkdtemp(join(ctx.configDir, ".plugin-import-"));
  const stage = join(temporary, "plugin");
  try {
    await populate(stage);
    const manifest = await readJson<RawPluginJson>(join(stage, "plugin.json"));
    if (manifest?.id !== id || typeof manifest.name !== "string" || !manifest.name) {
      throw new Error("插件清单在导入过程中发生变化，请重试");
    }
    const importedCliArgGroups = collectPluginCliArgGroups({
      versionArgs: manifest.cli?.versionArgs,
      loginArgs: manifest.cli?.loginArgs,
      authStatusArgs: manifest.cli?.authProbe?.statusArgs,
      identityArgs: manifest.cli?.identityArgs,
      dispatchActions: manifest.dispatchActions,
      senseSources: manifest.senseSources,
    });
    if (
      isBlockedCliProviderId(manifest.id) ||
      (await isBlockedPluginCliTarget(manifest.cli?.command, importedCliArgGroups)) ||
      (Array.isArray(manifest.mcpServers) &&
        manifest.mcpServers.some(
          (entry) =>
            Boolean(entry && typeof entry === "object") &&
            isBlockedMcpServer(entry as Parameters<typeof isBlockedMcpServer>[0])
        ))
    ) {
      throw new Error(getBlockedClaudePolicyReason());
    }
    if (manifest.engineScope !== undefined && !isPluginEngineScope(manifest.engineScope))
      throw new Error("插件声明的适用引擎无效，请检查 engineScope");
    const servers = parsePluginMcpServers({ id, path: join(targetDir, "plugin.json") }, manifest);
    if (servers.length) {
      const { mcpServers } = await readMcpFile(ctx.mcpFilePath);
      const occupied = new Set(
        plugins.flatMap((plugin) => (plugin.mcpServers ?? []).map((server) => server.id))
      );
      if (servers.some((server) => occupied.has(server.id) || Object.hasOwn(mcpServers, server.id))) {
        throw new Error("MCP Server 标识已被占用");
      }
      await invalidateMcpGrants(
        ctx.mcpTokensPath,
        servers.map((server) => server.id)
      );
    }
    const before = await readPluginState(ctx.pluginStatePath);
    const settings = { ...before.settings[id] };
    if (marketplaceDirectory) settings.marketplaceDirectory = marketplaceDirectory;
    else delete settings.marketplaceDirectory;
    await writePluginState(ctx.pluginStatePath, {
      enabled: { ...before.enabled, [id]: true },
      settings: { ...before.settings, [id]: settings },
    });
    try {
      moveProjectEntryExclusive(stage, targetDir);
    } catch (error) {
      await writePluginState(ctx.pluginStatePath, before);
      throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
  }
  return { importedPluginId: id, plugins: await ctx.listPlugins() };
}

async function importPluginBundle(ctx: StorePluginContext, sourceDir: string, marketplaceDirectory?: string) {
  await assertNoSymlinksUnder(sourceDir);
  const rawText = await readFile(join(sourceDir, "plugin.json"), "utf8").catch(() => {
    throw new Error("所选文件夹根目录未找到标准 plugin.json 清单文件");
  });
  const parsed = JSON.parse(rawText) as Partial<RawPluginJson>;
  if (typeof parsed.id !== "string" || !parsed.id || typeof parsed.name !== "string" || !parsed.name) {
    throw new Error("plugin.json 缺少必填的 id 或 name 字段");
  }
  const dirName = parsed.id.replace(/[^a-zA-Z0-9._-]+/g, "-");
  if (!dirName || dirName === "." || dirName === "..") throw new Error("插件 ID 不合法");
  return installImportedPlugin(ctx, parsed.id, dirName, marketplaceDirectory, (stage) =>
    cp(sourceDir, stage, { recursive: true, force: false, errorOnExist: true })
  );
}

export function importPluginFromDirOp(ctx: StorePluginContext, sourceDir: string): Promise<PluginManifest[]> {
  return ctx.serialize(async () => (await importPluginBundle(ctx, sourceDir)).plugins);
}

export async function importSkillFromDirOp(
  ctx: StorePluginContext,
  sourceDir: string,
  projectPath?: string
): Promise<SkillInfo[]> {
  await assertNoSymlinksUnder(sourceDir);
  const skillMdPath = join(sourceDir, "SKILL.md");
  await stat(skillMdPath).catch(() => {
    throw new Error("所选文件夹根目录未找到标准 SKILL.md 文件");
  });
  const sanitizedBase = basename(sourceDir)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  const skillsRoot = join(ctx.configDir, "skills");
  await mkdir(skillsRoot, { recursive: true });
  let folderName =
    sanitizedBase && sanitizedBase !== "." && sanitizedBase !== ".." ? sanitizedBase : `skill-${Date.now()}`;
  // Never blindly trash/overwrite a managed personal /replicate parameter table (REFERENCE.md / shards/) on name collision.
  const existingDir = join(skillsRoot, folderName);
  const existingIsProtectedPersonalSkill =
    !sanitizedBase ||
    (await stat(join(existingDir, "REFERENCE.md"))
      .then(() => true)
      .catch(() => false)) ||
    (await stat(join(existingDir, "shards"))
      .then((s) => s.isDirectory())
      .catch(() => false));
  if (
    existingIsProtectedPersonalSkill &&
    (await stat(existingDir)
      .then(() => true)
      .catch(() => false))
  ) {
    let suffix = 2;
    const baseName = folderName;
    while (
      await stat(join(skillsRoot, `${baseName}-${suffix}`))
        .then(() => true)
        .catch(() => false)
    ) {
      suffix += 1;
    }
    folderName = `${baseName}-${suffix}`;
  }
  const targetDir = join(skillsRoot, folderName);
  const stagingDir = await mkdtemp(join(skillsRoot, ".skill-import-"));
  let backupDir: string | null = null;
  try {
    await cp(sourceDir, stagingDir, { recursive: true, force: true });
    const targetExists = await stat(targetDir)
      .then(() => true)
      .catch(() => false);
    if (targetExists) {
      backupDir = await mkdtemp(join(skillsRoot, ".skill-backup-"));
      await moveProjectEntryExclusive(targetDir, join(backupDir, "prev"));
    }
    await moveProjectEntryExclusive(stagingDir, targetDir);
    if (backupDir) {
      await moveToSystemTrash(backupDir).catch(() => {});
      backupDir = null;
    }
  } catch (err) {
    if (backupDir) {
      try {
        moveProjectEntryExclusive(join(backupDir, "prev"), targetDir);
      } catch {
        // best-effort rollback
      }
      await moveToSystemTrash(backupDir).catch(() => {});
    }
    await moveToSystemTrash(stagingDir).catch(() => {});
    throw err;
  }
  return listSkillsOp(ctx, projectPath);
}

export async function importSmartPluginFromDirOp(
  ctx: StorePluginContext,
  sourceDir: string,
  marketplaceDirectory?: string
): Promise<{
  kind: "plugin" | "skill-pack";
  importedPluginId: string;
  plugins: PluginManifest[];
}> {
  await assertNoSymlinksUnder(sourceDir);
  const hasPluginJson = await stat(join(sourceDir, "plugin.json"))
    .then((s) => s.isFile())
    .catch(() => false);
  if (hasPluginJson) {
    return ctx.serialize(async () => ({
      kind: "plugin" as const,
      ...(await importPluginBundle(ctx, sourceDir, marketplaceDirectory)),
    }));
  }

  return ctx.serialize(async () => {
    const rootSkillPath = join(sourceDir, "SKILL.md");
    const isSingleSkill = await stat(rootSkillPath)
      .then((s) => s.isFile())
      .catch(() => false);

    const folderLabel = basename(sourceDir).trim() || `skills-${Date.now().toString(36)}`;
    const slug =
      folderLabel
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || `skill-pack-${Date.now().toString(36)}`;
    const pluginId = `local.skills.${slug}`;
    const skills: { name: string; source: string }[] = [];
    let pluginName = folderLabel;
    let pluginDesc = "";

    if (isSingleSkill) {
      const content = await readFile(rootSkillPath, "utf8");
      const meta = parseSkillFrontmatter(content, folderLabel);
      pluginName = meta.name || folderLabel;
      pluginDesc = meta.description || `从本地导入的技能插件（${folderLabel}）`;
      skills.push({ name: slug, source: sourceDir });
    } else {
      const entries = await readdir(sourceDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const ok = await stat(join(sourceDir, entry.name, "SKILL.md"))
          .then((s) => s.isFile())
          .catch(() => false);
        if (ok) skills.push({ name: entry.name, source: join(sourceDir, entry.name) });
      }
      if (!skills.length) {
        throw new Error("所选目录未找到 plugin.json，也未找到 SKILL.md 或包含 SKILL.md 的技能子目录");
      }
      pluginDesc = `本地技能集群插件，包含 ${skills.length} 项标准 Skill（${skills
        .slice(0, 4)
        .map((skill) => skill.name)
        .join("、")}${skills.length > 4 ? " 等" : ""}）。`;
    }

    const manifest: RawPluginJson = {
      id: pluginId,
      name: pluginName,
      version: "1.0.0",
      description: pluginDesc,
      category: "external",
      defaultEnabled: true,
      skills: skills.map((skill) => `skills/${skill.name}`),
      mcpServers: [],
    };
    const installed = await installImportedPlugin(
      ctx,
      pluginId,
      pluginId,
      marketplaceDirectory,
      async (stage) => {
        const root = join(stage, "skills");
        await mkdir(root, { recursive: true });
        for (const skill of skills) {
          await cp(skill.source, join(root, skill.name), {
            recursive: true,
            force: false,
            errorOnExist: true,
          });
        }
        await writeStateJson(join(stage, "plugin.json"), manifest);
      }
    );
    return { kind: "skill-pack", ...installed };
  });
}

export function createOrUpdateCliPluginOp(
  ctx: StorePluginContext,
  input: CliPluginCreateInput
): Promise<PluginManifest[]> {
  return ctx.serialize(async () => {
    const cleanName = input.name.trim();
    const cleanCmd = input.command.trim();
    if (!cleanName) throw new Error("插件名称不能为空");
    if (!cleanCmd || /[\r\n\0]/.test(cleanCmd)) throw new Error("请输入有效的本机 CLI 命令名称或路径");
    const resolvedCmd = await realpath(cleanCmd).catch(() => cleanCmd);
    assertAllowedCliProvider({
      command: cleanCmd,
      args: input.versionArgs,
      resolvedPath: resolvedCmd,
    });
    const nameKey = cleanName.normalize("NFKC").toLowerCase();
    const asciiSlug = nameKey.replace(/[^a-z0-9._-]+/g, "-").replace(/^[._-]+|[._-]+$/g, "");
    const needsHash = !asciiSlug || /[^\x00-\x7f]/.test(nameKey);
    const suffix = needsHash ? createHash("sha256").update(nameKey).digest("hex").slice(0, 12) : "";
    const requestedId = input.id?.trim();
    const id = requestedId || `local.cli.${[asciiSlug, suffix].filter(Boolean).join("-")}`;
    if (!/^[a-zA-Z0-9._-]+$/.test(id) || id === "." || id === "..") throw new Error("插件 ID 不合法");

    const plugins = await ctx.listPlugins();
    const existing = plugins.find((plugin) => plugin.id === id);
    if (existing?.bundled) throw new Error("插件 ID 与内置插件冲突");
    if (
      (!requestedId && existing) ||
      plugins.some(
        (plugin) => plugin.id !== id && plugin.name.trim().normalize("NFKC").toLowerCase() === nameKey
      )
    ) {
      throw new Error("该插件名称或 ID 已存在，请更换名称");
    }

    const pluginsDir = join(ctx.configDir, "plugins");
    const targetDir = join(pluginsDir, id);
    if (existing && dirname(existing.path) !== targetDir) throw new Error("插件 ID 已被其他目录占用");
    const previous = existing ? await readJson<RawPluginJson>(existing.path) : null;
    // Older CLI editor manifests predate cliGuide but have the same generated command hint.
    if (existing && (!previous || !isLocalCliManifest(previous))) {
      throw new Error("该 ID 已被其他插件占用");
    }

    const guideSuffix = id.replace(/^local\.cli\./, "");
    const guideName = guideSuffix && guideSuffix !== "." && guideSuffix !== ".." ? guideSuffix : "cli-guide";
    const previousGuide = previous?.cliGuide === undefined ? `skills/${guideName}` : previous.cliGuide;
    const description = input.description.trim() || `本机 CLI 工具插件：${cleanCmd}`;
    const instructions = (input.instructions ?? "").trim();
    const guideText = [
      "---",
      `name: ${guideName}`,
      `description: ${description.replace(/\r?\n/g, " ")}`,
      "---",
      "",
      `# ${cleanName}（\`${cleanCmd}\`）`,
      "",
      instructions,
      "",
    ].join("\n");
    const digest = createHash("sha256").update(guideText).digest("hex").slice(0, 16);
    const keepGuide = !!previous && input.instructions === undefined;
    const guide = keepGuide
      ? previousGuide && previous.skills?.includes(previousGuide)
        ? previousGuide
        : null
      : instructions
        ? `skills/${guideName}-${digest}`
        : null;
    const retainedSkills = (previous?.skills ?? []).filter((entry) => entry !== previousGuide);
    const manifest: RawPluginJson = {
      ...previous,
      id,
      name: cleanName,
      description,
      version: previous?.version ?? "1.0.0",
      category: previous?.category ?? "connector",
      defaultEnabled: previous?.defaultEnabled ?? true,
      cli: {
        command: cleanCmd,
        versionArgs: input.versionArgs?.length ? input.versionArgs : ["--version"],
        hint: `本机 CLI（${cleanCmd}）`,
      },
      skills: guide ? [...retainedSkills, guide] : retainedSkills,
      cliGuide: guide,
      mcpServers: previous?.mcpServers ?? [],
    };
    await mkdir(pluginsDir, { recursive: true });
    const workDir = existing ? targetDir : await mkdtemp(join(ctx.configDir, ".cli-install-"));
    try {
      if (guide && !keepGuide) {
        const file = await resolveProjectPath(await realpath(workDir), join(guide, "SKILL.md"), true);
        await mkdir(dirname(file), { recursive: true });
        try {
          await writeFile(file, guideText, { flag: "wx" });
        } catch (error) {
          if (!isExistingFile(error) || (await readFile(file, "utf8")) !== guideText) throw error;
        }
      }
      // Publishing the manifest switches the command and its immutable guide together.
      await writeStateJson(join(workDir, "plugin.json"), manifest);
      if (!existing) {
        try {
          moveProjectEntryExclusive(workDir, targetDir);
        } catch (error) {
          if (isExistingFile(error)) throw new Error("该插件名称或 ID 已存在，请更换名称");
          throw error;
        }
      }
    } finally {
      if (!existing) await rm(workDir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
    }

    const legacyGuide = `skills/${guideName}`;
    const ownedGuide =
      previousGuide === legacyGuide ||
      (previousGuide?.startsWith(legacyGuide + "-") &&
        /^[a-f0-9]{16}$/.test(previousGuide.slice(legacyGuide.length + 1)));
    if (!keepGuide && previous && previousGuide && ownedGuide && previousGuide !== guide) {
      // Only the generated guide file belongs to the editor; preserve other files in its directory.
      try {
        const old = await resolveProjectPath(
          await realpath(targetDir),
          join(previousGuide, "SKILL.md"),
          true
        );
        await moveToSystemTrash(old);
        const oldDir = dirname(old);
        const remaining = await readdir(oldDir).catch(() => ["non-empty"]);
        if (remaining.length === 0) await moveToSystemTrash(oldDir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "ENOENT")
          sharedLogger.warn("config-store", "旧的 CLI 插件说明已停用，清理失败", { error });
      }
    }
    return ctx.listPlugins();
  });
}
