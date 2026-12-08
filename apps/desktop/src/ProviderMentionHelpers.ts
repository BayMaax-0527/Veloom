import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import type {
  ProviderId,
  ProviderMentionPluginItem,
  ProviderMentionRuleItem,
} from "../../../packages/shared/src/Types.js";

const RULE_FILE_EXT_RE = /\.(md|mdc|rules|txt)$/i;
const MAX_RULES_PER_DIR = 30;

export function getAllowedGlobalRuleRoots(home = homedir()): string[] {
  return [
    join(home, ".gemini"),
    join(home, ".codex"),
    join(home, ".claude"),
    join(home, ".qwen"),
    join(home, ".kimi"),
    join(home, ".copilot"),
    join(home, ".agents"),
    join(home, ".veloom"),
  ].map((dir) => resolve(dir));
}

export function isAllowedRuleFilePath(
  filePath: string,
  projectRoot?: string | null,
  extraRoots: string[] = [],
  home = homedir()
): boolean {
  const abs = resolve(filePath);
  const roots = [...getAllowedGlobalRuleRoots(home), ...extraRoots.map((r) => resolve(r))];
  if (projectRoot?.trim()) {
    roots.unshift(resolve(projectRoot));
  }
  return roots.some((root) => abs === root || abs.startsWith(`${root}${sep}`));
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

export function dedupeMentionPlugins(items: ProviderMentionPluginItem[]): ProviderMentionPluginItem[] {
  const byKey = new Map<string, ProviderMentionPluginItem>();
  const aliasToPrimary = new Map<string, string>();

  for (const item of items) {
    const keys = [
      normalizePluginDedupKey(item.name),
      normalizePluginDedupKey(item.displayName),
      item.targetId ? normalizePluginDedupKey(item.targetId) : "",
    ].filter(Boolean);
    if (keys.length === 0) continue;

    let existingKey: string | undefined;
    for (const k of keys) {
      const mapped = aliasToPrimary.get(k);
      if (mapped && byKey.has(mapped)) {
        existingKey = mapped;
        break;
      }
      if (byKey.has(k)) {
        existingKey = k;
        break;
      }
    }

    if (existingKey) {
      const prev = byKey.get(existingKey)!;
      const mergedSkills = Array.from(new Set([...(prev.skillNames ?? []), ...(item.skillNames ?? [])]));
      const mergedCaps = Array.from(new Set([...prev.capabilities, ...item.capabilities]));
      const preferNewDesc =
        item.description.length > prev.description.length && !prev.description.includes("（");
      byKey.set(existingKey, {
        ...prev,
        description: preferNewDesc ? item.description : prev.description || item.description,
        capabilities: mergedCaps,
        skillNames: mergedSkills.length > 0 ? mergedSkills : undefined,
      });
      for (const k of keys) aliasToPrimary.set(k, existingKey);
      continue;
    }

    const primary = keys[0];
    byKey.set(primary, {
      ...item,
      capabilities: Array.from(new Set(item.capabilities)),
      skillNames: item.skillNames?.length ? Array.from(new Set(item.skillNames)) : undefined,
    });
    for (const k of keys) aliasToPrimary.set(k, primary);
  }

  return Array.from(byKey.values());
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function canonicalFileKey(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return resolve(filePath);
  }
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
    if (!(await isRegularFile(fullPath))) continue;
    const canon = await canonicalFileKey(fullPath);
    if (seen.has(canon)) continue;
    seen.add(canon);
    const rel =
      scope === "workspace"
        ? relative(baseRoot, fullPath).replaceAll("\\", "/")
        : formatHomeRelative(fullPath, home);
    out.push({
      id: `rule:${canon}`,
      name: entry.name,
      path: resolve(fullPath),
      relativePath: rel,
      scope,
      sourceLabel,
    });
    added += 1;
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
): Promise<void> {
  if (!(await isRegularFile(filePath))) return;
  const canon = await canonicalFileKey(filePath);
  if (seen.has(canon)) return;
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
}

function getProviderGlobalRuleSpecs(
  providerId: ProviderId,
  home: string
): { label: string; files: string[]; dirs: string[] } {
  if (providerId === "antigravity") {
    return {
      label: "Antigravity 全局规则",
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
      files: [join(home, ".codex", "AGENTS.md"), join(home, ".codex", "AGENTS.override.md")],
      dirs: [join(home, ".codex", "rules")],
    };
  }
  if (providerId === "claude") {
    return {
      label: "Claude 全局规则",
      files: [join(home, ".claude", "CLAUDE.md")],
      dirs: [join(home, ".claude", "rules")],
    };
  }
  if (providerId === "qwen") {
    return {
      label: "Qwen 全局规则",
      files: [join(home, ".qwen", "QWEN.md"), join(home, ".qwen", "AGENTS.md")],
      dirs: [join(home, ".qwen", "rules")],
    };
  }
  if (providerId === "kimi") {
    return {
      label: "Kimi 全局规则",
      files: [join(home, ".kimi", "AGENTS.md")],
      dirs: [join(home, ".kimi", "rules")],
    };
  }
  if (providerId === "copilot") {
    return {
      label: "Copilot 全局规则",
      files: [join(home, ".copilot", "copilot-instructions.md")],
      dirs: [],
    };
  }
  return {
    label: "全局规则",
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
    await maybePushRuleFile(filePath, "provider", globalSpec.label, home, home, seen, rules);
  }
  for (const dirPath of globalSpec.dirs) {
    await collectRuleFilesFromDir(dirPath, "provider", globalSpec.label, home, home, seen, rules);
  }

  return rules;
}
