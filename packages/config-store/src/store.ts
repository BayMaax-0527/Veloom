import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { writeStateJson } from "../../shared/src/state-files.js";
import { isExistingFile, isMissingFile, moveProjectEntryExclusive, resolveProjectPath } from "../../shared/src/project-files.js";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  CliOverrideConfig,
  CliPluginCreateInput,
  LoomProfile,
  LoomRegistryState,
  MarketplaceSourceConfig,
  McpServerConfig,
  PermissionPolicy,
  PluginCapability,
  PluginCliConfig,
  PluginManifest,
  SkillInfo,
} from "../../shared/src/types.js";

interface PersistedMcpFile {
  mcpServers: Record<
    string,
    {
      transport?: "stdio" | "http";
      command?: string;
      args?: string[];
      url?: string;
      headers?: Record<string, string>;
      env?: Record<string, string>;
      enabled?: boolean;
    }
  >;
}

const DEFAULT_MARKETPLACE_SOURCES: ReadonlyArray<MarketplaceSourceConfig> = [
  {
    id: "mcp-registry",
    name: "开放市场 · MCP",
    kind: "mcp_registry",
    url: "https://registry.modelcontextprotocol.io",
    enabled: true,
    builtin: true,
  },
  {
    id: "codex",
    name: "Codex",
    kind: "codex",
    enabled: true,
    builtin: true,
  },
  {
    id: "dingtalk",
    name: "钉钉 (dws)",
    kind: "dingtalk",
    enabled: true,
    builtin: true,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    kind: "antigravity",
    enabled: true,
    builtin: true,
  },
];

interface PersistedPluginState {
  enabled: Record<string, boolean>;
  settings: Record<string, Record<string, string>>;
}

interface RawPluginJson {
  id: string;
  name: string;
  version: string;
  description: string;
  category?: "memory" | "connector" | "workspace" | "external";
  defaultEnabled?: boolean;
  settings?: Record<string, string>;
  cli?: PluginCliConfig;
  skills?: string[];
  /** Directory of the guide published by the local CLI editor, relative to the manifest. */
  cliGuide?: string | null;
  mcpServers?: unknown[];
}

function isLocalCliManifest(manifest: RawPluginJson): boolean {
  if (!manifest.cli) return false;
  return manifest.cliGuide !== undefined ||
    (manifest.category === "connector" && manifest.cli.hint === `本机 CLI（${manifest.cli.command}）`);
}

function parseSkillFrontmatter(markdown: string, fallbackName: string): { name: string; description: string } {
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
          continue;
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
      if (!entry.isDirectory()) continue;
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

async function findPluginJsonFiles(rootDir: string, maxDepth = 3): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name === "plugin.json") {
        found.push(full);
      } else if (entry.isDirectory() && entry.name !== "node_modules") {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(rootDir, 0);
  return found;
}

export interface SecretCodec {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(stored: string): string;
}

const ENCRYPTED_PREFIX = "enc:v1:";
const configWrites = new Map<string, Promise<unknown>>();

async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

function parsePluginMcpServers(plugin: PluginManifest, manifest: RawPluginJson): McpServerConfig[] {
  const servers = new Map<string, McpServerConfig>();
  for (const definition of Array.isArray(manifest.mcpServers) ? manifest.mcpServers : []) {
    if (!definition || typeof definition !== "object") continue;
    const entry = definition as Partial<McpServerConfig>;
    const key = typeof entry.id === "string" ? entry.id.trim() : typeof entry.name === "string" ? entry.name.trim() : "";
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
      args: Array.isArray(entry.args) ? entry.args.filter((arg): arg is string => typeof arg === "string") : [],
      url: url || undefined,
      env: entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? Object.fromEntries(Object.entries(entry.env).filter(([, value]) => typeof value === "string"))
        : undefined,
      enabled: entry.enabled !== false,
      source: "plugin",
    });
  }
  return [...servers.values()];
}

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  theme: "system",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: null,
  defaultModelId: null,
  defaultThoughtLevel: null,
  proxy: {
    mode: "system",
    url: "",
    bypass: "localhost,127.0.0.1,::1",
  },
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
  },
  cliOverrides: {},
};

