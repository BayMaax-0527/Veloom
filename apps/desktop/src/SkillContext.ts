import { extname } from "node:path";
import type { ConfigStore } from "@veloom/config-store";
import { isPluginCompatibleWithEngine, type PluginManifest, type SkillInfo } from "@veloom/shared";
import { SKILL_SHARD_NAME } from "@veloom/shared/PersonalSkillShards.js";
import { readEditableText } from "@veloom/shared/ProjectFiles.js";
import { parseReplicationCommand } from "@veloom/shared/Replication.js";
import type { SessionGoalState } from "@veloom/shared/Types.js";
import { replicationPrompt, resolveReplication } from "./ReplicationPrompt.js";

export type SkillShardStore = Pick<ConfigStore, "readPersonalSkillShard">;

function shardIndex(skill: SkillInfo) {
  if (!skill.shards?.length) return "";
  const index = skill.shards.map(({ name, title, sizeBytes }) => ({ name, title, sizeBytes }));
  return [
    "分片目录（按需读取）。调用 veloom_read_skill，name 传技能名称，shard 传目录中的标识，不含扩展名。",
    JSON.stringify(index),
  ].join("\n");
}

export async function readSkillInstructions(
  skills: readonly SkillInfo[],
  name: string,
  options: { store?: SkillShardStore; selectedSkillId?: string; shard?: unknown } = {}
): Promise<string> {
  const requested = name.trim().toLowerCase();
  const matches = skills.filter((entry) => entry.name.toLowerCase() === requested);
  const { selectedSkillId, shard, store } = options;
  const skill =
    (selectedSkillId && matches.find((s) => s.managedPersonalId === selectedSkillId)) || matches[0];
  if (!skill || skill.enabled === false || skill.externallyModified || skill.pendingRestoreApproval)
    throw new Error(`未找到已启用的技能「${name}」`);
  if (shard !== undefined) {
    if (typeof shard !== "string" || !SKILL_SHARD_NAME.test(shard))
      throw new Error("请使用分片目录中的标识，不带扩展名或路径。");
    if (!skill.managedPersonalId || !skill.shards?.some((s) => s.name === shard))
      throw new Error("此技能没有该分片。");
    if (!store) throw new Error("当前会话无法读取技能分片。");
    return store.readPersonalSkillShard(skill.managedPersonalId, shard);
  }
  return [(await readEditableText(skill.path)).content, shardIndex(skill)].filter(Boolean).join("\n\n");
}

