import { randomUUID } from "node:crypto";
import {
  alternatePersonalSkillSlug,
  PERSONAL_SKILLS_REGISTRY_FILE,
  type PersistedPersonalSkillRecord,
  type PersistedPersonalSkillsRegistry,
  personalSkillEntryFile,
  sanitizePersonalSkillSlug,
} from "@veloom/config-store/StorePersonalSkills.js";
import { parseSkillFrontmatter } from "@veloom/config-store/StorePluginFs.js";
import { assertPersonalSkillShards, sha256Hex } from "@veloom/config-store/StoreSkillShards.js";
import { MAX_SKILL_SHARD_BYTES } from "@veloom/shared/PersonalSkillShards.js";
import {
  existingFile,
  type FileChange,
  readDirectory,
  readOptional,
  resolveUnder,
  safeSegment,
} from "./BackupFiles.js";

export const skillRegistryEntry = "config/" + PERSONAL_SKILLS_REGISTRY_FILE;

function records(data?: Buffer): PersistedPersonalSkillRecord[] {
  if (!data) return [];
  try {
    const parsed = JSON.parse(data.toString("utf8")) as Partial<PersistedPersonalSkillsRegistry>;
    return Array.isArray(parsed?.skills)
      ? parsed.skills.filter(
          (item) =>
            item &&
            typeof item.id === "string" &&
            typeof item.slug === "string" &&
            typeof item.name === "string" &&
            typeof item.contentSha256 === "string"
        )
      : [];
  } catch {
    // restoreConfig separately preserves a damaged local registry before replacement.
    return [];
  }
}

const shardPath = (slug: string, name: string) => "skills/" + slug + "/shards/" + name + ".md";

// An otherwise excluded basename (e.g. tokens.md) is only eligible as a declared Markdown shard.
export function backupShardEntries(registry?: Buffer): Set<string> {
  const paths = new Set<string>();
  for (const skill of records(registry)) {
    assertPersonalSkillShards(skill.shards);
    if (!skill.shards?.length && skill.kind !== "replication") continue;
    if (!safeSegment(skill.slug)) throw new Error("备份中的个人技能目录名无效");
    for (const shard of skill.shards ?? []) paths.add("config/" + shardPath(skill.slug, shard.name));
  }
  return paths;
}

export function verifyBackupShards(entries: Set<string>, archive: Map<string, Buffer>): void {
  for (const name of entries) {
    const bytes = archive.get(name);
    if (!bytes) throw new Error("备份中缺少分片：" + name);
    if (bytes.length > MAX_SKILL_SHARD_BYTES) throw new Error("备份中的分片超过 48 KiB：" + name);
  }
  for (const record of records(archive.get(skillRegistryEntry))) {
    if (!record.shards?.length && record.kind !== "replication") continue;
    const main = "config/skills/" + record.slug + "/" + personalSkillEntryFile(record);
    if (!archive.has(main))
      throw new Error(
        (record.kind === "replication" ? "备份中缺少参数对照表：" : "备份中缺少技能总纲：") + main
      );
  }
}

export interface PersonalSkillRestoreRouting {
  moves: Map<string, string>;
  obsoleteEntryRels: string[];
}

// Two profiles can independently use the same directory for different skills or kinds.
// Route the entire incoming folder before comparing its bytes with any local file.
export function routePersonalSkillRestore(
  config: string,
  archive: Map<string, Buffer>,
  encrypted: boolean
): PersonalSkillRestoreRouting {
  const hasRegistryEntry = archive.has(skillRegistryEntry);
  const incoming = records(archive.get(skillRegistryEntry));
  const moves = new Map<string, string>();
  const obsoleteEntryRels: string[] = [];
  const local = records(readOptional(resolveUnder(config, PERSONAL_SKILLS_REGISTRY_FILE)));
  const incomingIds = new Set(incoming.map((s) => s.id));
  const keptLocal = local.filter((s) => !incomingIds.has(s.id));

  if (!incoming.length) {
    if (encrypted && hasRegistryEntry && keptLocal.length > 0) {
      archive.set(skillRegistryEntry, Buffer.from(JSON.stringify({ version: 1, skills: keptLocal })));
    }
    return { moves, obsoleteEntryRels };
  }

  const bySlug = new Map(local.map((s) => [s.slug, s]));
  const byId = new Map(local.map((s) => [s.id, s]));
  const usedSlugs = new Set<string>(keptLocal.map((s) => s.slug));
  const unmanagedSlugs = new Set<string>();
  for (const entry of readDirectory(resolveUnder(config, "skills", true))) {
    if (!entry.isDirectory() || bySlug.has(entry.name)) continue;
    const hasSkill = existingFile(resolveUnder(config, `skills/${entry.name}/SKILL.md`));
    const hasRef = existingFile(resolveUnder(config, `skills/${entry.name}/REFERENCE.md`));
    if (hasSkill || hasRef) unmanagedSlugs.add(entry.name);
  }

  for (const item of incoming) {
    const previous = byId.get(item.id);
    const reference = item.kind === "replication";
    if (previous && reference !== (previous.kind === "replication"))
      throw new Error("同一标识下的普通技能与参数对照表不能相互覆盖。");
    const occupant = bySlug.get(item.slug);
    const conflict =
      usedSlugs.has(item.slug) || (occupant ? occupant.id !== item.id : unmanagedSlugs.has(item.slug));

    let finalSlug = item.slug;
    if (conflict) {
      let candidate =
        previous &&
        previous.slug !== item.slug &&
        !usedSlugs.has(previous.slug) &&
        !unmanagedSlugs.has(previous.slug)
          ? previous.slug
          : alternatePersonalSkillSlug(item.slug);
      const baseStem = sanitizePersonalSkillSlug(item.slug).replace(/-\d+$/, "").slice(0, 42) || "skill";
      let n = 2;
      while (
        usedSlugs.has(candidate) ||
        unmanagedSlugs.has(candidate) ||
        (bySlug.has(candidate) && bySlug.get(candidate)?.id !== item.id)
      ) {
        n += 1;
        candidate = `${baseStem}-${n}`;
      }
      moves.set(item.slug, candidate);
      item.slug = candidate;
      finalSlug = candidate;
    }
    usedSlugs.add(finalSlug);

    const activeEntry = personalSkillEntryFile(item);
    const siblingEntry = activeEntry === "REFERENCE.md" ? "SKILL.md" : "REFERENCE.md";
    const siblingRel = `skills/${finalSlug}/${siblingEntry}`;
    if (
      previous &&
      previous.slug === finalSlug &&
      !archive.has(`config/${siblingRel}`) &&
      existingFile(resolveUnder(config, siblingRel))
    ) {
      obsoleteEntryRels.push(siblingRel);
    }
  }

  if (moves.size > 0 || (encrypted && hasRegistryEntry && keptLocal.length > 0)) {
    const mergedSkills = encrypted ? [...incoming, ...keptLocal] : incoming;
    archive.set(skillRegistryEntry, Buffer.from(JSON.stringify({ version: 1, skills: mergedSkills })));
  }
  return { moves, obsoleteEntryRels };
}

