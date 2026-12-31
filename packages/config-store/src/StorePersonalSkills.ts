import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moveProjectEntryExclusive } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type {
  ManagedPersonalSkill,
  ReadPersonalSkillResult,
  SavePersonalSkillInput,
} from "@veloom/shared/Types.js";
import { readJson } from "./StoreHelpers.js";
import { assertNoSymlinksUnder, parseSkillFrontmatter, scanSkillsDir } from "./StorePluginFs.js";

export const PERSONAL_SKILLS_REGISTRY_FILE = "personal-skills.json";
const MAX_SKILL_BODY_BYTES = 64 * 1024;

export interface PersistedPersonalSkillRecord extends Pick<ManagedPersonalSkill, "kind" | "targetFormat"> {
  id: string;
  slug: string;
  name: string;
  description: string;
  enabled: boolean;
  contentSha256: string;
  pendingRestoreApproval?: boolean;
  createdAt: string;
  updatedAt: string;
}

function personalSkillMetadata(input: Pick<ManagedPersonalSkill, "kind" | "targetFormat">) {
  if (input.kind !== "replication") return {};
  const format = input.targetFormat;
  return {
    kind: "replication" as const,
    ...(format && ["xlsx", "xlsm", "pptx", "docx"].includes(format) ? { targetFormat: format } : {}),
  };
}

export interface PersistedPersonalSkillsRegistry {
  version: 1;
  skills: PersistedPersonalSkillRecord[];
}

export interface PersonalSkillsContext {
  configDir: string;
  serialize: <T>(operation: () => Promise<T>) => Promise<T>;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeSkillName(name: string): string {
  return name.trim().normalize("NFKC").toLowerCase();
}

export function sanitizePersonalSkillSlug(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48);
  if (ascii && ascii !== "." && ascii !== ".." && /^[a-z0-9]/.test(ascii)) {
    return ascii;
  }
  return `skill-${sha256Hex(normalizeSkillName(name)).slice(0, 12)}`;
}

export function buildPersonalSkillMarkdown(name: string, description: string, body: string): string {
  const cleanName = name.trim().replace(/[\r\n]+/g, " ");
  const cleanDesc = description.trim().replace(/[\r\n]+/g, " ");
  const escapedName = JSON.stringify(cleanName);
  const escapedDesc = JSON.stringify(cleanDesc);
  const cleanBody = body.trim();
  return `---\nname: ${escapedName}\ndescription: ${escapedDesc}\n---\n\n${cleanBody}\n`;
}

export function extractPersonalSkillBody(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return (match ? markdown.slice(match[0].length) : markdown).trim();
}

/**
 * Pure ASCII heuristic check for obvious private identifiers that should not be
 * persisted into a cross-project personal skill without explicit user review.
 */
const localUserPath = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s"'`]+/;
const credential = /\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}|ghp_[A-Za-z0-9]{20,})\b/;
function assertReplicationContent(text: string): void {
  if (
    localUserPath.test(text) ||
    credential.test(text) ||
    /(?:^|\s)(?:cookie|set-cookie|password|api[_-]?key|access[_-]?token)\s*[:=]\s*[^\s]+/im.test(text)
  ) {
    throw new Error("请移除复刻技能中的凭证或本机用户路径。");
  }
}

export function detectPersonalSkillSensitiveRisks(text: string): string[] {
  const warnings: string[] = [];
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text)) {
    warnings.push("包含疑似邮箱地址");
  }
  if (localUserPath.test(text)) {
    warnings.push("包含疑似本机绝对文件路径");
  }
  if (credential.test(text)) {
    warnings.push("包含疑似令牌或密钥");
  }
  return warnings;
}

export function personalSkillsRegistryPath(configDir: string): string {
  return join(configDir, PERSONAL_SKILLS_REGISTRY_FILE);
}

