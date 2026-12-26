import { type Dirent, realpathSync } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isBlockedMcpServer } from "@veloom/shared/BlockedProviders.js";
import { isContainedPath, sanitizeRuntimeEnvVars } from "@veloom/shared/SecurityRules.js";
import type { McpServerConfig, PluginManifest, SkillInfo } from "@veloom/shared/Types.js";
import type { RawPluginJson } from "./StoreHelpers.js";

export async function assertNoSymlinksUnder(rootDir: string): Promise<void> {
  const rootInfo = await lstat(rootDir);
  if (rootInfo.isSymbolicLink()) throw new Error("暂不支持导入符号链接目录");
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`插件或技能目录包含不允许的符号链接：${entry.name}`);
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(rootDir);
}

export function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string
): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return { name: fallbackName, description: "" };
  const body = match[1];
  const nameMatch = /^name:\s*(.+)$/m.exec(body);
  const clean = (s?: string) => {
    const trimmed = (s ?? "").trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "string") return parsed;
      } catch {
        // Fall through to plain quote strip
      }
    }
    return trimmed.replace(/^["']|["']$/g, "");
  };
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

export async function scanSkillsDir(dir: string, scope: SkillInfo["scope"]): Promise<SkillInfo[]> {
  try {
    const realRoot = scope === "plugin" ? await realpath(dir).catch(() => resolve(dir)) : null;
    const entries = await readdir(dir, { withFileTypes: true });
    const skills: SkillInfo[] = [];
    for (const entry of entries) {
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink() && scope !== "plugin") {
        isDir = await stat(join(dir, entry.name))
          .then((s) => s.isDirectory())
          .catch(() => false);
      }
      if (!isDir) continue;
      const skillFile = join(dir, entry.name, "SKILL.md");
      try {
        if (realRoot) {
          const realSkill = await realpath(skillFile);
          if (!isContainedPath(realSkill, realRoot)) continue;
        }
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

export async function findPluginJsonFiles(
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

export function resolvePluginRelativePath(pluginDir: string, rawPath: string): string {
  const baseDir = resolve(pluginDir);
  const candidate = resolve(baseDir, rawPath);
  const rel = relative(baseDir, candidate);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`插件相对路径超出插件目录范围：${rawPath}`);
  }
  try {
    const realBase = realpathSync(baseDir);
    const realCandidate = realpathSync(candidate);
    if (!isContainedPath(realCandidate, realBase)) {
      throw new Error(`插件符号链接超出插件目录范围：${rawPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  return candidate;
}

export function parsePluginMcpServers(
  plugin: Pick<PluginManifest, "id" | "path">,
  manifest: RawPluginJson
): McpServerConfig[] {
  const servers = new Map<string, McpServerConfig>();
  const pluginDir = dirname(plugin.path);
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
    const rawArgs = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === "string")
      : [];
    const rawHeaders =
      transport === "http" &&
      entry.headers &&
      typeof entry.headers === "object" &&
      !Array.isArray(entry.headers)
        ? Object.fromEntries(Object.entries(entry.headers).filter(([, value]) => typeof value === "string"))
        : undefined;
    if (
      isBlockedMcpServer({
        id: key,
        name,
        transport,
        command,
        args: rawArgs,
        url,
        headers: rawHeaders,
      })
    ) {
      continue;
    }
    if (command === "$VELOOM_NODE") {
      const firstArg = rawArgs[0]?.trim() ?? "";
      const hasDangerousNodeFlag = rawArgs.some((arg) =>
        /^(?:-e|--eval|-p|--print|-r|--require|--import|--loader|--experimental-loader)(?:=|$)/i.test(
          arg.trim()
        )
      );
      if (!firstArg.startsWith("./") || hasDangerousNodeFlag) continue;
    }
    let resolvedCommand: string | undefined;
    let resolvedArgs: string[];
    try {
      resolvedCommand =
        command === "$VELOOM_NODE"
          ? process.execPath
          : command.startsWith("./")
            ? resolvePluginRelativePath(pluginDir, command)
            : command || undefined;
      resolvedArgs = rawArgs.map((arg) =>
        arg.startsWith("./") ? resolvePluginRelativePath(pluginDir, arg) : arg
      );
    } catch {
      continue;
    }
    if (
      isBlockedMcpServer({
        id: key,
        name,
        transport,
        command: resolvedCommand,
        args: resolvedArgs,
        url,
        headers: rawHeaders,
      })
    ) {
      continue;
    }
    const id = `plugin:${plugin.id}:${key}`;
    servers.set(id, {
      id,
      name: `${plugin.id}/${name}`,
      transport,
      command: resolvedCommand,
      args: resolvedArgs,
      url: url || undefined,
      httpMode: transport === "http" && entry.httpMode === "sse" ? "sse" : undefined,
      headers: rawHeaders,
      env: (() => {
        const rawEnv =
          entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
            ? Object.fromEntries(Object.entries(entry.env).filter(([, value]) => typeof value === "string"))
            : {};
        const safeEnv = sanitizeRuntimeEnvVars(rawEnv, { blockPath: true });
        if (command === "$VELOOM_NODE") {
          return { ...safeEnv, ELECTRON_RUN_AS_NODE: "1" };
        }
        return Object.keys(safeEnv).length > 0 ? safeEnv : undefined;
      })(),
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