// Check the bytes about to be published, including any local unredacted originals retained
// by the merge. An unsigned registry alone cannot approve a changed file.
export function planRestoredPersonalSkills(config: string, changes: FileChange[], encrypted: boolean): void {
  const registry = changes.find((c) => c.root === config && c.rel === PERSONAL_SKILLS_REGISTRY_FILE);
  const files = new Map(
    changes.filter((c) => c.root === config && c.rel.startsWith("skills/")).map((c) => [c.rel, c.contents])
  );
  if (!registry && !files.size) return;
  const localFile = (rel: string) => readOptional(resolveUnder(config, rel));
  const local = records(localFile(PERSONAL_SKILLS_REGISTRY_FILE));
  const localBySlug = new Map(local.map((s) => [s.slug, s]));
  const planned = registry ? records(registry.contents) : local;
  const bySlug = new Map(planned.map((s) => [s.slug, s]));
  let changed = false;
  if (!encrypted) {
    for (const [rel, contents] of files) {
      const slug = /^skills\/([^/]+)\/(?:SKILL|REFERENCE)\.md$/.exec(rel)?.[1];
      if (!slug) continue;
      const existing = bySlug.get(slug);
      if (rel !== "skills/" + slug + "/" + personalSkillEntryFile(existing)) continue;
      const previous = localBySlug.get(slug);
      const digest = sha256Hex(contents);
      if (
        localFile(rel)?.equals(contents) &&
        (!previous ||
          (previous.enabled && !previous.pendingRestoreApproval && previous.contentSha256 === digest)) &&
        (!existing || existing.contentSha256 === digest)
      )
        continue;
      const meta = parseSkillFrontmatter(contents.toString("utf8"), slug);
      const now = new Date().toISOString();
      bySlug.set(slug, {
        ...existing,
        id: existing?.id ?? "ps:" + sanitizePersonalSkillSlug(slug) + ":" + randomUUID().slice(0, 8),
        slug,
        name: meta.name || existing?.name || slug,
        description: meta.description || existing?.description || "",
        enabled: false,
        pendingRestoreApproval: true,
        contentSha256: digest,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      changed = true;
    }
  }
  for (const [slug, rec] of bySlug) {
    if (!rec.enabled || rec.pendingRestoreApproval) continue;
    if (encrypted && !rec.shards?.length && rec.kind !== "replication") continue;
    assertPersonalSkillShards(rec.shards);
    function matches(rel: string, digest: string, size?: number): boolean {
      const staged = files.get(rel);
      const original = encrypted && staged ? undefined : localFile(rel);
      const bytes = staged ?? original;
      return (
        !!bytes &&
        (size === undefined || size === bytes.length) &&
        sha256Hex(bytes) === digest &&
        (encrypted || !!original?.equals(bytes))
      );
    }
    if (
      !matches("skills/" + slug + "/" + personalSkillEntryFile(rec), rec.contentSha256) ||
      rec.shards?.some((s) => !matches(shardPath(slug, s.name), s.sha256, s.sizeBytes))
    ) {
      bySlug.set(slug, { ...rec, enabled: false, pendingRestoreApproval: true });
      changed = true;
    }
  }
  if (!changed) return;
  const contents = Buffer.from(JSON.stringify({ version: 1, skills: [...bySlug.values()] }, null, 2));
  if (registry) registry.contents = contents;
  else changes.push({ root: config, rel: PERSONAL_SKILLS_REGISTRY_FILE, contents, executable: false });
}