export async function readPersonalSkillsRegistry(
  configDir: string
): Promise<PersistedPersonalSkillsRegistry> {
  const raw = await readJson<Partial<PersistedPersonalSkillsRegistry>>(personalSkillsRegistryPath(configDir));
  const list = Array.isArray(raw?.skills) ? raw.skills : [];
  return {
    version: 1,
    skills: list.filter(
      (item): item is PersistedPersonalSkillRecord =>
        Boolean(item) &&
        typeof item.id === "string" &&
        typeof item.slug === "string" &&
        typeof item.name === "string" &&
        typeof item.contentSha256 === "string"
    ),
  };
}

async function writePersonalSkillsRegistry(
  configDir: string,
  registry: PersistedPersonalSkillsRegistry
): Promise<void> {
  await writeStateJson(personalSkillsRegistryPath(configDir), registry);
}

/**
 * Mark all restored personal skill registry entries disabled and pending user
 * approval so backup restoration can never silently activate skills.
 */
export function sanitizePersonalSkillsRegistryForRestore(
  incoming: unknown,
  localExisting?: PersistedPersonalSkillsRegistry
): PersistedPersonalSkillsRegistry {
  const raw = incoming as Partial<PersistedPersonalSkillsRegistry> | null | undefined;
  const list = Array.isArray(raw?.skills) ? raw.skills : [];
  const localSkills = localExisting?.skills ?? [];
  const localById = new Map(localSkills.map((item) => [item.id, item]));
  const localBySlug = new Map(localSkills.map((item) => [sanitizePersonalSkillSlug(item.slug), item]));
  const result: PersistedPersonalSkillRecord[] = [];
  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();
  for (const item of list) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      typeof item.slug !== "string" ||
      typeof item.name !== "string" ||
      typeof item.contentSha256 !== "string"
    ) {
      continue;
    }
    const slug = sanitizePersonalSkillSlug(item.slug);
    if (seenIds.has(item.id) || seenSlugs.has(slug)) continue;
    seenIds.add(item.id);
    seenSlugs.add(slug);
    const localRecord = localById.get(item.id) ?? localBySlug.get(slug);
    const sameApprovedLocal =
      localRecord &&
      sanitizePersonalSkillSlug(localRecord.slug) === slug &&
      localRecord.contentSha256 === item.contentSha256 &&
      localRecord.enabled === true &&
      !localRecord.pendingRestoreApproval;
    result.push({
      id: item.id,
      slug,
      ...personalSkillMetadata(item),
      name: item.name.trim(),
      description: typeof item.description === "string" ? item.description.trim() : "",
      enabled: Boolean(sameApprovedLocal),
      contentSha256: item.contentSha256,
      pendingRestoreApproval: !sameApprovedLocal,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
    });
  }
  // Retain pre-existing local managed records absent from the backup so locally
  // disabled or quarantined skills on disk can never silently become active unmanaged skills.
  for (const localRecord of localSkills) {
    const slug = sanitizePersonalSkillSlug(localRecord.slug);
    if (seenIds.has(localRecord.id) || seenSlugs.has(slug)) continue;
    seenIds.add(localRecord.id);
    seenSlugs.add(slug);
    result.push({ ...localRecord, slug });
  }
  return { version: 1, skills: result };
}

async function resolveExistingSafeSkillFile(configDir: string, slug: string): Promise<string | null> {
  if (!slug || slug === "." || slug === ".." || /[\\/]/.test(slug)) return null;
  const skillsRoot = join(configDir, "skills");
  const rootExists = await stat(skillsRoot)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (!rootExists) return null;
  const realRoot = await realpath(skillsRoot).catch(() => null);
  if (!realRoot) return null;
  const targetDir = join(realRoot, slug);
  if (!isContainedPath(targetDir, realRoot)) return null;
  const dirInfo = await lstat(targetDir).catch(() => null);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null;
  try {
    await assertNoSymlinksUnder(targetDir);
  } catch {
    return null;
  }
  const skillFile = join(targetDir, "SKILL.md");
  const fileInfo = await lstat(skillFile).catch(() => null);
  if (!fileInfo || fileInfo.isSymbolicLink() || !fileInfo.isFile()) return null;
  return skillFile;
}