export async function loadSkillContext(
  store: Pick<ConfigStore, "listSkills" | "listPlugins">,
  projectRoot: string,
  text: string,
  options: {
    providerId?: string;
    allowCommands: boolean;
    allowExternalMcp?: boolean;
    allowLoom?: boolean;
    native?: boolean;
    hasReadSkillTool?: boolean;
    attachmentPaths?: readonly string[];
    continuation?: SessionGoalState["replication"];
    selectedSkillId?: string;
  }
): Promise<{
  skills: SkillInfo[];
  cli: PluginManifest[];
  prompt: string | null;
  catalogPrompt: string | null;
  selectedSkillPrompt: string | null;
  replication?: SessionGoalState["replication"];
}> {
  const [available, plugins] = await Promise.all([
    store.listSkills(projectRoot, options.providerId),
    store.listPlugins(),
  ]);
  const scopeOrder = { project: 0, plugin: 1, global: 2 };
  const unavailable = new Set<string>();
  for (const plugin of plugins) {
    const needsCli = Boolean(plugin.cli?.command);
    const needsMcp = plugin.mcpServersCount > 0;
    const usable =
      (!needsCli && !needsMcp) ||
      (needsCli && options.allowCommands) ||
      (needsMcp && options.allowExternalMcp !== false);
    if (!plugin.enabled || !isPluginCompatibleWithEngine(plugin.engineScope, options.providerId) || !usable)
      for (const skill of plugin.skills ?? []) unavailable.add(skill.path);
  }
  const selectedName = /^\s*\/([^\s/]+)/u.exec(text)?.[1];
  const explicitSkill =
    selectedName &&
    available.some(
      (skill) => !unavailable.has(skill.path) && skill.name.toLowerCase() === selectedName.toLowerCase()
    );
  const replication = resolveReplication(
    text,
    available,
    explicitSkill ? undefined : options.continuation,
    options.selectedSkillId
  );
  const seen = new Set<string>();
  const skills = [...available]
    .sort((a, b) => scopeOrder[a.scope] - scopeOrder[b.scope])
    .filter((skill) => {
      const name = skill.name.toLowerCase();
      if (replication?.skill && name === replication.skill.name.toLowerCase() && skill !== replication.skill)
        return false;
      if (unavailable.has(skill.path) || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
  const cli = options.allowCommands
    ? plugins.filter(
        (plugin) =>
          plugin.enabled &&
          isPluginCompatibleWithEngine(plugin.engineScope, options.providerId) &&
          plugin.cli?.command
      )
    : [];
  if (!skills.length && !cli.length && !replication) {
    return { skills, cli, prompt: null, catalogPrompt: null, selectedSkillPrompt: null };
  }
  const lines = ["<veloom_active_skills>"];
  for (const plugin of cli)
    lines.push(`CLI · ${plugin.name} (${plugin.cli!.command}) · ${plugin.description}`);
  let selectedSkillPrompt: string | null = null;
  if (skills.length) {
    lines.push(
      options.native
        ? options.hasReadSkillTool
          ? "优先调用工作台 MCP 工具 veloom_read_skill 按名称读取下列已启用技能的总纲和目录，按需指定 shard 读取分片（免跨目录路径审批）；若不可用再按所列路径读取。"
          : "下列已启用技能可按所列路径读取规则。"
        : "使用 veloom_read_skill 按名称读取总纲和目录，按需指定 shard 读取分片。当用户明确要求将当前做法整理保存为个人技能时，可调用 veloom_save_personal_skill 提交去敏草稿供用户审阅确认（切勿未经用户要求主动调用）。"
    );
    const attachedExts = new Set(
      (options.attachmentPaths ?? []).map((p) => extname(p).toLowerCase().replace(/^\./, "")).filter(Boolean)
    );
    const matchedSkills =
      attachedExts.size > 0
        ? skills.filter((skill) => {
            const hay = `${skill.name} ${skill.description}`.toLowerCase();
            return Array.from(attachedExts).some((ext) => hay.includes(ext));
          })
        : [];
    if (matchedSkills.length > 0) {
      lines.push(
        `当前附件扩展名（${Array.from(attachedExts).join(", ")}）相关技能：${matchedSkills
          .map((s) => s.name)
          .slice(0, 5)
          .join("、")}`
      );
    }
    for (const skill of skills)
      lines.push(`- ${skill.name} · ${skill.description}${options.native ? ` · ${skill.path}` : ""}`);
    const selected = replication
      ? replication.skill
      : selectedName && skills.find((skill) => skill.name.toLowerCase() === selectedName.toLowerCase());
    if (selected) {
      const continuing = replication?.skill && !parseReplicationCommand(text);
      const instructions = continuing
        ? [
            "接续已选技能，沿用已核对的进度。需要总纲时用 veloom_read_skill 按名称读取。",
            shardIndex(selected),
          ]
            .filter(Boolean)
            .join("\n")
        : await readSkillInstructions(skills, selected.name, {
            selectedSkillId: replication?.binding.skillId,
          });
      selectedSkillPrompt = [
        `<veloom_selected_skill name="${selected.name}">`,
        instructions,
        "</veloom_selected_skill>",
      ].join("\n");
    }
  }
  lines.push("</veloom_active_skills>");
  if (replication)
    selectedSkillPrompt = [replicationPrompt(replication.binding), selectedSkillPrompt]
      .filter(Boolean)
      .join("\n");
  const catalogPrompt = lines.join("\n");
  const prompt = selectedSkillPrompt ? `${catalogPrompt}\n\n${selectedSkillPrompt}` : catalogPrompt;
  return {
    skills,
    cli,
    prompt,
    catalogPrompt,
    selectedSkillPrompt,
    ...(replication ? { replication: replication.binding } : {}),
  };
}