function sanitizePreferences(raw: Partial<AppPreferences> | null | undefined): AppPreferences {
  const theme = raw?.theme === "light" || raw?.theme === "dark" || raw?.theme === "system" ? raw.theme : "system";
  const contentFontSize = [13, 14, 15, 16].includes(Number(raw?.contentFontSize)) ? Number(raw?.contentFontSize) : 14;
  const codeFontSize = [11, 12, 13, 14].includes(Number(raw?.codeFontSize)) ? Number(raw?.codeFontSize) : 12;
  const enterKeyMode = raw?.enterKeyMode === "cmd_enter" ? "cmd_enter" : "enter";
  const closeBehavior = raw?.closeBehavior === "quit" ? "quit" : "tray";
  const proxyMode =
    raw?.proxy?.mode === "manual" || raw?.proxy?.mode === "direct" || raw?.proxy?.mode === "system"
      ? raw.proxy.mode
      : "system";
  const cliOverrides: Record<string, CliOverrideConfig> = {};
  if (raw?.cliOverrides && typeof raw.cliOverrides === "object") {
    for (const [k, v] of Object.entries(raw.cliOverrides)) {
      if (!v || typeof v !== "object") continue;
      const trimmedPath = typeof v.cliPath === "string" ? v.cliPath.trim() : "";
      if (trimmedPath) {
        cliOverrides[k] = { cliPath: trimmedPath };
      }
    }
  }
  return {
    theme,
    contentFontSize,
    codeFontSize,
    enterKeyMode,
    defaultProviderId: typeof raw?.defaultProviderId === "string" && raw.defaultProviderId.trim() ? (raw.defaultProviderId.trim() as AppPreferences["defaultProviderId"]) : null,
    defaultModelId: typeof raw?.defaultModelId === "string" && raw.defaultModelId.trim() ? raw.defaultModelId.trim() : null,
    defaultThoughtLevel:
      typeof raw?.defaultThoughtLevel === "string" && raw.defaultThoughtLevel.trim() ? raw.defaultThoughtLevel.trim() : null,
    proxy: {
      mode: proxyMode,
      url: typeof raw?.proxy?.url === "string" ? raw.proxy.url.trim() : "",
      bypass:
        typeof raw?.proxy?.bypass === "string"
          ? raw.proxy.bypass.trim()
          : DEFAULT_APP_PREFERENCES.proxy.bypass,
    },
    closeBehavior,
    openAtLogin: Boolean(raw?.openAtLogin),
    notifications: {
      chatCompletedInBackground: raw?.notifications?.chatCompletedInBackground !== false,
      scheduleCompleted: raw?.notifications?.scheduleCompleted !== false,
      permissionNeededInBackground: raw?.notifications?.permissionNeededInBackground !== false,
    },
    cliOverrides,
  };
}

export class ConfigStore {
  private readonly configDir: string;
  private readonly bundledPluginsDir: string;
  private readonly mcpFilePath: string;
  private readonly pluginStatePath: string;
  private readonly loomRegistryPath: string;
  private readonly permissionPolicyPath: string;
  private readonly preferencesPath: string;
  private readonly apiProvidersPath: string;
  private readonly mcpTokensPath: string;
  private readonly marketplacesPath: string;
  private readonly secretCodec?: SecretCodec;

  constructor(configDir: string, bundledPluginsDir: string, secretCodec?: SecretCodec) {
    this.configDir = resolve(configDir);
    this.bundledPluginsDir = bundledPluginsDir;
    this.secretCodec = secretCodec;
    this.mcpFilePath = join(configDir, "mcp.json");
    this.pluginStatePath = join(configDir, "plugins.state.json");
    this.loomRegistryPath = join(configDir, "looms.json");
    this.permissionPolicyPath = join(configDir, "permission-policy.json");
    this.preferencesPath = join(configDir, "preferences.json");
    this.apiProvidersPath = join(configDir, "api-providers.json");
    this.mcpTokensPath = join(configDir, "mcp-tokens.json");
    this.marketplacesPath = join(configDir, "plugin-marketplaces.json");
  }

  isKeychainEncryptionActive(): boolean {
    return Boolean(this.secretCodec?.isAvailable());
  }

  private encryptSecret(value: string): string {
    if (!value || value.startsWith(ENCRYPTED_PREFIX)) return value;
    if (!this.secretCodec?.isAvailable()) return value;
    const cipher = this.secretCodec.encrypt(value);
    return cipher.startsWith(ENCRYPTED_PREFIX) ? cipher : `${ENCRYPTED_PREFIX}${cipher}`;
  }

  private decryptSecret(value: string): string {
    if (!value || !value.startsWith(ENCRYPTED_PREFIX)) return value;
    if (!this.secretCodec?.isAvailable()) return "";
    try {
      return this.secretCodec.decrypt(value.slice(ENCRYPTED_PREFIX.length));
    } catch {
      return "";
    }
  }

