import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSkillSize } from "@veloom/shared/PersonalSkillShards.js";
import { moveProjectEntryExclusive } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type {
  ManagedPersonalSkill,
  PersonalSkillMetadata,
  PersonalSkillShardInput,
  ReadPersonalSkillResult,
  SavePersonalSkillInput,
} from "@veloom/shared/Types.js";
import { readJson } from "./StoreHelpers.js";
import { assertNoSymlinksUnder, parseSkillFrontmatter, scanSkillsDir } from "./StorePluginFs.js";
import {
  assertPersonalSkillShards,
  mergeSkillShards,
  readSkillShards,
  sameSkillShards,
  sha256Hex,
  summarizeSkillShards,
  writeSkillShards,
} from "./StoreSkillShards.js";

export { assertPersonalSkillShards, sameSkillShards };

export const PERSONAL_SKILLS_REGISTRY_FILE = "personal-skills.json";

export interface PersistedPersonalSkillRecord
  extends Pick<ManagedPersonalSkill, "kind" | "targetFormat" | "shards"> {
  id: string;
  slug: string;
  /** Absent on ordinary skills and on pre-existing replication skills. */
  entryFile?: "REFERENCE.md";
  name: string;
  description: string;
  enabled: boolean;
  contentSha256: string;
  pendingRestoreApproval?: boolean;
  createdAt: string;
  updatedAt: string;
}

export function personalSkillEntryFile(record?: Pick<PersistedPersonalSkillRecord, "kind" | "entryFile">) {
  return record?.kind === "replication" && record.entryFile === "REFERENCE.md" ? "REFERENCE.md" : "SKILL.md";
}

