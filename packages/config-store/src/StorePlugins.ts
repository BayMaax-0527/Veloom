import {
  isPluginCompatibleWithEngine,
  isPluginEngineScope,
} from "../../shared/src/PluginMarketplaceTypes.js";
import { sharedLogger } from "../../shared/src/StructuredLogger.js";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  isExistingFile,
  moveProjectEntryExclusive,
  resolveProjectPath,
} from "../../shared/src/ProjectFiles.js";
import { moveToSystemTrash } from "../../shared/src/SafeTrash.js";
import { writeStateJson } from "../../shared/src/StateFiles.js";
import type {
  CliPluginCreateInput,
  McpServerConfig,
  PluginCapability,
  PluginCliConfig,
  PluginDispatchActionSpec,
  PluginManifest,
  PluginSenseSourceSpec,
  PluginSettingFieldSpec,
  SkillInfo,
} from "../../shared/src/Types.js";
import {
  dirExists,
  isLocalCliManifest,
  maskRecord,
  readJson,
  type PersistedPluginState,
  type RawPluginJson,
} from "./StoreHelpers.js";
import { invalidateMcpGrants, readMcpFile } from "./StoreMcp.js";

export interface StorePluginContext {
  configDir: string;
  bundledPluginsDir: string;
  pluginStatePath: string;
  mcpFilePath: string;
  mcpTokensPath: string;
  serialize: <T>(operation: () => Promise<T>) => Promise<T>;
  listPlugins: (includeMcpSecrets?: boolean) => Promise<PluginManifest[]>;
}

function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string
): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return { name: fallbackName, description: "" };
  const body = match[1];
  const nameMatch = /^name:\s*(.+)$/m.exec(body);
  const clean = (s?: string) => (s ?? "").trim().replace(/^["']|["']$/g, "");
  let description = "";
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const descLine = /^description:\s*(.*)$/.exec(lines[i]);
    if (!descLine) continue;
    const inline = descLine[1].trim();
    if (inline && !/^[>|][-+]?$/.test(inline)) {
      description = clean(inline);
    } else {
      const folded: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]+/.test(lines[j])) {
          folded.push(lines[j].trim());
        } else if (lines[j].trim() === "") {
        } else {
          break;
        }
      }
      description = folded.join(" ").trim();
    }
    break;
  }
  return {
    name: clean(nameMatch?.[1]) || fallbackName,
    description,
  };
}

async function scanSkillsDir(dir: string, scope: SkillInfo["scope"]): Promise<SkillInfo[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const skills: SkillInfo[] = [];
    for (const entry of entries) {
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        isDir = await stat(join(dir, entry.name))
          .then((s) => s.isDirectory())
          .catch(() => false);
      }
      if (!isDir) continue;
      const skillFile = join(dir, entry.name, "SKILL.md");
      try {
        const content = await readFile(skillFile, "utf8");
        const meta = parseSkillFrontmatter(content, entry.name);
        skills.push({
          name: meta.name,
          description: meta.description.slice(0, 220),
          path: skillFile,
          scope,
        });
      } catch {
        // skip directories without SKILL.md
      }
    }
    return skills;
  } catch {
    return [];
  }
}

async function findPluginJsonFiles(
  rootDir: string,
  maxDepth = 3,
  skipTopLevelDirs?: ReadonlySet<string>
): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name === "plugin.json") {
        found.push(full);
      } else if (
        entry.isDirectory() &&
        entry.name !== "node_modules" &&
        !(depth === 0 && skipTopLevelDirs?.has(entry.name))
      ) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(rootDir, 0);
  return found;
}

