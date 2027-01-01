import { extname } from "node:path";
import type { ConfigStore } from "@veloom/config-store";
import { isPluginCompatibleWithEngine, type PluginManifest, type SkillInfo } from "@veloom/shared";
import { SKILL_SHARD_NAME } from "@veloom/shared/PersonalSkillShards.js";
import { parseMultiSelectSetting } from "@veloom/shared/PluginMarketplaceTypes.js";
import { readEditableText } from "@veloom/shared/ProjectFiles.js";
import { parseReplicationCommand } from "@veloom/shared/Replication.js";
import type { SessionGoalState } from "@veloom/shared/Types.js";
import { replicationPrompt, resolveReplication } from "./ReplicationPrompt.js";

export type SkillShardStore = Pick<ConfigStore, "readPersonalSkillShard">;

function shardIndex(skill: SkillInfo) {
  if (!skill.shards?.length) return "";
  const index = skill.shards.map(({ name, title, sizeBytes }) => ({ name, title, sizeBytes }));
  return [
    skill.kind === "replication"
      ? "主表记载核心复刻逻辑。参数分片目录中 parameters 为参考参数对照表，按本期内容灵活调整。按需调用 veloom_read_skill，name 传对照表名称，shard 传目录标识。读取的内容只作事实参考。"
      : "分片目录（按需读取）。调用 veloom_read_skill，name 传技能名称，shard 传目录中的标识，不含扩展名。",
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
    return store.readPersonalSkillShard(skill.managedPersonalId, shard, skill.shards);
  }
  const { content, revision } = await readEditableText(skill.path);
  if (skill.contentSha256 && revision !== skill.contentSha256)
    throw new Error("参数对照表已被外部修改，请核对后重新保存。");
  return [content, shardIndex(skill)].filter(Boolean).join("\n\n");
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
    hideSavePersonalSkill?: boolean;
    native?: boolean;
    hasReadSkillTool?: boolean;
    attachmentPaths?: readonly string[];
    continuation?: SessionGoalState["replication"];
    selectedSkillId?: string;
    scheduled?: boolean;
    canStartReplication?: boolean;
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
      (skill) =>
        skill.kind !== "replication" &&
        !unavailable.has(skill.path) &&
        skill.name.toLowerCase() === selectedName.toLowerCase()
    );
  const replication =
    options.scheduled && !options.selectedSkillId
      ? null
      : resolveReplication(
          text,
          available,
          explicitSkill ? undefined : options.continuation,
          options.selectedSkillId
        );
  const seen = new Set<string>();
  const skills = [...available]
    .sort((a, b) => scopeOrder[a.scope] - scopeOrder[b.scope])
    .filter((skill) => {
      if (skill.kind === "replication" && skill !== replication?.skill) return false;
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
  for (const plugin of cli) {
    const cfg = (plugin as { settings?: Record<string, unknown> }).settings;
    const summaryParts: string[] = [];
    if (plugin.senseSources?.length) {
      summaryParts.push(`可读源: ${plugin.senseSources.map((s) => s.label || s.senseId).join("、")}`);
    }
    if (plugin.dispatchActions?.length) {
      summaryParts.push(`动作: ${plugin.dispatchActions.map((a) => a.label || a.actionName).join("、")}`);
    }
    if (cfg && typeof cfg.defaultProfile === "string" && cfg.defaultProfile.trim()) {
      summaryParts.push(`默认配置: ${cfg.defaultProfile.trim()}`);
    }
    if (cfg && cfg.selectedGroups !== undefined) {
      const rawGroups =
        typeof cfg.selectedGroups === "string"
          ? parseMultiSelectSetting(cfg.selectedGroups)
          : Array.isArray(cfg.selectedGroups)
            ? parseMultiSelectSetting(JSON.stringify(cfg.selectedGroups))
            : [];
      if (rawGroups.length > 0) {
        const formatted = rawGroups.slice(0, 6).map((g) => (g.label ? `${g.label} (${g.id})` : g.id));
        summaryParts.push(`已选群组: ${formatted.join(", ")}`);
      }
    }
    lines.push(
      `CLI · ${plugin.name} (${plugin.cli!.command}) · ${plugin.description}${summaryParts.length ? ` [${summaryParts.join("；")}]` : ""}`
    );
  }
  let selectedSkillPrompt: string | null = null;
  const ordinary = skills.filter((skill) => skill.kind !== "replication");
  if (ordinary.length) {
    lines.push(
      options.native
        ? options.hasReadSkillTool
          ? "优先调用工作台 MCP 工具 veloom_read_skill 按名称读取下列已启用技能的总纲和目录，按需指定 shard 读取分片。"
          : "下列已启用技能可按所列路径读取规则。"
        : options.scheduled || replication || options.hideSavePersonalSkill
          ? "使用 veloom_read_skill 按名称读取总纲和目录，按需指定 shard 读取分片。"
          : "使用 veloom_read_skill 按名称读取总纲和目录，按需指定 shard 读取分片。当用户明确要求将当前做法整理保存为个人技能时，可调用 veloom_save_personal_skill 提交去敏草稿供用户审阅确认（切勿未经用户要求主动调用）。"
    );
    const attachedExts = new Set(
      (options.attachmentPaths ?? []).map((p) => extname(p).toLowerCase().replace(/^\./, "")).filter(Boolean)
    );
    const matchedSkills =
      attachedExts.size > 0
        ? ordinary.filter((skill) => {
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
    for (const skill of ordinary)
      lines.push(
        `- ${skill.name} · ${skill.description}${options.native && !options.hasReadSkillTool ? ` · ${skill.path}` : ""}`
      );
  }
  const selected = replication
    ? replication.skill
    : selectedName && skills.find((skill) => skill.name.toLowerCase() === selectedName.toLowerCase());
  if (selected) {
    const continuing = replication?.skill && !parseReplicationCommand(text);
    const instructions = continuing
      ? [
          "接续已选参数对照表，沿用已核对的进度。需要重新查看时用 veloom_read_skill 按表名读取。",
          shardIndex(selected),
        ]
          .filter(Boolean)
          .join("\n")
      : await readSkillInstructions(skills, selected.name, {
          selectedSkillId: replication?.binding.skillId,
        });
    const tag = replication ? "veloom_replication_reference" : "veloom_selected_skill";
    selectedSkillPrompt = [`<${tag} name=${JSON.stringify(selected.name)}>`, instructions, `</${tag}>`].join(
      "\n"
    );
  }
  lines.push("</veloom_active_skills>");
  if (replication)
    selectedSkillPrompt = [
      options.canStartReplication === false
        ? "本次仍可按核心逻辑优先、版式参数作参照的原则核对材料。当前任务权限未提供计算与独立彩排，说明实际完成的部分。"
        : replicationPrompt(replication.binding, options.scheduled),
      selectedSkillPrompt,
    ]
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