async function resolveSafeSkillDir(
  configDir: string,
  slug: string
): Promise<{ skillsRoot: string; targetDir: string; skillFile: string }> {
  if (!slug || slug === "." || slug === ".." || /[\\/]/.test(slug)) {
    throw new Error("个人技能目录名无效");
  }
  const skillsRoot = join(configDir, "skills");
  await mkdir(skillsRoot, { recursive: true });
  const realRoot = await realpath(skillsRoot);
  const targetDir = join(realRoot, slug);
  if (!isContainedPath(targetDir, realRoot)) {
    throw new Error("个人技能路径超出受管目录范围");
  }
  const existingInfo = await lstat(targetDir).catch(() => null);
  if (existingInfo) {
    if (existingInfo.isSymbolicLink()) throw new Error("受管个人技能目录不允许符号链接");
    await assertNoSymlinksUnder(targetDir);
  }
  return { skillsRoot: realRoot, targetDir, skillFile: join(targetDir, "SKILL.md") };
}

async function hydrateRecord(
  configDir: string,
  rec: PersistedPersonalSkillRecord
): Promise<ManagedPersonalSkill | null> {
  const skillFile = await resolveExistingSafeSkillFile(configDir, rec.slug);
  if (!skillFile) return null;
  let externallyModified = false;
  try {
    const raw = await readFile(skillFile, "utf8");
    externallyModified = sha256Hex(raw) !== rec.contentSha256;
  } catch {
    return null;
  }
  return {
    ...personalSkillMetadata(rec),
    id: rec.id,
    slug: rec.slug,
    name: rec.name,
    description: rec.description,
    path: skillFile,
    enabled: rec.enabled && !rec.pendingRestoreApproval,
    contentSha256: rec.contentSha256,
    externallyModified,
    pendingRestoreApproval: Boolean(rec.pendingRestoreApproval),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export async function listManagedPersonalSkillsOp(configDir: string): Promise<ManagedPersonalSkill[]> {
  const registry = await readPersonalSkillsRegistry(configDir);
  const hydrated: ManagedPersonalSkill[] = [];
  for (const rec of registry.skills) {
    const item = await hydrateRecord(configDir, rec);
    if (item) hydrated.push(item);
  }
  return hydrated.sort((a, b) => a.name.localeCompare(b.name));
}

export async function readPersonalSkillOp(configDir: string, id: string): Promise<ReadPersonalSkillResult> {
  const registry = await readPersonalSkillsRegistry(configDir);
  const rec = registry.skills.find((s) => s.id === id);
  if (!rec) throw new Error("未找到该受管个人技能");
  const hydrated = await hydrateRecord(configDir, rec);
  if (!hydrated) throw new Error("个人技能文件已丢失，请重新保存或移除记录");
  const rawMarkdown = await readFile(hydrated.path, "utf8");
  return {
    skill: hydrated,
    body: extractPersonalSkillBody(rawMarkdown),
    rawMarkdown,
  };
}

export function savePersonalSkillOp(
  ctx: PersonalSkillsContext,
  input: SavePersonalSkillInput
): Promise<ManagedPersonalSkill> {
  return ctx.serialize(async () => {
    const name = input.name.trim();
    const description = input.description.trim();
    const body = input.body.trim();
    if (!name || name.length > 64) throw new Error("技能名称不能为空且不超过 64 个字符");
    if (!description || description.length > 220) throw new Error("技能简介不能为空且不超过 220 个字符");
    if (!body || Buffer.byteLength(body, "utf8") > MAX_SKILL_BODY_BYTES) {
      throw new Error("技能正文不能为空且不能超过 64 KiB");
    }

    const markdown = buildPersonalSkillMarkdown(name, description, body);
    const contentSha256 = sha256Hex(markdown);
    const normName = normalizeSkillName(name);
    const registry = await readPersonalSkillsRegistry(ctx.configDir);

    // Idempotent duplicate submission returns existing verified record
    if (!input.overwriteManagedId) {
      const exactSame = registry.skills.find(
        (s) =>
          normalizeSkillName(s.name) === normName &&
          s.contentSha256 === contentSha256 &&
          (s.kind ?? "general") === (input.kind ?? "general") &&
          s.targetFormat === input.targetFormat
      );
      if (exactSame) {
        const hydrated = await hydrateRecord(ctx.configDir, exactSame);
        if (hydrated && !hydrated.externallyModified) return hydrated;
      }
    }

    const editingRecord = input.overwriteManagedId
      ? registry.skills.find((s) => s.id === input.overwriteManagedId)
      : undefined;
    if (input.overwriteManagedId && !editingRecord) {
      throw new Error("只能更新由 Veloom 管理的个人技能，不可修改第三方或项目技能");
    }

    if (input.kind === "replication" || editingRecord?.kind === "replication") {
      assertReplicationContent([name, description, body].join("\n"));
    }

    // Check name collisions with other managed or unmanaged personal skills
    const nameConflict = registry.skills.find(
      (s) => normalizeSkillName(s.name) === normName && s.id !== editingRecord?.id
    );
    if (nameConflict) {
      throw new Error(`已存在同名个人技能「${nameConflict.name}」，请更换名称或直接编辑原技能`);
    }
    const existingDiskSkills = await scanSkillsDir(join(ctx.configDir, "skills"), "global");
    const unmanagedConflict = existingDiskSkills.find(
      (s) =>
        normalizeSkillName(s.name) === normName &&
        (!editingRecord || s.path !== join(ctx.configDir, "skills", editingRecord.slug, "SKILL.md"))
    );
    if (unmanagedConflict) {
      throw new Error(`个人技能目录中已存在同名技能「${unmanagedConflict.name}」，不会覆盖已有文件`);
    }

    const slug = editingRecord ? editingRecord.slug : sanitizePersonalSkillSlug(name);
    const { skillsRoot, targetDir, skillFile } = await resolveSafeSkillDir(ctx.configDir, slug);
    const targetExists = await stat(targetDir)
      .then(() => true)
      .catch(() => false);
    if (!editingRecord && targetExists) {
      throw new Error(`目录「${slug}」已被其他技能占用，请更换技能名称`);
    }

    const stagingDir = await mkdtemp(join(skillsRoot, ".ps-stage-"));
    let backupDir: string | null = null;
    let publishedNewTarget = false;
    try {
      await writeFile(join(stagingDir, "SKILL.md"), markdown, { encoding: "utf8", flag: "wx" });
      if (targetExists) {
        backupDir = await mkdtemp(join(skillsRoot, ".ps-backup-"));
        await moveProjectEntryExclusive(targetDir, join(backupDir, "prev"));
      }
      await moveProjectEntryExclusive(stagingDir, targetDir);
      if (!backupDir) publishedNewTarget = true;

      // Readback verification through the standard skill parser before committing registry
      const readbackRaw = await readFile(skillFile, "utf8");
      const parsedMeta = parseSkillFrontmatter(readbackRaw, slug);
      if (sha256Hex(readbackRaw) !== contentSha256 || normalizeSkillName(parsedMeta.name) !== normName) {
        throw new Error("个人技能写入回读校验失败，已回滚");
      }

      const nowIso = new Date().toISOString();
      const record: PersistedPersonalSkillRecord = editingRecord
        ? {
            ...editingRecord,
            name,
            description,
            contentSha256,
            enabled: true,
            pendingRestoreApproval: false,
            updatedAt: nowIso,
          }
        : {
            id: `ps:${slug}:${randomUUID().slice(0, 8)}`,
            slug,
            name,
            description,
            enabled: true,
            contentSha256,
            pendingRestoreApproval: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

      Object.assign(record, personalSkillMetadata(input));
      const nextSkills = editingRecord
        ? registry.skills.map((s) => (s.id === editingRecord.id ? record : s))
        : [...registry.skills, record];
      await writePersonalSkillsRegistry(ctx.configDir, { version: 1, skills: nextSkills });

      if (backupDir) {
        await moveToSystemTrash(backupDir).catch(() => {});
        backupDir = null;
      }

      return {
        ...personalSkillMetadata(record),
        id: record.id,
        slug: record.slug,
        name: record.name,
        description: record.description,
        path: skillFile,
        enabled: true,
        contentSha256,
        externallyModified: false,
        pendingRestoreApproval: false,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    } catch (err) {
      if (backupDir) {
        try {
          const curExists = await stat(targetDir)
            .then(() => true)
            .catch(() => false);
          if (curExists) await moveToSystemTrash(targetDir).catch(() => {});
          await moveProjectEntryExclusive(join(backupDir, "prev"), targetDir);
        } catch {
          // best-effort rollback
        }
        await moveToSystemTrash(backupDir).catch(() => {});
      } else if (publishedNewTarget) {
        await moveToSystemTrash(targetDir).catch(() => {});
      }
      await moveToSystemTrash(stagingDir).catch(() => {});
      throw err;
    }
  });
}

export function togglePersonalSkillOp(
  ctx: PersonalSkillsContext,
  id: string,
  enabled: boolean
): Promise<ManagedPersonalSkill[]> {
  return ctx.serialize(async () => {
    const registry = await readPersonalSkillsRegistry(ctx.configDir);
    const rec = registry.skills.find((s) => s.id === id);
    if (!rec) throw new Error("未找到该受管个人技能");
    if (enabled) {
      const hydrated = await hydrateRecord(ctx.configDir, rec);
      if (!hydrated) throw new Error("个人技能文件不存在，无法启用");
      if (hydrated.externallyModified) {
        throw new Error("该个人技能文件已被外部修改，请先打开编辑核对内容后再保存启用");
      }
    }
    const nowIso = new Date().toISOString();
    const nextSkills = registry.skills.map((s) =>
      s.id === id
        ? {
            ...s,
            enabled,
            pendingRestoreApproval: enabled ? false : s.pendingRestoreApproval,
            updatedAt: nowIso,
          }
        : s
    );
    await writePersonalSkillsRegistry(ctx.configDir, { version: 1, skills: nextSkills });
    return listManagedPersonalSkillsOp(ctx.configDir);
  });
}

export function approveRestoredPersonalSkillOp(
  ctx: PersonalSkillsContext,
  id: string
): Promise<ManagedPersonalSkill[]> {
  return ctx.serialize(async () => {
    const registry = await readPersonalSkillsRegistry(ctx.configDir);
    const rec = registry.skills.find((s) => s.id === id);
    if (!rec) throw new Error("未找到该受管个人技能");
    const { skillFile } = await resolveSafeSkillDir(ctx.configDir, rec.slug);
    const raw = await readFile(skillFile, "utf8");
    const meta = parseSkillFrontmatter(raw, rec.slug);
    const nowIso = new Date().toISOString();
    const nextSkills = registry.skills.map((s) =>
      s.id === id
        ? {
            ...s,
            name: meta.name || s.name,
            description: meta.description || s.description,
            contentSha256: sha256Hex(raw),
            enabled: true,
            pendingRestoreApproval: false,
            updatedAt: nowIso,
          }
        : s
    );
    await writePersonalSkillsRegistry(ctx.configDir, { version: 1, skills: nextSkills });
    return listManagedPersonalSkillsOp(ctx.configDir);
  });
}

export function removePersonalSkillOp(
  ctx: PersonalSkillsContext,
  id: string
): Promise<ManagedPersonalSkill[]> {
  return ctx.serialize(async () => {
    const registry = await readPersonalSkillsRegistry(ctx.configDir);
    const rec = registry.skills.find((s) => s.id === id);
    if (!rec) throw new Error("只能移除由 Veloom 管理的个人技能");
    const { targetDir } = await resolveSafeSkillDir(ctx.configDir, rec.slug);
    const exists = await stat(targetDir)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      await moveToSystemTrash(targetDir);
    }
    const nextSkills = registry.skills.filter((s) => s.id !== id);
    await writePersonalSkillsRegistry(ctx.configDir, { version: 1, skills: nextSkills });
    return listManagedPersonalSkillsOp(ctx.configDir);
  });
}