  private encryptRecord(rec?: Record<string, string>): Record<string, string> | undefined {
    if (!rec || Object.keys(rec).length === 0) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = this.encryptSecret(String(v ?? ""));
    }
    return out;
  }

  private decryptRecord(rec?: Record<string, string>): {
    decrypted?: Record<string, string>;
    hadPlaintext: boolean;
  } {
    if (!rec || Object.keys(rec).length === 0) return { decrypted: undefined, hadPlaintext: false };
    let hadPlaintext = false;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) {
      const raw = String(v ?? "");
      if (raw && !raw.startsWith(ENCRYPTED_PREFIX)) hadPlaintext = true;
      out[k] = this.decryptSecret(raw);
    }
    return { decrypted: out, hadPlaintext };
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = configWrites.get(this.configDir) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(operation);
    configWrites.set(this.configDir, result);
    return result.finally(() => {
      if (configWrites.get(this.configDir) === result) configWrites.delete(this.configDir);
    });
  }

  private async readMcpFile(): Promise<PersistedMcpFile> {
    const parsed = await readJson<PersistedMcpFile>(this.mcpFilePath);
    return { mcpServers: parsed?.mcpServers ?? {} };
  }

  private async writeMcpFile(data: PersistedMcpFile): Promise<void> {
    const encryptedServers: PersistedMcpFile["mcpServers"] = {};
    for (const [key, cfg] of Object.entries(data.mcpServers)) {
      encryptedServers[key] = {
        ...cfg,
        ...(cfg.headers && Object.keys(cfg.headers).length ? { headers: this.encryptRecord(cfg.headers) } : {}),
        ...(cfg.env && Object.keys(cfg.env).length ? { env: this.encryptRecord(cfg.env) } : {}),
      };
    }
    await writeStateJson(this.mcpFilePath, { mcpServers: encryptedServers });
  }

  private async readMcpTokens(): Promise<Record<string, string>> {
    const parsed = await readJson<{ tokens?: Record<string, string> }>(this.mcpTokensPath);
    return parsed?.tokens && typeof parsed.tokens === "object" ? parsed.tokens : {};
  }

  async setMcpAuthToken(serverId: string, token: string): Promise<void> {
    return this.serialize(async () => {
      const tokens = await this.readMcpTokens();
      tokens[serverId] = this.encryptSecret(token.trim());
      await writeStateJson(this.mcpTokensPath, { tokens });
    });
  }

  async clearMcpAuthToken(serverId: string): Promise<void> {
    return this.serialize(async () => {
      const tokens = await this.readMcpTokens();
      if (serverId in tokens) {
        delete tokens[serverId];
        await writeStateJson(this.mcpTokensPath, { tokens });
      }
    });
  }

  private async readPluginState(): Promise<PersistedPluginState> {
    const parsed = await readJson<PersistedPluginState>(this.pluginStatePath);
    return { enabled: parsed?.enabled ?? {}, settings: parsed?.settings ?? {} };
  }

  private async writePluginState(state: PersistedPluginState): Promise<void> {
    await writeStateJson(this.pluginStatePath, state);
  }

  listMcpServers(): Promise<McpServerConfig[]> {
    return this.serialize(() => this.readRegisteredMcpServers(false));
  }

  listMcpServersWithAuth(): Promise<McpServerConfig[]> {
    return this.serialize(() => this.readRegisteredMcpServers(true));
  }

  private async readRegisteredMcpServers(includeAuthHeaders: boolean): Promise<McpServerConfig[]> {
    const [file, tokens] = await Promise.all([this.readMcpFile(), this.readMcpTokens()]);
    let needsMigration = false;
    const list: McpServerConfig[] = Object.entries(file.mcpServers).map(([id, cfg]) => {
      const envRes = this.decryptRecord(cfg.env);
      const hdrRes = this.decryptRecord(cfg.headers);
      if ((envRes.hadPlaintext || hdrRes.hadPlaintext) && this.isKeychainEncryptionActive()) needsMigration = true;
      const storedToken = tokens[id] ? this.decryptSecret(tokens[id]) : "";
      const mergedHeaders =
        includeAuthHeaders && (hdrRes.decrypted || storedToken)
          ? {
              ...(hdrRes.decrypted ?? {}),
              ...(storedToken ? { Authorization: `Bearer ${storedToken}` } : {}),
            }
          : hdrRes.decrypted;
      return {
        id,
        name: id,
        transport: cfg.transport ?? (cfg.url ? "http" : "stdio"),
        command: cfg.command,
        args: cfg.args ?? [],
        url: cfg.url,
        headers: includeAuthHeaders ? mergedHeaders : hdrRes.decrypted,
        hasAuthToken: Boolean(storedToken || hdrRes.decrypted?.Authorization || hdrRes.decrypted?.authorization),
        env: envRes.decrypted ?? {},
        enabled: cfg.enabled !== false,
        source: "user",
      };
    });
    if (needsMigration) await this.writeMcpFile(file).catch(() => {});
    const plugins = await this.listPlugins();
    for (const plugin of plugins) {
      if (!plugin.enabled || !plugin.mcpServersCount) continue;
      const raw = await readJson<RawPluginJson>(plugin.path);
      if (raw) list.push(...parsePluginMcpServers(plugin, raw).filter((server) => server.enabled));
    }
    return list;
  }

  async upsertMcpServer(server: Omit<McpServerConfig, "source">): Promise<McpServerConfig[]> {
    return this.serialize(async () => {
      const file = await this.readMcpFile();
      const key = server.id.trim() || server.name.trim();
      if (!key) throw new Error("MCP Server 名称不能为空");
      file.mcpServers[key] = {
        transport: server.transport,
        ...(server.transport === "stdio"
          ? { command: server.command ?? "", args: server.args ?? [] }
          : {
              url: server.url ?? "",
              ...(server.headers && Object.keys(server.headers).length ? { headers: server.headers } : {}),
            }),
        ...(server.env && Object.keys(server.env).length ? { env: server.env } : {}),
        enabled: server.enabled,
      };
      await this.writeMcpFile(file);
      return this.readRegisteredMcpServers(false);
    });
  }

  async deleteMcpServer(id: string): Promise<McpServerConfig[]> {
    return this.serialize(async () => {
      const file = await this.readMcpFile();
      delete file.mcpServers[id];
      await this.writeMcpFile(file);
      const tokens = await this.readMcpTokens();
      if (id in tokens) {
        delete tokens[id];
        await writeStateJson(this.mcpTokensPath, { tokens });
      }
      return this.readRegisteredMcpServers(false);
    });
  }

  async toggleMcpServer(id: string, enabled: boolean): Promise<McpServerConfig[]> {
    return this.serialize(async () => {
      const file = await this.readMcpFile();
      if (file.mcpServers[id]) {
        file.mcpServers[id].enabled = enabled;
        await this.writeMcpFile(file);
      }
      return this.readRegisteredMcpServers(false);
    });
  }

  async listPlugins(): Promise<PluginManifest[]> {
    const state = await this.readPluginState();
    const bundledFiles = await findPluginJsonFiles(this.bundledPluginsDir);
    const userPluginsDir = join(this.configDir, "plugins");
    const userFiles = await findPluginJsonFiles(userPluginsDir);

    const loadOne = async (filePath: string, bundled: boolean): Promise<PluginManifest | null> => {
      try {
        const raw = JSON.parse(await readFile(filePath, "utf8")) as RawPluginJson;
        if (!raw.id || !raw.name) return null;
        const enabled = state.enabled[raw.id] ?? Boolean(raw.defaultEnabled);
        const mergedSettings = { ...(raw.settings ?? {}), ...(state.settings[raw.id] ?? {}) };
        const pluginDir = dirname(filePath);
        const discovered = await scanSkillsDir(join(pluginDir, "skills"), "plugin");
        const scannedSkills = !isLocalCliManifest(raw) ? discovered : discovered.filter((skill) =>
          raw.skills?.includes(relative(pluginDir, dirname(skill.path)).split(sep).join("/"))
        );
        const cliConfig: PluginCliConfig | undefined = raw.cli?.command
          ? {
              command: raw.cli.command.trim(),
              versionArgs: Array.isArray(raw.cli.versionArgs)
                ? raw.cli.versionArgs.filter((a): a is string => typeof a === "string")
                : undefined,
              hint: typeof raw.cli.hint === "string" ? raw.cli.hint : undefined,
            }
          : mergedSettings.cliCommand?.trim()
            ? { command: mergedSettings.cliCommand.trim() }
            : undefined;
        const baseManifest: PluginManifest = {
          id: raw.id,
          name: raw.name,
          version: raw.version ?? "0.1.0",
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
        if (parsedMcp.length > 0 || raw.id === "veloom.context-loom") capabilities.push("mcp");
        if (cliConfig) capabilities.push("cli");
        return {
          ...baseManifest,
          mcpServersCount: parsedMcp.length,
          capabilities,
          cli: cliConfig,
          skills: scannedSkills,
          mcpServers: parsedMcp,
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

  async togglePlugin(id: string, enabled: boolean): Promise<PluginManifest[]> {
    return this.serialize(async () => {
      const state = await this.readPluginState();
      state.enabled[id] = enabled;
      await this.writePluginState(state);
      return this.listPlugins();
    });
  }

  async updatePluginSetting(id: string, key: string, value: string): Promise<PluginManifest[]> {
    await this.serialize(() => this.writePluginSetting(id, key, value));
    return this.listPlugins();
  }

  private async writePluginSetting(id: string, key: string, value: string): Promise<void> {
    const state = await this.readPluginState();
    state.settings[id] = { ...(state.settings[id] ?? {}), [key]: value };
    await this.writePluginState(state);
  }

  async listSkills(projectPath?: string): Promise<SkillInfo[]> {
    const home = homedir();
    const dirs: Array<{ dir: string; scope: SkillInfo["scope"] }> = [
      { dir: join(home, ".agents", "skills"), scope: "global" },
      { dir: join(this.configDir, "skills"), scope: "global" },
    ];
    if (projectPath) {
      dirs.push({ dir: join(projectPath, ".agents", "skills"), scope: "project" });
    }
    const plugins = await this.listPlugins();
    const lists = await Promise.all(dirs.map(({ dir, scope }) => scanSkillsDir(dir, scope)));
    lists.push(...plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.skills ?? []));
    const seen = new Set<string>();
    const merged: SkillInfo[] = [];
    for (const list of lists) {
      for (const skill of list) {
        const key = `${skill.scope}:${skill.name}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(skill);
        }
      }
    }
    return merged.sort((a, b) => a.name.localeCompare(b.name));
  }

  getLoomRegistry(defaultDir = "~/Documents/VeloomLoom"): Promise<LoomRegistryState> {
    return this.serialize(() => this.readLoomRegistry(defaultDir));
  }

  private async readLoomRegistry(defaultDir = "~/Documents/VeloomLoom"): Promise<LoomRegistryState> {
    const parsed = await readJson<Partial<LoomRegistryState>>(this.loomRegistryPath);
    if (parsed) {
      const looms = Array.isArray(parsed.looms) ? parsed.looms.filter((l) => l && l.id && l.dir) : [];
      if (looms.length > 0) {
        const activeLoomId =
          parsed.activeLoomId && looms.some((l) => l.id === parsed.activeLoomId)
            ? parsed.activeLoomId
            : looms[0].id;
        return { activeLoomId, looms };
      }
    }

    const plugins = await this.listPlugins();
    const loomPlugin = plugins.find((p) => p.id === "veloom.context-loom");
    const migratedDir = loomPlugin?.settings?.loomDir || defaultDir;
    const starter: LoomProfile = {
      id: "default-loom",
      name: "默认脉络",
      description: "日常工作与个人长期沉淀",
      dir: migratedDir,
      createdAt: new Date().toISOString(),
    };
    const initial: LoomRegistryState = { activeLoomId: starter.id, looms: [starter] };
    await this.writeLoomRegistry(initial);
    return initial;
  }

  private async writeLoomRegistry(state: LoomRegistryState): Promise<void> {
    await writeStateJson(this.loomRegistryPath, state);
  }

  async createLoomProfile(input: { name: string; description?: string; dir: string }): Promise<{
    profile: LoomProfile;
    registry: LoomRegistryState;
  }> {
    return this.serialize(async () => {
      const trimmedName = input.name.trim();
      if (!trimmedName) throw new Error("脉络名称不能为空");
      const state = await this.readLoomRegistry();
      const profile: LoomProfile = {
        id: randomUUID(),
        name: trimmedName,
        description: (input.description ?? "").trim(),
        dir: input.dir.trim(),
        createdAt: new Date().toISOString(),
      };
      const next: LoomRegistryState = {
        activeLoomId: profile.id,
        looms: [...state.looms, profile],
      };
      await this.writeLoomRegistry(next);
      await this.writePluginSetting("veloom.context-loom", "loomDir", profile.dir);
      return { profile, registry: next };
    });
  }

  async selectActiveLoom(loomId: string): Promise<LoomRegistryState> {
    return this.serialize(async () => {
      const state = await this.readLoomRegistry();
      const target = state.looms.find((l) => l.id === loomId);
      if (!target) throw new Error("目标脉络不存在");
      const next: LoomRegistryState = { ...state, activeLoomId: target.id };
      await this.writeLoomRegistry(next);
      await this.writePluginSetting("veloom.context-loom", "loomDir", target.dir);
      return next;
    });
  }

  async updateLoomProfile(
    loomId: string,
    patch: Partial<Pick<LoomProfile, "name" | "description" | "dir">>
  ): Promise<LoomRegistryState> {
    return this.serialize(async () => {
      const state = await this.readLoomRegistry();
      const nextLooms = state.looms.map((l) => {
        if (l.id !== loomId) return l;
        return {
          ...l,
          name: patch.name !== undefined ? patch.name.trim() || l.name : l.name,
          description: patch.description !== undefined ? patch.description.trim() : l.description,
          dir: patch.dir !== undefined ? patch.dir.trim() || l.dir : l.dir,
        };
      });
      const next: LoomRegistryState = { ...state, looms: nextLooms };
      await this.writeLoomRegistry(next);
      const active = nextLooms.find((l) => l.id === next.activeLoomId);
      if (active) {
        await this.writePluginSetting("veloom.context-loom", "loomDir", active.dir);
      }
      return next;
    });
  }

  async removeLoomProfile(loomId: string): Promise<LoomRegistryState> {
    return this.serialize(async () => {
      const state = await this.readLoomRegistry();
      if (state.looms.length <= 1) {
        throw new Error("至少需保留一个脉络");
      }
      const remaining = state.looms.filter((l) => l.id !== loomId);
      const nextActive =
        state.activeLoomId === loomId ? remaining[0]?.id ?? null : state.activeLoomId;
      const next: LoomRegistryState = { activeLoomId: nextActive, looms: remaining };
      await this.writeLoomRegistry(next);
      const active = remaining.find((l) => l.id === nextActive);
      if (active) {
        await this.writePluginSetting("veloom.context-loom", "loomDir", active.dir);
      }
      return next;
    });
  }

  async getPermissionPolicy(): Promise<PermissionPolicy> {
    try {
      const raw = await readFile(this.permissionPolicyPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PermissionPolicy>;
      return {
        autoApproveProjectReads: parsed.autoApproveProjectReads !== false,
        autoApproveProjectWrites: Boolean(parsed.autoApproveProjectWrites),
        requireConfirmForShell: parsed.requireConfirmForShell !== false,
        rememberSessionApprovals: parsed.rememberSessionApprovals !== false,
      };
    } catch {
      return {
        autoApproveProjectReads: true,
        autoApproveProjectWrites: false,
        requireConfirmForShell: true,
        rememberSessionApprovals: true,
      };
    }
  }

  async setPermissionPolicy(policy: Partial<PermissionPolicy>): Promise<PermissionPolicy> {
    return this.serialize(async () => {
      const current = await this.getPermissionPolicy();
      const clean: PermissionPolicy = {
        autoApproveProjectReads:
          policy.autoApproveProjectReads !== undefined
            ? Boolean(policy.autoApproveProjectReads)
            : current.autoApproveProjectReads,
        autoApproveProjectWrites:
          policy.autoApproveProjectWrites !== undefined
            ? Boolean(policy.autoApproveProjectWrites)
            : current.autoApproveProjectWrites,
        requireConfirmForShell:
          policy.requireConfirmForShell !== undefined
            ? Boolean(policy.requireConfirmForShell)
            : current.requireConfirmForShell,
        rememberSessionApprovals:
          policy.rememberSessionApprovals !== undefined
            ? Boolean(policy.rememberSessionApprovals)
            : current.rememberSessionApprovals,
      };
      await writeStateJson(this.permissionPolicyPath, clean);
      return clean;
    });
  }

  async getAppPreferences(): Promise<AppPreferences> {
    try {
      const parsed = await readJson<Partial<AppPreferences>>(this.preferencesPath);
      return sanitizePreferences(parsed);
    } catch {
      return sanitizePreferences(null);
    }
  }

  async setAppPreferences(patch: AppPreferencesPatch): Promise<AppPreferences> {
    return this.serialize(async () => {
      const current = await this.getAppPreferences();
      const nextCliOverrides: Record<string, CliOverrideConfig> = { ...current.cliOverrides };
      if (patch.cliOverrides) {
        for (const [k, v] of Object.entries(patch.cliOverrides)) {
          if (v === null || !v.cliPath?.trim()) {
            delete nextCliOverrides[k];
          } else {
            nextCliOverrides[k] = { cliPath: v.cliPath.trim() };
          }
        }
      }
      const merged = sanitizePreferences({
        ...current,
        ...patch,
        proxy: patch.proxy ? { ...current.proxy, ...patch.proxy } : current.proxy,
        notifications: patch.notifications
          ? { ...current.notifications, ...patch.notifications }
          : current.notifications,
        cliOverrides: nextCliOverrides,
      });
      await writeStateJson(this.preferencesPath, merged);
      return merged;
    });
  }

  async importPluginFromDir(sourceDir: string): Promise<PluginManifest[]> {
    return this.serialize(async () => {
      const manifestPath = join(sourceDir, "plugin.json");
      const rawText = await readFile(manifestPath, "utf8").catch(() => {
        throw new Error("所选文件夹根目录未找到标准 plugin.json 清单文件");
      });
      const parsed = JSON.parse(rawText) as Partial<RawPluginJson>;
      if (typeof parsed.id !== "string" || !parsed.id || typeof parsed.name !== "string" || !parsed.name) {
        throw new Error("plugin.json 缺少必填的 id 或 name 字段");
      }
      if ((await this.listPlugins()).some((plugin) => plugin.bundled && plugin.id === parsed.id)) {
        throw new Error("插件 ID 与内置插件冲突");
      }
      const safeDirName = parsed.id.replace(/[^a-zA-Z0-9._-]+/g, "-");
      if (!safeDirName || safeDirName === "." || safeDirName === "..") throw new Error("插件 ID 不合法");
      const targetDir = join(this.configDir, "plugins", safeDirName);
      await mkdir(dirname(targetDir), { recursive: true });
      if (await this.dirExists(targetDir)) throw new Error("该插件已导入");
      await cp(sourceDir, targetDir, { recursive: true, force: false, errorOnExist: true });
      const state = await this.readPluginState();
      state.enabled[parsed.id] = true;
      await this.writePluginState(state);
      return this.listPlugins();
    });
  }

  async importSkillFromDir(sourceDir: string, projectPath?: string): Promise<SkillInfo[]> {
    const skillMdPath = join(sourceDir, "SKILL.md");
    await stat(skillMdPath).catch(() => {
      throw new Error("所选文件夹根目录未找到标准 SKILL.md 文件");
    });
    const folderName = basename(sourceDir).replace(/[^a-zA-Z0-9._-]+/g, "-") || `skill-${Date.now()}`;
    const targetDir = join(this.configDir, "skills", folderName);
    await mkdir(dirname(targetDir), { recursive: true });
    await cp(sourceDir, targetDir, { recursive: true, force: true });
    return this.listSkills(projectPath);
  }

  /**
   * Smart unified import: supports (1) standard plugin.json bundle, (2) single SKILL.md folder,
   * or (3) a directory containing multiple SKILL.md subfolders (Skill pack), wrapping them
   * into a unified local plugin under `<configDir>/plugins/`.
   */
  async importSmartPluginFromDir(sourceDir: string): Promise<{
    kind: "plugin" | "skill-pack";
    plugins: PluginManifest[];
  }> {
    const hasPluginJson = await stat(join(sourceDir, "plugin.json"))
      .then((s) => s.isFile())
      .catch(() => false);
    if (hasPluginJson) {
      const plugins = await this.importPluginFromDir(sourceDir);
      return { kind: "plugin", plugins };
    }

    return this.serialize(async () => {
      const rootSkillPath = join(sourceDir, "SKILL.md");
      const isSingleSkill = await stat(rootSkillPath)
        .then((s) => s.isFile())
        .catch(() => false);

      const folderLabel = basename(sourceDir).trim() || `skills-${Date.now().toString(36)}`;
      const slug = folderLabel
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || `skill-pack-${Date.now().toString(36)}`;
      const pluginId = `local.skills.${slug}`;
      const targetDir = join(this.configDir, "plugins", pluginId);
      if (await this.dirExists(targetDir)) {
        throw new Error(`插件「${pluginId}」已存在，请先移除或更换文件夹名`);
      }

      const skillsTargetRoot = join(targetDir, "skills");
      const skillRelPaths: string[] = [];
      let pluginName = folderLabel;
      let pluginDesc = "";

      if (isSingleSkill) {
        const content = await readFile(rootSkillPath, "utf8");
        const meta = parseSkillFrontmatter(content, folderLabel);
        pluginName = meta.name || folderLabel;
        pluginDesc = meta.description || `从本地导入的技能插件（${folderLabel}）`;
        await mkdir(skillsTargetRoot, { recursive: true });
        await cp(sourceDir, join(skillsTargetRoot, slug), { recursive: true, force: false, errorOnExist: true });
        skillRelPaths.push(`skills/${slug}`);
      } else {
        const entries = await readdir(sourceDir, { withFileTypes: true }).catch(() => []);
        const subSkills: string[] = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const ok = await stat(join(sourceDir, entry.name, "SKILL.md"))
            .then((s) => s.isFile())
            .catch(() => false);
          if (ok) subSkills.push(entry.name);
        }
        if (subSkills.length === 0) {
          throw new Error("所选目录未找到 plugin.json，也未找到 SKILL.md 或包含 SKILL.md 的技能子目录");
        }
        await mkdir(skillsTargetRoot, { recursive: true });
        for (const sub of subSkills) {
          await cp(join(sourceDir, sub), join(skillsTargetRoot, sub), {
            recursive: true,
            force: false,
            errorOnExist: true,
          });
          skillRelPaths.push(`skills/${sub}`);
        }
        pluginDesc = `本地技能集群插件，包含 ${subSkills.length} 项标准 Skill（${subSkills.slice(0, 4).join("、")}${subSkills.length > 4 ? " 等" : ""}）。`;
      }

      const manifest: RawPluginJson = {
        id: pluginId,
        name: pluginName,
        version: "1.0.0",
        description: pluginDesc,
        category: "external",
        defaultEnabled: true,
        skills: skillRelPaths,
        mcpServers: [],
      };
      await writeStateJson(join(targetDir, "plugin.json"), manifest);
      const state = await this.readPluginState();
      state.enabled[pluginId] = true;
      await this.writePluginState(state);
      return { kind: "skill-pack", plugins: await this.listPlugins() };
    });
  }

  async createOrUpdateCliPlugin(input: CliPluginCreateInput): Promise<PluginManifest[]> {
    return this.serialize(async () => {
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

      const plugins = await this.listPlugins();
      const existing = plugins.find((plugin) => plugin.id === id);
      if (existing?.bundled) throw new Error("插件 ID 与内置插件冲突");
      if ((!requestedId && existing) || plugins.some((plugin) =>
        plugin.id !== id && plugin.name.trim().normalize("NFKC").toLowerCase() === nameKey
      )) throw new Error("该插件名称或 ID 已存在，请更换名称");

      const pluginsDir = join(this.configDir, "plugins");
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
        "---", `name: ${guideName}`, `description: ${description.replace(/\r?\n/g, " ")}`, "---", "",
        `# ${cleanName}（\`${cleanCmd}\`）`, "", instructions, "",
      ].join("\n");
      const digest = createHash("sha256").update(guideText).digest("hex").slice(0, 16);
      const guide = instructions ? `skills/${guideName}-${digest}` : null;
      const retainedSkills = (previous?.skills ?? []).filter((entry) => entry !== previousGuide);
      const manifest: RawPluginJson = {
        ...previous,
        id, name: cleanName, description,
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
      const workDir = existing ? targetDir : await mkdtemp(join(this.configDir, ".cli-install-"));
      try {
        if (guide) {
          const file = await resolveProjectPath(await realpath(workDir), join(guide, "SKILL.md"), true);
          await mkdir(dirname(file), { recursive: true });
          try {
            await writeFile(file, guideText, { flag: "wx" });
          } catch (error) {
            if (!isExistingFile(error) || await readFile(file, "utf8") !== guideText) throw error;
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
        if (!existing) await rm(workDir, { recursive: true, force: true });
      }

      const legacyGuide = `skills/${guideName}`;
      const ownedGuide = previousGuide === legacyGuide || (previousGuide?.startsWith(legacyGuide + "-") &&
        /^[a-f0-9]{16}$/.test(previousGuide.slice(legacyGuide.length + 1)));
      if (previous && previousGuide && ownedGuide && previousGuide !== guide) {
        // Only the generated guide file belongs to the editor; preserve other files in its directory.
        try {
          const old = await resolveProjectPath(await realpath(targetDir), join(previousGuide, "SKILL.md"), true);
          await rm(old, { force: true });
          await rmdir(dirname(old));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOTEMPTY" && code !== "ENOENT") console.warn("旧的 CLI 插件说明已停用，清理失败", error);
        }
      }
      return this.listPlugins();
    });
  }

  async deleteUserPlugin(id: string): Promise<PluginManifest[]> {
    return this.serialize(async () => {
      const plugins = await this.listPlugins();
      const target = plugins.find((p) => p.id === id);
      if (!target) return plugins;
      if (target.bundled) throw new Error("内置插件不能删除，仅支持关闭停用");
      const userPluginsRoot = resolve(join(this.configDir, "plugins"));
      const pluginDir = resolve(dirname(target.path));
      const rel = relative(userPluginsRoot, pluginDir);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) {
        throw new Error("目标插件路径超出用户插件目录范围");
      }
      await rm(pluginDir, { recursive: true, force: true });
      const state = await this.readPluginState();
      delete state.enabled[id];
      delete state.settings[id];
      await this.writePluginState(state);
      return this.listPlugins();
    });
  }

  listApiProfiles(): Promise<ApiProviderProfile[]> {
    return this.serialize(() => this.readApiProfiles());
  }

  private async readApiProfiles(preserveSecrets = false): Promise<ApiProviderProfile[]> {
    const parsed = await readJson<{ profiles?: ApiProviderProfile[] }>(this.apiProvidersPath);
    if (!Array.isArray(parsed?.profiles)) return [];
    const list = parsed.profiles
      .filter((p) => p && typeof p.id === "string" && typeof p.name === "string")
      .map((p): ApiProviderProfile => ({
        id: p.id,
        name: p.name,
        protocol: p.protocol === "anthropic" || p.protocol === "gemini" ? p.protocol : "openai-compatible",
        baseUrl: String(p.baseUrl ?? "").trim(),
        apiKey: String(p.apiKey ?? ""),
        defaultModel: String(p.defaultModel ?? "").trim(),
        models: Array.isArray(p.models) ? p.models.map((m) => String(m).trim()).filter(Boolean) : [],
        thoughtLevels: Array.isArray(p.thoughtLevels) ? p.thoughtLevels.map((t) => String(t).trim()).filter(Boolean) : undefined,
        enabled: p.enabled !== false,
        headers: p.headers && typeof p.headers === "object" ? p.headers : undefined,
      }));
    if (preserveSecrets) return list;
    const decoded = list.map((profile) => ({
      ...profile,
      apiKey: this.decryptSecret(profile.apiKey),
      headers: this.decryptRecord(profile.headers).decrypted,
    }));
    const hasPlaintext = list.some((profile) =>
      [profile.apiKey, ...Object.values(profile.headers ?? {})].some((value) => value && !String(value).startsWith(ENCRYPTED_PREFIX)));
    if (this.isKeychainEncryptionActive() && hasPlaintext) await this.saveApiProfiles(list).catch(() => {});
    return decoded;
  }

  private async saveApiProfiles(profiles: ApiProviderProfile[]): Promise<void> {
    const persisted = profiles.map((p) => ({
      ...p,
      apiKey: this.encryptSecret(p.apiKey),
      headers: this.encryptRecord(p.headers),
    }));
    await writeStateJson(this.apiProvidersPath, { profiles: persisted });
  }

  async upsertApiProfile(input: ApiProviderProfile): Promise<ApiProviderProfile[]> {
    return this.serialize(async () => {
      const cleanId =
        input.id
          .trim()
          .toLowerCase()
          .replace(/^api:/, "")
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "") || `api-${randomUUID().slice(0, 6)}`;
      const cleanName = input.name.trim() || cleanId;
      const cleanModels = Array.from(
        new Set(
          [
            ...(input.models ?? []).map((m) => m.trim()).filter(Boolean),
            ...(input.defaultModel?.trim() ? [input.defaultModel.trim()] : []),
          ]
        )
      );
      const defaultModel = input.defaultModel?.trim() || cleanModels[0] || "";
      const normalized: ApiProviderProfile = {
        id: cleanId,
        name: cleanName,
        protocol:
          input.protocol === "anthropic" || input.protocol === "gemini"
            ? input.protocol
            : "openai-compatible",
        baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
        apiKey: input.apiKey.trim(),
        defaultModel,
        models: cleanModels,
        thoughtLevels: input.thoughtLevels?.map((t) => t.trim()).filter(Boolean),
        enabled: input.enabled !== false,
        headers: input.headers,
      };
      const list = await this.readApiProfiles(true);
      const idx = list.findIndex((p) => p.id === cleanId);
      if (idx >= 0) {
        list[idx] = normalized;
      } else {
        list.push(normalized);
      }
      await this.saveApiProfiles(list);
      return this.readApiProfiles();
    });
  }

  async deleteApiProfile(id: string): Promise<ApiProviderProfile[]> {
    return this.serialize(async () => {
      const list = await this.readApiProfiles(true);
      await this.saveApiProfiles(list.filter((p) => p.id !== id));
      return this.readApiProfiles();
    });
  }

  async toggleApiProfile(id: string, enabled: boolean): Promise<ApiProviderProfile[]> {
    return this.serialize(async () => {
      const list = await this.readApiProfiles(true);
      const target = list.find((p) => p.id === id);
      if (target) target.enabled = enabled;
      await this.saveApiProfiles(list);
      return this.readApiProfiles();
    });
  }

  async listMarketplaceSources(): Promise<MarketplaceSourceConfig[]> {
    return this.serialize(() => this.readMarketplaceSources());
  }

  private async readMarketplaceSources(): Promise<MarketplaceSourceConfig[]> {
    const parsed = await readJson<{ sources?: MarketplaceSourceConfig[] }>(this.marketplacesPath);
    const saved = Array.isArray(parsed?.sources) ? parsed.sources : [];
    const byId = new Map<string, MarketplaceSourceConfig>();
    for (const base of DEFAULT_MARKETPLACE_SOURCES) {
      byId.set(base.id, { ...base });
    }
    for (const item of saved) {
      if (!item || typeof item.id !== "string") continue;
      const existing = byId.get(item.id);
      if (existing) {
        existing.enabled = item.enabled !== false;
      } else if (item.kind === "custom_json" && typeof item.url === "string" && item.url.trim()) {
        byId.set(item.id, {
          id: item.id,
          name: (item.name || "自定义市场").trim(),
          kind: "custom_json",
          url: item.url.trim(),
          enabled: item.enabled !== false,
          builtin: false,
        });
      }
    }
    return [...byId.values()];
  }

  async addMarketplaceSource(input: { name: string; url: string }): Promise<MarketplaceSourceConfig[]> {
    return this.serialize(async () => {
      const cleanUrl = input.url.trim();
      if (!cleanUrl) throw new Error("市场源地址不能为空");
      const list = await this.readMarketplaceSources();
      if (list.some((s) => s.url?.toLowerCase() === cleanUrl.toLowerCase())) {
        throw new Error("该市场源地址已存在");
      }
      const next: MarketplaceSourceConfig = {
        id: `custom:${randomUUID().slice(0, 8)}`,
        name: input.name.trim() || "自定义市场",
        kind: "custom_json",
        url: cleanUrl,
        enabled: true,
        builtin: false,
      };
      list.push(next);
      await writeStateJson(this.marketplacesPath, { sources: list });
      return list;
    });
  }

  async toggleMarketplaceSource(id: string, enabled: boolean): Promise<MarketplaceSourceConfig[]> {
    return this.serialize(async () => {
      const list = await this.readMarketplaceSources();
      for (const item of list) {
        if (item.id === id) item.enabled = enabled;
      }
      await writeStateJson(this.marketplacesPath, { sources: list });
      return list;
    });
  }

  async removeMarketplaceSource(id: string): Promise<MarketplaceSourceConfig[]> {
    return this.serialize(async () => {
      const list = await this.readMarketplaceSources();
      const target = list.find((s) => s.id === id);
      if (target?.builtin) throw new Error("内置官方市场源不可删除，仅支持关闭停用");
      const next = list.filter((s) => s.id !== id);
      await writeStateJson(this.marketplacesPath, { sources: next });
      return next;
    });
  }

  async dirExists(p: string): Promise<boolean> {
    try {
      return (await stat(p)).isDirectory();
    } catch {
      return false;
    }
  }
}
