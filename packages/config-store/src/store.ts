import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  ApiProviderProfile,
  LoomProfile,
  LoomRegistryState,
  McpServerConfig,
  PermissionPolicy,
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
      env?: Record<string, string>;
      enabled?: boolean;
    }
  >;
}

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
  skills?: string[];
  mcpServers?: unknown[];
}

function parseSkillFrontmatter(markdown: string, fallbackName: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return { name: fallbackName, description: "" };
  const body = match[1];
  const nameMatch = /^name:\s*(.+)$/m.exec(body);
  const descMatch = /^description:\s*(.+)$/m.exec(body);
  const clean = (s?: string) => (s ?? "").trim().replace(/^["']|["']$/g, "");
  return {
    name: clean(nameMatch?.[1]) || fallbackName,
    description: clean(descMatch?.[1]) || "",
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

export class ConfigStore {
  private readonly configDir: string;
  private readonly bundledPluginsDir: string;
  private readonly mcpFilePath: string;
  private readonly pluginStatePath: string;
  private readonly loomRegistryPath: string;
  private readonly permissionPolicyPath: string;
  private readonly apiProvidersPath: string;
  private readonly secretCodec?: SecretCodec;

  constructor(configDir: string, bundledPluginsDir: string, secretCodec?: SecretCodec) {
    this.configDir = configDir;
    this.bundledPluginsDir = bundledPluginsDir;
    this.secretCodec = secretCodec;
    this.mcpFilePath = join(configDir, "mcp.json");
    this.pluginStatePath = join(configDir, "plugins.state.json");
    this.loomRegistryPath = join(configDir, "looms.json");
    this.permissionPolicyPath = join(configDir, "permission-policy.json");
    this.apiProvidersPath = join(configDir, "api-providers.json");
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

  private async ensureDir(): Promise<void> {
    await mkdir(this.configDir, { recursive: true });
  }

  private async readMcpFile(): Promise<PersistedMcpFile> {
    try {
      const raw = await readFile(this.mcpFilePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedMcpFile;
      return { mcpServers: parsed.mcpServers ?? {} };
    } catch {
      return { mcpServers: {} };
    }
  }

  private async writeMcpFile(data: PersistedMcpFile): Promise<void> {
    await this.ensureDir();
    const encryptedServers: PersistedMcpFile["mcpServers"] = {};
    for (const [key, cfg] of Object.entries(data.mcpServers)) {
      encryptedServers[key] = {
        ...cfg,
        ...(cfg.env && Object.keys(cfg.env).length ? { env: this.encryptRecord(cfg.env) } : {}),
      };
    }
    await writeFile(this.mcpFilePath, JSON.stringify({ mcpServers: encryptedServers }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  private async readPluginState(): Promise<PersistedPluginState> {
    try {
      const raw = await readFile(this.pluginStatePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedPluginState;
      return { enabled: parsed.enabled ?? {}, settings: parsed.settings ?? {} };
    } catch {
      return { enabled: {}, settings: {} };
    }
  }

  private async writePluginState(state: PersistedPluginState): Promise<void> {
    await this.ensureDir();
    await writeFile(this.pluginStatePath, JSON.stringify(state, null, 2), "utf8");
  }

  async listMcpServers(): Promise<McpServerConfig[]> {
    const file = await this.readMcpFile();
    let needsMigration = false;
    const decryptedServers: PersistedMcpFile["mcpServers"] = {};
    const list = Object.entries(file.mcpServers).map(([id, cfg]) => {
      const { decrypted, hadPlaintext } = this.decryptRecord(cfg.env);
      if (hadPlaintext && this.isKeychainEncryptionActive()) needsMigration = true;
      decryptedServers[id] = { ...cfg, ...(decrypted ? { env: decrypted } : {}) };
      return {
        id,
        name: id,
        transport: cfg.transport ?? (cfg.url ? "http" : "stdio"),
        command: cfg.command,
        args: cfg.args ?? [],
        url: cfg.url,
        env: decrypted ?? {},
        enabled: cfg.enabled !== false,
        source: "user" as const,
      };
    });
    if (needsMigration) {
      await this.writeMcpFile({ mcpServers: decryptedServers }).catch(() => {});
    }
    return list;
  }

  async upsertMcpServer(server: Omit<McpServerConfig, "source">): Promise<McpServerConfig[]> {
    const file = await this.readMcpFile();
    const key = server.id.trim() || server.name.trim();
    if (!key) throw new Error("MCP Server 名称不能为空");
    file.mcpServers[key] = {
      transport: server.transport,
      ...(server.transport === "stdio"
        ? { command: server.command ?? "", args: server.args ?? [] }
        : { url: server.url ?? "" }),
      ...(server.env && Object.keys(server.env).length ? { env: server.env } : {}),
      enabled: server.enabled,
    };
    await this.writeMcpFile(file);
    return this.listMcpServers();
  }

  async deleteMcpServer(id: string): Promise<McpServerConfig[]> {
    const file = await this.readMcpFile();
    delete file.mcpServers[id];
    await this.writeMcpFile(file);
    return this.listMcpServers();
  }

  async toggleMcpServer(id: string, enabled: boolean): Promise<McpServerConfig[]> {
    const file = await this.readMcpFile();
    if (file.mcpServers[id]) {
      file.mcpServers[id].enabled = enabled;
      await this.writeMcpFile(file);
    }
    return this.listMcpServers();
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
        return {
          id: raw.id,
          name: raw.name,
          version: raw.version ?? "0.1.0",
          description: raw.description ?? "",
          bundled,
          enabled,
          category: raw.category ?? (bundled ? "workspace" : "external"),
          path: filePath,
          settings: mergedSettings,
          skillsCount: raw.skills?.length ?? 0,
          mcpServersCount: raw.mcpServers?.length ?? 0,
        };
      } catch {
        return null;
      }
    };

    const all = await Promise.all([
      ...bundledFiles.map((f) => loadOne(f, true)),
      ...userFiles.map((f) => loadOne(f, false)),
    ]);
    return all.filter((item): item is PluginManifest => item !== null);
  }

  async togglePlugin(id: string, enabled: boolean): Promise<PluginManifest[]> {
    const state = await this.readPluginState();
    state.enabled[id] = enabled;
    await this.writePluginState(state);
    return this.listPlugins();
  }

  async updatePluginSetting(id: string, key: string, value: string): Promise<PluginManifest[]> {
    const state = await this.readPluginState();
    state.settings[id] = { ...(state.settings[id] ?? {}), [key]: value };
    await this.writePluginState(state);
    return this.listPlugins();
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
    for (const plugin of plugins) {
      if (!plugin.enabled) continue;
      dirs.push({ dir: join(dirname(plugin.path), "skills"), scope: "plugin" });
    }
    const lists = await Promise.all(dirs.map(({ dir, scope }) => scanSkillsDir(dir, scope)));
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

  async getLoomRegistry(defaultDir = "~/Documents/VeloomLoom"): Promise<LoomRegistryState> {
    try {
      const raw = await readFile(this.loomRegistryPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<LoomRegistryState>;
      const looms = Array.isArray(parsed.looms) ? parsed.looms.filter((l) => l && l.id && l.dir) : [];
      if (looms.length > 0) {
        const activeLoomId =
          parsed.activeLoomId && looms.some((l) => l.id === parsed.activeLoomId)
            ? parsed.activeLoomId
            : looms[0].id;
        return { activeLoomId, looms };
      }
    } catch {
      // first-time migration from legacy single loomDir setting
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
    await this.ensureDir();
    await writeFile(this.loomRegistryPath, JSON.stringify(state, null, 2), "utf8");
  }

  async createLoomProfile(input: { name: string; description?: string; dir: string }): Promise<{
    profile: LoomProfile;
    registry: LoomRegistryState;
  }> {
    const trimmedName = input.name.trim();
    if (!trimmedName) throw new Error("脉络名称不能为空");
    const state = await this.getLoomRegistry();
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
    await this.updatePluginSetting("veloom.context-loom", "loomDir", profile.dir);
    return { profile, registry: next };
  }

  async selectActiveLoom(loomId: string): Promise<LoomRegistryState> {
    const state = await this.getLoomRegistry();
    const target = state.looms.find((l) => l.id === loomId);
    if (!target) throw new Error("目标脉络不存在");
    const next: LoomRegistryState = { ...state, activeLoomId: target.id };
    await this.writeLoomRegistry(next);
    await this.updatePluginSetting("veloom.context-loom", "loomDir", target.dir);
    return next;
  }

  async updateLoomProfile(
    loomId: string,
    patch: Partial<Pick<LoomProfile, "name" | "description" | "dir">>
  ): Promise<LoomRegistryState> {
    const state = await this.getLoomRegistry();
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
      await this.updatePluginSetting("veloom.context-loom", "loomDir", active.dir);
    }
    return next;
  }

  async removeLoomProfile(loomId: string): Promise<LoomRegistryState> {
    const state = await this.getLoomRegistry();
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
      await this.updatePluginSetting("veloom.context-loom", "loomDir", active.dir);
    }
    return next;
  }

  async getPermissionPolicy(): Promise<PermissionPolicy> {
    try {
      const raw = await readFile(this.permissionPolicyPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PermissionPolicy>;
      return {
        autoApproveProjectReads: parsed.autoApproveProjectReads !== false,
        rememberSessionApprovals: parsed.rememberSessionApprovals !== false,
      };
    } catch {
      return {
        autoApproveProjectReads: true,
        rememberSessionApprovals: true,
      };
    }
  }

  async setPermissionPolicy(policy: PermissionPolicy): Promise<PermissionPolicy> {
    const clean: PermissionPolicy = {
      autoApproveProjectReads: Boolean(policy.autoApproveProjectReads),
      rememberSessionApprovals: Boolean(policy.rememberSessionApprovals),
    };
    await this.ensureDir();
    await writeFile(this.permissionPolicyPath, JSON.stringify(clean, null, 2), "utf8");
    return clean;
  }

  async importPluginFromDir(sourceDir: string): Promise<PluginManifest[]> {
    const manifestPath = join(sourceDir, "plugin.json");
    const rawText = await readFile(manifestPath, "utf8").catch(() => {
      throw new Error("所选文件夹根目录未找到标准 plugin.json 清单文件");
    });
    const parsed = JSON.parse(rawText) as Partial<RawPluginJson>;
    if (!parsed.id || !parsed.name) {
      throw new Error("plugin.json 缺少必填的 id 或 name 字段");
    }
    const safeDirName = parsed.id.replace(/[^a-zA-Z0-9._-]+/g, "-");
    const targetDir = join(this.configDir, "plugins", safeDirName);
    await mkdir(dirname(targetDir), { recursive: true });
    await cp(sourceDir, targetDir, { recursive: true, force: true });
    return this.togglePlugin(parsed.id, true);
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

  async listApiProfiles(): Promise<ApiProviderProfile[]> {
    try {
      const raw = await readFile(this.apiProvidersPath, "utf8");
      const parsed = JSON.parse(raw) as { profiles?: ApiProviderProfile[] };
      if (!Array.isArray(parsed.profiles)) return [];
      let needsMigration = false;
      const list = parsed.profiles
        .filter((p) => p && typeof p.id === "string" && typeof p.name === "string")
        .map((p) => {
          const rawKey = String(p.apiKey ?? "");
          if (rawKey && !rawKey.startsWith(ENCRYPTED_PREFIX) && this.isKeychainEncryptionActive()) {
            needsMigration = true;
          }
          const { decrypted: headers, hadPlaintext } = this.decryptRecord(
            p.headers && typeof p.headers === "object" ? p.headers : undefined
          );
          if (hadPlaintext && this.isKeychainEncryptionActive()) needsMigration = true;
          return {
            id: p.id,
            name: p.name,
            protocol:
              p.protocol === "anthropic" || p.protocol === "gemini" ? p.protocol : "openai-compatible",
            baseUrl: String(p.baseUrl ?? "").trim(),
            apiKey: this.decryptSecret(rawKey),
            defaultModel: String(p.defaultModel ?? "").trim(),
            models: Array.isArray(p.models)
              ? p.models.map((m) => String(m).trim()).filter(Boolean)
              : [],
            thoughtLevels: Array.isArray(p.thoughtLevels)
              ? p.thoughtLevels.map((t) => String(t).trim()).filter(Boolean)
              : undefined,
            enabled: p.enabled !== false,
            headers,
          } satisfies ApiProviderProfile;
        });
      if (needsMigration) {
        await this.saveApiProfiles(list).catch(() => {});
      }
      return list;
    } catch {
      return [];
    }
  }

  private async saveApiProfiles(profiles: ApiProviderProfile[]): Promise<ApiProviderProfile[]> {
    await this.ensureDir();
    const persisted = profiles.map((p) => ({
      ...p,
      apiKey: this.encryptSecret(p.apiKey),
      headers: this.encryptRecord(p.headers),
    }));
    await writeFile(this.apiProvidersPath, JSON.stringify({ profiles: persisted }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    return profiles;
  }

  async upsertApiProfile(input: ApiProviderProfile): Promise<ApiProviderProfile[]> {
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
    const list = await this.listApiProfiles();
    const idx = list.findIndex((p) => p.id === cleanId);
    if (idx >= 0) {
      list[idx] = normalized;
    } else {
      list.push(normalized);
    }
    return this.saveApiProfiles(list);
  }

  async deleteApiProfile(id: string): Promise<ApiProviderProfile[]> {
    const list = await this.listApiProfiles();
    return this.saveApiProfiles(list.filter((p) => p.id !== id));
  }

  async toggleApiProfile(id: string, enabled: boolean): Promise<ApiProviderProfile[]> {
    const list = await this.listApiProfiles();
    const target = list.find((p) => p.id === id);
    if (target) target.enabled = enabled;
    return this.saveApiProfiles(list);
  }

  async dirExists(p: string): Promise<boolean> {
    try {
      return (await stat(p)).isDirectory();
    } catch {
      return false;
    }
  }
}
