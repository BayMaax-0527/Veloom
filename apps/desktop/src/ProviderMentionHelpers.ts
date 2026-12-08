import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  ProviderId,
  ProviderMentionPluginItem,
  ProviderMentionRuleItem,
} from "../../../packages/shared/src/Types.js";

const RULE_FILE_EXT_RE = /\.(md|mdc|rules|txt)$/i;
const MAX_RULES_PER_DIR = 30;

export function findProviderRule(
  rules: ProviderMentionRuleItem[],
  filePath: string,
  selectedId?: string
): ProviderMentionRuleItem | undefined {
  const absolutePath = resolve(filePath);
  return rules.find((rule) => rule.path === absolutePath && (selectedId === undefined || rule.id === selectedId));
}

export function normalizePluginDedupKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^(agy|antigravity|codex|claude|gemini|veloom|mcp|plugin):/i, "")
    .replace(/@[^/]+$/, "")
    .replace(/[-_\s]+(plugin|mcp|server|extension)$/i, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
  return cleaned || raw.trim().toLowerCase();
}

export type MentionPluginCandidate = ProviderMentionPluginItem & { registrationKey?: string };

export function dedupeMentionPlugins(items: MentionPluginCandidate[]): ProviderMentionPluginItem[] {
  const merged = new Map<string, ProviderMentionPluginItem>();
  const legacyAliases = new Map<string, string>();
  for (const { registrationKey, ...item } of items) {
    let key = registrationKey || (item.targetId && `target:${item.targetId}`);
    if (!key) {
      // Unregistered native descriptions can have different source labels and no shared ID.
      const aliases = [item.name, item.displayName].map(normalizePluginDedupKey).filter(Boolean);
      if (!aliases.length) continue;
      key = aliases.map((alias) => legacyAliases.get(alias)).find(Boolean) || `name:${aliases[0]}`;
      for (const alias of aliases) legacyAliases.set(alias, key);
    }
    const previous = merged.get(key);
    const skills = [...new Set([...(previous?.skillNames ?? []), ...(item.skillNames ?? [])])];
    const keepDescription = previous?.description && (
      previous.description.length >= item.description.length || previous.description.includes("（")
    );
    merged.set(key, {
      ...(previous ?? item),
      description: keepDescription ? previous.description : item.description,
      capabilities: [...new Set([...(previous?.capabilities ?? []), ...item.capabilities])],
      skillNames: skills.length ? skills : undefined,
    });
  }
  return [...merged.values()];
}

function formatHomeRelative(filePath: string, home: string): string {
  const abs = resolve(filePath);
  const absHome = resolve(home);
  if (abs.startsWith(`${absHome}${sep}`)) {
    return `~/${abs.slice(absHome.length + 1).replaceAll("\\", "/")}`;
  }
  return abs.replaceAll("\\", "/");
}

async function collectRuleFilesFromDir(
  dirPath: string,
  scope: "workspace" | "provider",
  sourceLabel: string,
  baseRoot: string,
  home: string,
  seen: Set<string>,
  out: ProviderMentionRuleItem[]
): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  let added = 0;
  for (const entry of entries) {
    if (added >= MAX_RULES_PER_DIR) break;
    if (entry.name.startsWith(".")) continue;
    const fullPath = join(dirPath, entry.name);
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!RULE_FILE_EXT_RE.test(entry.name)) continue;
    if (await maybePushRuleFile(fullPath, scope, sourceLabel, baseRoot, home, seen, out)) added += 1;
  }
}

async function maybePushRuleFile(
  filePath: string,
  scope: "workspace" | "provider",
  sourceLabel: string,
  baseRoot: string,
  home: string,
  seen: Set<string>,
  out: ProviderMentionRuleItem[]
): Promise<boolean> {
  const canon = await realpath(filePath).catch(() => null);
  const allowedRoot = await realpath(baseRoot).catch(() => null);
  if (!canon || !allowedRoot) return false;
  const relativeTarget = relative(allowedRoot, canon);
  if (relativeTarget === ".." || relativeTarget.startsWith(`..${sep}`) || isAbsolute(relativeTarget)) return false;
  if (seen.has(canon)) return false;
  const info = await stat(canon).catch(() => null);
  if (!info?.isFile() || !info.size) return false;
  seen.add(canon);
  const rel =
    scope === "workspace"
      ? relative(baseRoot, filePath).replaceAll("\\", "/")
      : formatHomeRelative(filePath, home);
  out.push({
    id: `rule:${canon}`,
    name: basename(filePath),
    path: resolve(filePath),
    relativePath: rel,
    scope,
    sourceLabel,
  });
  return true;
}