function parsePluginMcpServers(
  plugin: Pick<PluginManifest, "id" | "path">,
  manifest: RawPluginJson
): McpServerConfig[] {
  const servers = new Map<string, McpServerConfig>();
  for (const definition of Array.isArray(manifest.mcpServers) ? manifest.mcpServers : []) {
    if (!definition || typeof definition !== "object") continue;
    const entry = definition as Partial<McpServerConfig>;
    const key =
      typeof entry.id === "string"
        ? entry.id.trim()
        : typeof entry.name === "string"
          ? entry.name.trim()
          : "";
    if (!key) continue;
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : key;
    const transport = entry.transport ?? (entry.url ? "http" : "stdio");
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    if (transport === "stdio" ? !command : transport !== "http" || !/^https?:\/\//i.test(url)) continue;
    const id = `plugin:${plugin.id}:${key}`;
    servers.set(id, {
      id,
      name: `${plugin.id}/${name}`,
      transport,
      command: command.startsWith("./") ? resolve(dirname(plugin.path), command) : command || undefined,
      args: Array.isArray(entry.args)
        ? entry.args.filter((arg): arg is string => typeof arg === "string")
        : [],
      url: url || undefined,
      httpMode: transport === "http" && entry.httpMode === "sse" ? "sse" : undefined,
      headers:
        transport === "http" &&
        entry.headers &&
        typeof entry.headers === "object" &&
        !Array.isArray(entry.headers)
          ? Object.fromEntries(Object.entries(entry.headers).filter(([, value]) => typeof value === "string"))
          : undefined,
      env:
        entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
          ? Object.fromEntries(Object.entries(entry.env).filter(([, value]) => typeof value === "string"))
          : undefined,
      enabled: entry.enabled !== false,
      source: "plugin",
      ...(typeof entry.connectTimeoutMs === "number" ? { connectTimeoutMs: entry.connectTimeoutMs } : {}),
      ...(typeof entry.toolTimeoutMs === "number" ? { toolTimeoutMs: entry.toolTimeoutMs } : {}),
      ...(entry.sessionScopedLazy ? { sessionScopedLazy: true } : {}),
      ...(Array.isArray(entry.lazyToolDefs) ? { lazyToolDefs: entry.lazyToolDefs } : {}),
    });
  }
  return [...servers.values()];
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
      const cliConfig: PluginCliConfig | undefined = raw.cli?.command
        ? {
            command: mergedSettings.cliCommand?.trim() || raw.cli.command.trim(),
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
        : mergedSettings.cliCommand?.trim()
          ? {
              command: mergedSettings.cliCommand.trim(),
              loginArgs: validLoginArgs,
              ...(validIdentityArgs ? { identityArgs: validIdentityArgs } : {}),
              ...(validKeychainFallbackEnv ? { keychainFallbackEnv: validKeychainFallbackEnv } : {}),
              ...(validAllowedEnvPrefixes ? { allowedEnvPrefixes: validAllowedEnvPrefixes } : {}),
              ...(validSkillPrefixes ? { skillPrefixes: validSkillPrefixes } : {}),
              authProbe: validAuthProbe,
            }
          : undefined;
      const templateBackfilled = Boolean(
        tpl?.version &&
          raw.cli?.command?.trim() &&
          raw.cli.command.trim() === tpl.cli?.command?.trim() &&
          (!raw.cli.authProbe || !raw.senseSources?.length)
      );
      const baseManifest: PluginManifest = {
        engineScope: raw.engineScope ?? tpl?.engineScope,
        id: raw.id,
        name: raw.name,
        version: templateBackfilled ? tpl!.version! : (raw.version ?? "0.1.0"),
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
      const rawDispatch = raw.dispatchActions ?? tpl?.dispatchActions;
      const dispatchActions: PluginDispatchActionSpec[] | undefined = Array.isArray(rawDispatch)
        ? rawDispatch.filter((a): a is PluginDispatchActionSpec =>
            Boolean(
              a &&
                typeof a.actionName === "string" &&
                Array.isArray(a.argsTemplate) &&
                typeof a.receiptPath === "string"
            )
          )
        : undefined;
      const rawSense = raw.senseSources ?? tpl?.senseSources;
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
      const rawSchema = raw.settingsSchema ?? tpl?.settingsSchema;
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

export function togglePluginOp(
  ctx: StorePluginContext,
  id: string,
  enabled: boolean
): Promise<PluginManifest[]> {
  return ctx.serialize(async () => {
    const state = await readPluginState(ctx.pluginStatePath);
    if (!enabled) {
      const plugin = (await ctx.listPlugins()).find((item) => item.id === id && item.enabled);
      if (plugin) await invalidateMcpGrants(ctx.mcpTokensPath, await pluginMcpIds(ctx, plugin), true);
    }
    state.enabled[id] = enabled;
    await writePluginState(ctx.pluginStatePath, state);
    return ctx.listPlugins();
  });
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
      { dir: join(projectPath, ".claude", "skills"), scope: "project" },
      { dir: join(projectPath, ".codex", "skills"), scope: "project" }
    );
  }
  dirs.push(
    { dir: join(ctx.configDir, "skills"), scope: "global" },
    { dir: join(home, ".agents", "skills"), scope: "global" },
    { dir: join(home, ".claude", "skills"), scope: "global" },
    { dir: join(home, ".codex", "skills"), scope: "global" },
    { dir: join(home, ".gemini", "skills"), scope: "global" }
  );
  const plugins = await ctx.listPlugins();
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
      const key = [skill.scope, skill.name, skill.engineScope ?? "all"].join(":");
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(skill);
      }
    }
  }
  return merged.sort((a, b) => a.name.localeCompare(b.name));
}