function personalSkillMetadata(input: PersonalSkillMetadata): PersonalSkillMetadata {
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

export function normalizeSkillName(name: string): string {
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

export function alternatePersonalSkillSlug(slug: string): string {
  return `${sanitizePersonalSkillSlug(slug).slice(0, 35)}-${randomUUID().slice(0, 8)}`;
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
const localUserPath =
  /(?:(?<![A-Z0-9_./-])|file:\/\/)(?:\/Users\/|\/home\/|[A-Za-z]:[\\/]+Users[\\/]+)[^\s"'`]+/i;
const credential = /\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}|ghp_[A-Za-z0-9]{20,})\b/i;
function assertReplicationContent(text: string): void {
  if (
    localUserPath.test(text) ||
    credential.test(text) ||
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(text) ||
    /(?:^|[\s"'`{,?&_])(?:set-cookie|password|api[_-]?key|(?:access|refresh)[_-]?token|client[_-]?secret)["'`]?\s*[:=]\s*\S+/im.test(
      text
    ) ||
    // Bare labels such as Token and Cookie also occur in business reports. Match
    // credential assignments, quoted values, cookie pairs and opaque token values.
    /(?:^|[\s"'`{,?&_])(?:cookie|token)["'`]?\s*(?:=\s*\S+|:\s*(?:["'`]\S|[^\s=;]+=[^\s;]+|[A-Za-z0-9._~+/-]{16,}))/im.test(
      text
    )
  ) {
    throw new Error("请移除参数对照表中的凭证或本机用户路径。");
  }
}

function checkReplicationBundle(markdown: string, shards: PersonalSkillShardInput[]): void {
  const { name, description } = parseSkillFrontmatter(markdown, "");
  assertReplicationContent([name, description, markdown].join("\n"));
  for (const shard of shards) {
    assertReplicationContent(shard.title ?? "");
    assertReplicationContent(shard.contentMarkdown);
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
    assertPersonalSkillShards(item.shards);
    const slug = sanitizePersonalSkillSlug(item.slug);
    if (seenIds.has(item.id) || seenSlugs.has(slug)) continue;
    seenIds.add(item.id);
    seenSlugs.add(slug);
    const localRecord = localById.get(item.id) ?? localBySlug.get(slug);
    const sameApprovedLocal =
      localRecord &&
      sanitizePersonalSkillSlug(localRecord.slug) === slug &&
      personalSkillEntryFile(localRecord) === personalSkillEntryFile(item) &&
      localRecord.contentSha256 === item.contentSha256 &&
      (localRecord.kind ?? "general") === (item.kind ?? "general") &&
      localRecord.targetFormat === item.targetFormat &&
      sameSkillShards(localRecord.shards, item.shards) &&
      localRecord.enabled === true &&
      !localRecord.pendingRestoreApproval;
    result.push({
      id: item.id,
      slug,
      ...personalSkillMetadata(item),
      ...(personalSkillEntryFile(item) === "REFERENCE.md" ? { entryFile: "REFERENCE.md" } : {}),
      ...(item.shards?.length ? { shards: item.shards } : {}),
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

async function resolveExistingSafeSkillFile(
  configDir: string,
  record: PersistedPersonalSkillRecord
): Promise<string | null> {
  const { slug } = record;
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
  const skillFile = join(targetDir, personalSkillEntryFile(record));
  const fileInfo = await lstat(skillFile).catch(() => null);
  if (!fileInfo || fileInfo.isSymbolicLink() || !fileInfo.isFile()) return null;
  return skillFile;
}

async function resolveSafeSkillDir(
  configDir: string,
  slug: string,
  entryFile: "SKILL.md" | "REFERENCE.md" = "SKILL.md"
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
  return { skillsRoot: realRoot, targetDir, skillFile: join(targetDir, entryFile) };
}

async function hydrateRecord(
  configDir: string,
  rec: PersistedPersonalSkillRecord
): Promise<ManagedPersonalSkill | null> {
  const skillFile = await resolveExistingSafeSkillFile(configDir, rec);
  if (!skillFile) return null;
  let externallyModified: boolean;
  try {
    const raw = await readFile(skillFile);
    externallyModified = sha256Hex(raw) !== rec.contentSha256;
    await readSkillShards(skillFile, rec.shards);
  } catch {
    externallyModified = true;
  }
  return {
    ...personalSkillMetadata(rec),
    ...(rec.shards?.length ? { shards: rec.shards } : {}),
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

export async function listManagedPersonalSkillsOp(
  configDir: string,
  records?: PersistedPersonalSkillRecord[]
): Promise<ManagedPersonalSkill[]> {
  const entries = records ?? (await readPersonalSkillsRegistry(configDir)).skills;
  const hydrated: ManagedPersonalSkill[] = [];
  for (const rec of entries) {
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
  const shards = rec.shards?.length ? await readSkillShards(hydrated.path, rec.shards, "edit") : undefined;
  const changedShards = shards
    ?.filter((part, index) => sha256Hex(part.contentMarkdown) !== rec.shards?.[index].sha256)
    .map((part) => part.name);
  return {
    skill: hydrated,
    ...(shards ? { shards } : {}),
    ...(changedShards?.length ? { changedShards } : {}),
    ...(sha256Hex(rawMarkdown) !== rec.contentSha256 ? { bodyChanged: true } : {}),
    body: extractPersonalSkillBody(rawMarkdown),
    rawMarkdown,
  };
}

export async function readPersonalSkillShard(
  configDir: string,
  id: string,
  shard: string,
  verifiedCatalog?: ManagedPersonalSkill["shards"]
): Promise<string> {
  const registry = await readPersonalSkillsRegistry(configDir);
  const record = registry.skills.find((item) => item.id === id);
  if (!record?.enabled || record.pendingRestoreApproval) throw new Error("未找到已启用的受管个人技能");
  const file = await resolveExistingSafeSkillFile(configDir, record);
  if (!file || sha256Hex(await readFile(file)) !== record.contentSha256)
    throw new Error("个人技能已被外部修改或不可用");
  // Selection already verified the whole bundle. A bare read or a changed catalog still checks it all.
  let entries = record.shards;
  if (verifiedCatalog) {
    assertPersonalSkillShards(entries);
    if (sameSkillShards(entries, verifiedCatalog)) entries = entries?.filter((item) => item.name === shard);
  }
  const [part] = await readSkillShards(file, entries, { name: shard });
  if (!part) throw new Error("未找到该受管技能分片");
  return part.contentMarkdown;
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
    if (!body) throw new Error("技能正文不能为空");
    assertSkillSize(input.body);

    const normName = normalizeSkillName(name);
    const registry = await readPersonalSkillsRegistry(ctx.configDir);
    const editingRecord = input.overwriteManagedId
      ? registry.skills.find((s) => s.id === input.overwriteManagedId)
      : undefined;
    if (input.overwriteManagedId && !editingRecord) {
      throw new Error("只能更新由 Veloom 管理的个人技能，不可修改第三方或项目技能");
    }
    const metadata = personalSkillMetadata({
      kind: input.kind ?? editingRecord?.kind,
      targetFormat: input.targetFormat ?? editingRecord?.targetFormat,
    });
    if (editingRecord && (metadata.kind ?? "general") !== (editingRecord.kind ?? "general"))
      throw new Error("普通技能与参数对照表不能相互覆盖。");

    const root = join(ctx.configDir, "skills");
    const existingDiskSkills = await scanSkillsDir(root, "global");
    const skillPath = (slug: string) => join(root, slug, "SKILL.md");
    let slug = editingRecord?.slug ?? sanitizePersonalSkillSlug(name);
    // A name may be shared across kinds or reused after a rename. Keep each directory independent.
    if (
      !editingRecord &&
      (registry.skills.some((item) => item.slug === slug) ||
        (metadata.kind === "replication" && existingDiskSkills.some((s) => s.path === skillPath(slug))))
    ) {
      slug = alternatePersonalSkillSlug(slug);
    }
    // Preserve legacy entries on edit. New reference documents must not register a slash command.
    const entryFile = editingRecord
      ? personalSkillEntryFile(editingRecord)
      : metadata.kind === "replication"
        ? "REFERENCE.md"
        : "SKILL.md";
    const { skillsRoot, targetDir, skillFile } = await resolveSafeSkillDir(ctx.configDir, slug, entryFile);
    let markdown = buildPersonalSkillMarkdown(name, description, body);
    // A reviewed hand-written document may contain comments or noncanonical frontmatter.
    // A shard-only edit keeps its exact bytes when the reviewed fields are unchanged.
    if (
      editingRecord &&
      editingRecord.name === name &&
      editingRecord.description === description &&
      editingRecord.contentSha256 !== sha256Hex(markdown)
    ) {
      const previous = await readFile(skillFile, "utf8").catch(() => null);
      if (
        previous &&
        sha256Hex(previous) === editingRecord.contentSha256 &&
        extractPersonalSkillBody(previous) === body
      ) {
        markdown = previous;
      }
    }
    const contentSha256 = sha256Hex(markdown);
    const parts = await mergeSkillShards(skillFile, editingRecord?.shards, input);
    const shards = summarizeSkillShards(parts);
    if (metadata.kind === "replication") {
      checkReplicationBundle(markdown, parts);
    }

    const nameConflict = registry.skills.find(
      (s) =>
        (s.kind ?? "general") === (metadata.kind ?? "general") &&
        normalizeSkillName(s.name) === normName &&
        s.id !== editingRecord?.id
    );
    if (nameConflict) {
      if (
        !editingRecord &&
        nameConflict.contentSha256 === contentSha256 &&
        nameConflict.targetFormat === metadata.targetFormat &&
        sameSkillShards(nameConflict.shards, shards)
      ) {
        const hydrated = await hydrateRecord(ctx.configDir, nameConflict);
        if (hydrated && !hydrated.externallyModified) return hydrated;
      }
      if (metadata.kind === "replication")
        throw new Error(`已存在同名参数对照表「${nameConflict.name}」，请更换名称或编辑原表。`);
      throw new Error(`已存在同名个人技能「${nameConflict.name}」，请更换名称或直接编辑原技能`);
    }
    if (metadata.kind !== "replication") {
      // A legacy reference can still have SKILL.md. It does not own an ordinary skill name.
      const references = new Set(
        registry.skills.filter((s) => s.kind === "replication").map((s) => skillPath(s.slug))
      );
      const unmanagedConflict = existingDiskSkills.find(
        (s) =>
          normalizeSkillName(s.name) === normName &&
          !references.has(s.path) &&
          (!editingRecord || s.path !== skillPath(editingRecord.slug))
      );
      if (unmanagedConflict) {
        throw new Error(`个人技能目录中已存在同名技能「${unmanagedConflict.name}」，不会覆盖已有文件`);
      }
    }

    const targetExists = await stat(targetDir)
      .then(() => true)
      .catch(() => false);
    if (!editingRecord && targetExists) {
      throw new Error(`目录「${slug}」已被其他技能占用，请更换技能名称`);
    }

    // Keep both versions below a non-skill directory. A concurrent scan cannot pick up either as an unmanaged skill.
    const stagingDir = await mkdtemp(join(skillsRoot, ".ps-stage-"));
    const next = join(stagingDir, "next");
    const previous = join(stagingDir, "prev");
    let oldMoved = false;
    let published = false;
    try {
      await mkdir(next);
      const stagedFile = join(next, entryFile);
      await writeFile(stagedFile, markdown, { encoding: "utf8", flag: "wx" });
      await writeSkillShards(next, parts);
      const readback = await readFile(stagedFile);
      const parsedMeta = parseSkillFrontmatter(readback.toString("utf8"), slug);
      if (sha256Hex(readback) !== contentSha256 || normalizeSkillName(parsedMeta.name) !== normName) {
        throw new Error("个人技能写入回读校验失败，已回滚");
      }
      await readSkillShards(stagedFile, shards);

      const nowIso = new Date().toISOString();
      const record: PersistedPersonalSkillRecord = {
        id: editingRecord?.id ?? `ps:${slug}:${randomUUID().slice(0, 8)}`,
        slug,
        name,
        description,
        ...metadata,
        ...(entryFile === "REFERENCE.md" ? { entryFile } : {}),
        shards,
        contentSha256,
        // Saving a reviewed external change explicitly re-enables it, as in the original editor.
        // Editing the metadata of a disabled replica alone must not turn it back on.
        enabled:
          editingRecord?.kind !== "replication" ||
          editingRecord.enabled ||
          Boolean(
            editingRecord.pendingRestoreApproval ||
              (await hydrateRecord(ctx.configDir, editingRecord))?.externallyModified
          ),
        pendingRestoreApproval: false,
        createdAt: editingRecord?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const nextSkills = editingRecord
        ? registry.skills.map((s) => (s.id === editingRecord.id ? record : s))
        : [...registry.skills, record];
      if (targetExists) {
        moveProjectEntryExclusive(targetDir, previous);
        oldMoved = true;
      }
      moveProjectEntryExclusive(next, targetDir);
      published = true;
      await writePersonalSkillsRegistry(ctx.configDir, { version: 1, skills: nextSkills });
      oldMoved = false;
      return { ...record, path: skillFile, pendingRestoreApproval: false, externallyModified: false };
    } catch (err) {
      if (published) moveProjectEntryExclusive(targetDir, next);
      if (oldMoved) {
        moveProjectEntryExclusive(previous, targetDir);
        oldMoved = false;
      }
      throw err;
    } finally {
      // If restoration itself failed, leave the previous version intact for recovery.
      if (!oldMoved) await moveToSystemTrash(stagingDir).catch(() => {});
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
    const { skillFile } = await resolveSafeSkillDir(ctx.configDir, rec.slug, personalSkillEntryFile(rec));
    const raw = await readFile(skillFile, "utf8");
    const parts = await readSkillShards(skillFile, rec.shards, "edit");
    if (rec.kind === "replication") {
      assertSkillSize(extractPersonalSkillBody(raw));
      checkReplicationBundle(raw, parts);
    }
    const shards = summarizeSkillShards(parts);
    const meta = parseSkillFrontmatter(raw, rec.slug);
    const nowIso = new Date().toISOString();
    const nextSkills = registry.skills.map((s) =>
      s.id === id
        ? {
            ...s,
            name: meta.name || s.name,
            description: meta.description || s.description,
            contentSha256: sha256Hex(raw),
            shards,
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