function getProviderGlobalRuleSpecs(
  providerId: ProviderId,
  home: string
): { label: string; root: string; files: string[]; dirs: string[] } {
  if (providerId === "antigravity") {
    return {
      label: "Antigravity 全局规则",
      root: join(home, ".gemini"),
      files: [join(home, ".gemini", "GEMINI.md"), join(home, ".gemini", "AGENTS.md")],
      dirs: [
        join(home, ".gemini", "rules"),
        join(home, ".gemini", "antigravity", "rules"),
        join(home, ".gemini", "antigravity-cli", "rules"),
      ],
    };
  }
  if (providerId === "codex") {
    return {
      label: "Codex 全局规则",
      root: join(home, ".codex"),
      files: [join(home, ".codex", "AGENTS.md"), join(home, ".codex", "AGENTS.override.md")],
      dirs: [join(home, ".codex", "rules")],
    };
  }
  if (providerId === "claude") {
    return {
      label: "Claude 全局规则",
      root: join(home, ".claude"),
      files: [join(home, ".claude", "CLAUDE.md")],
      dirs: [join(home, ".claude", "rules")],
    };
  }
  if (providerId === "qwen") {
    return {
      label: "Qwen 全局规则",
      root: join(home, ".qwen"),
      files: [join(home, ".qwen", "QWEN.md"), join(home, ".qwen", "AGENTS.md")],
      dirs: [join(home, ".qwen", "rules")],
    };
  }
  if (providerId === "kimi") {
    return {
      label: "Kimi 全局规则",
      root: join(home, ".kimi"),
      files: [join(home, ".kimi", "AGENTS.md")],
      dirs: [join(home, ".kimi", "rules")],
    };
  }
  if (providerId === "copilot") {
    return {
      label: "Copilot 全局规则",
      root: join(home, ".copilot"),
      files: [join(home, ".copilot", "copilot-instructions.md")],
      dirs: [],
    };
  }
  return {
    label: "全局规则",
    root: join(home, ".agents"),
    files: [join(home, ".agents", "AGENTS.md")],
    dirs: [join(home, ".agents", "rules")],
  };
}

export async function scanAntigravityPluginsFallback(
  home = homedir()
): Promise<ProviderMentionPluginItem[]> {
  const pluginsRoot = join(home, ".gemini", "config", "plugins");
  const entries = await readdir(pluginsRoot, { withFileTypes: true }).catch(() => []);
  const out: ProviderMentionPluginItem[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(pluginsRoot, entry.name);
    let manifest: Record<string, unknown> | null = null;
    try {
      const raw = await readFile(join(dir, "plugin.json"), "utf8");
      manifest = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const name = typeof manifest?.name === "string" && manifest.name.trim() ? manifest.name.trim() : entry.name;
    const displayName =
      typeof manifest?.displayName === "string" && manifest.displayName.trim()
        ? manifest.displayName.trim()
        : name;
    const description =
      typeof manifest?.description === "string" && manifest.description.trim()
        ? manifest.description.trim()
        : `${displayName}（Antigravity 插件）`;
    const skillDirs = await readdir(join(dir, "skills"), { withFileTypes: true }).catch(() => []);
    const skillNames = skillDirs
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name);
    out.push({
      id: `plugin:agy:${name}`,
      name,
      displayName,
      description,
      sourceLabel: "Antigravity 本机已装",
      capabilities: skillNames.length > 0 ? ["skill"] : ["mcp"],
      skillNames: skillNames.length > 0 ? skillNames : undefined,
      targetId: `agy:${name}`,
    });
  }
  return out;
}

export async function collectProviderRules(
  providerId: ProviderId,
  projectRoot?: string | null,
  home = homedir()
): Promise<ProviderMentionRuleItem[]> {
  const seen = new Set<string>();
  const rules: ProviderMentionRuleItem[] = [];

  if (projectRoot?.trim()) {
    const root = resolve(projectRoot);
    const workspaceRootFiles = [
      join(root, "AGENTS.md"),
      join(root, "CLAUDE.md"),
      join(root, "GEMINI.md"),
      join(root, ".cursorrules"),
      join(root, ".github", "copilot-instructions.md"),
    ];
    for (const filePath of workspaceRootFiles) {
      await maybePushRuleFile(filePath, "workspace", "工作区规则", root, home, seen, rules);
    }
    const workspaceRuleDirs = [
      join(root, ".veloom", "rules"),
      join(root, ".agents", "rules"),
      join(root, ".gemini", "rules"),
      join(root, ".claude", "rules"),
      join(root, ".cursor", "rules"),
    ];
    for (const dirPath of workspaceRuleDirs) {
      await collectRuleFilesFromDir(dirPath, "workspace", "工作区规则", root, home, seen, rules);
    }
  }

  const globalSpec = getProviderGlobalRuleSpecs(providerId, home);
  for (const filePath of globalSpec.files) {
    await maybePushRuleFile(filePath, "provider", globalSpec.label, globalSpec.root, home, seen, rules);
  }
  for (const dirPath of globalSpec.dirs) {
    await collectRuleFilesFromDir(dirPath, "provider", globalSpec.label, globalSpec.root, home, seen, rules);
  }

  return rules;
}