async function installImportedPlugin(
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
  // Avoid silently overwriting an unrelated skill when non-ASCII folder names fall back to a generated name
  if (!sanitizedBase) {
    let suffix = 2;
    while (
      await stat(join(skillsRoot, folderName))
        .then(() => true)
        .catch(() => false)
    ) {
      folderName = `skill-${Date.now()}-${suffix++}`;
    }
  }
  const targetDir = join(skillsRoot, folderName);
  await cp(sourceDir, targetDir, { recursive: true, force: true });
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
        await rmdir(dirname(old));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "ENOENT")
          sharedLogger.warn("config-store", "旧的 CLI 插件说明已停用，清理失败", { error });
      }
    }
    return ctx.listPlugins();
  });
}

export function installConnectorTemplateOp(
  ctx: StorePluginContext,
  templateName: string,
  expectedPluginId?: string
): Promise<{ installedPluginId: string; created: boolean; plugins: PluginManifest[] }> {
  return ctx.serialize(async () => {
    const cleanTemplate = templateName.trim();
    if (!/^[a-z0-9_]+$/i.test(cleanTemplate)) {
      throw new Error("无效的连接器模板标识");
    }
    const templateDir = join(ctx.bundledPluginsDir, "templates", cleanTemplate);
    const rawText = await readFile(join(templateDir, "plugin.json"), "utf8").catch(() => {
      throw new Error(`未找到官方连接器模板「${cleanTemplate}」`);
    });
    const parsed = JSON.parse(rawText) as Partial<RawPluginJson>;
    if (typeof parsed.id !== "string" || !parsed.id || typeof parsed.name !== "string" || !parsed.name) {
      throw new Error("连接器模板缺少有效的 id 或 name 字段");
    }
    if (expectedPluginId && parsed.id !== expectedPluginId) {
      throw new Error("连接器模板标识与市场条目不匹配");
    }
    const existing = (await ctx.listPlugins()).find((plugin) => plugin.id === parsed.id);
    if (existing) {
      const before = await readPluginState(ctx.pluginStatePath);
      if (!existing.enabled) {
        await writePluginState(ctx.pluginStatePath, {
          ...before,
          enabled: { ...before.enabled, [parsed.id]: true },
        });
      }
      return { installedPluginId: parsed.id, created: false, plugins: await ctx.listPlugins() };
    }
    const dirName = parsed.id.replace(/[^a-zA-Z0-9._-]+/g, "-");
    const installed = await installImportedPlugin(ctx, parsed.id, dirName, undefined, (stage) =>
      cp(templateDir, stage, { recursive: true, force: false, errorOnExist: true })
    );
    return { installedPluginId: installed.importedPluginId, created: true, plugins: installed.plugins };
  });
}

export function deleteUserPluginOp(ctx: StorePluginContext, id: string): Promise<PluginManifest[]> {
  return ctx.serialize(async () => {
    const plugins = await ctx.listPlugins();
    const target = plugins.find((p) => p.id === id);
    if (!target) return plugins;
    if (target.bundled) throw new Error("内置插件不能删除，仅支持关闭停用");
    const userPluginsRoot = resolve(join(ctx.configDir, "plugins"));
    const pluginDir = resolve(dirname(target.path));
    const rel = relative(userPluginsRoot, pluginDir);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) {
      throw new Error("目标插件路径超出用户插件目录范围");
    }
    await invalidateMcpGrants(ctx.mcpTokensPath, await pluginMcpIds(ctx, target));
    await moveToSystemTrash(pluginDir);
    const state = await readPluginState(ctx.pluginStatePath);
    delete state.enabled[id];
    delete state.settings[id];
    await writePluginState(ctx.pluginStatePath, state);
    return ctx.listPlugins();
  });
}
