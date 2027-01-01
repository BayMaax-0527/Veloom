import { cp, mkdir, mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { moveProjectEntryExclusive } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type { PluginManifest, SkillInfo } from "@veloom/shared/Types.js";
import type { RawPluginJson } from "./StoreHelpers.js";
import { assertNoSymlinksUnder, parseSkillFrontmatter } from "./StorePluginFs.js";
import { installImportedPlugin, listSkillsOp, type StorePluginContext } from "./StorePlugins.js";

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
