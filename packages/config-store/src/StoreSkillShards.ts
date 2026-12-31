import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  assertSkillSize,
  MAX_SKILL_SHARD_BYTES,
  MAX_SKILL_SHARDS,
  SKILL_SHARD_NAME,
} from "@veloom/shared/PersonalSkillShards.js";
import type {
  PersonalSkillShard,
  PersonalSkillShardInput,
  SavePersonalSkillInput,
} from "@veloom/shared/Types.js";
import { assertNoSymlinksUnder } from "./StorePluginFs.js";

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function assertShardName(name: string): void {
  if (typeof name !== "string" || !SKILL_SHARD_NAME.test(name)) throw new Error("个人技能分片名无效");
}

export function assertPersonalSkillShards(
  shards: unknown
): asserts shards is PersonalSkillShard[] | undefined {
  if (shards === undefined) return;
  if (!Array.isArray(shards) || shards.length > MAX_SKILL_SHARDS) throw new Error("分片目录无效或超过 24 片");
  const names = new Set<string>();
  for (const item of shards) {
    assertShardName(item?.name);
    if (
      names.has(item.name) ||
      (item.title !== undefined && typeof item.title !== "string") ||
      !Number.isInteger(item.sizeBytes) ||
      item.sizeBytes < 0 ||
      item.sizeBytes > MAX_SKILL_SHARD_BYTES ||
      typeof item.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.sha256)
    ) {
      throw new Error("技能分片目录含重名或无效摘要");
    }
    names.add(item.name);
  }
}

export function sameSkillShards(a: PersonalSkillShard[] = [], b: PersonalSkillShard[] = []): boolean {
  return (
    a.length === b.length &&
    a.every((item, i) => {
      const other = b[i];
      return (
        item.name === other.name &&
        item.title === other.title &&
        item.sizeBytes === other.sizeBytes &&
        item.sha256 === other.sha256
      );
    })
  );
}

export function summarizeSkillShards(shards: PersonalSkillShardInput[]): PersonalSkillShard[] | undefined {
  if (!shards.length) return;
  const summary = shards.map(({ name, title, contentMarkdown }) => {
    assertSkillSize(contentMarkdown, true);
    return {
      name,
      ...(title !== undefined ? { title } : {}),
      sizeBytes: Buffer.byteLength(contentMarkdown),
      sha256: sha256Hex(contentMarkdown),
    };
  });
  assertPersonalSkillShards(summary);
  return summary;
}

// The caller has already checked the complete skill directory for symlinks.
async function readShard(skillFile: string, entry: PersonalSkillShard, verify: boolean): Promise<Buffer> {
  const path = join(dirname(skillFile), "shards", entry.name + ".md");
  if (!(await lstat(path).catch(() => null))?.isFile())
    throw new Error(`技能分片「${entry.name}」丢失或不可读`);
  const bytes = await readFile(path);
  if (verify && (bytes.length !== entry.sizeBytes || sha256Hex(bytes) !== entry.sha256)) {
    throw new Error(`技能分片「${entry.name}」已被外部修改，请核对后重新保存`);
  }
  return bytes;
}

// Catalog checks only hash bytes. Only an explicit edit may read unapproved text.
export async function readSkillShards(
  skillFile: string,
  manifest: PersonalSkillShard[] = [],
  include?: { name: string } | "edit"
): Promise<PersonalSkillShardInput[]> {
  assertPersonalSkillShards(manifest);
  await assertNoSymlinksUnder(dirname(skillFile));
  if (include && include !== "edit") assertShardName(include.name);
  const contents: PersonalSkillShardInput[] = [];
  for (const item of manifest) {
    const bytes = await readShard(skillFile, item, include !== "edit");
    if (include === "edit" || include?.name === item.name) {
      contents.push({
        name: item.name,
        ...(item.title !== undefined ? { title: item.title } : {}),
        contentMarkdown: bytes.toString("utf8"),
      });
    }
  }
  return contents;
}

export async function mergeSkillShards(
  skillFile: string,
  previous: PersonalSkillShard[] = [],
  input: SavePersonalSkillInput
): Promise<PersonalSkillShardInput[]> {
  assertPersonalSkillShards(previous);
  const updates = new Map<string, PersonalSkillShardInput>();
  const removed = new Set(input.removeShards);
  for (const name of removed) assertShardName(name);
  for (const update of input.shards ?? []) {
    assertShardName(update.name);
    if (removed.has(update.name) || updates.has(update.name))
      throw new Error("同一分片不能重复提交或同时修改和删除");
    updates.set(update.name, update);
  }
  const result: PersonalSkillShardInput[] = [];
  for (const entry of previous) {
    if (removed.has(entry.name)) continue;
    const update = updates.get(entry.name);
    const contentMarkdown = update
      ? update.contentMarkdown
      : (await readShard(skillFile, entry, true)).toString("utf8");
    result.push({ name: entry.name, title: update?.title ?? entry.title, contentMarkdown });
    updates.delete(entry.name);
  }
  return [...result, ...updates.values()];
}

export async function writeSkillShards(dir: string, shards: PersonalSkillShardInput[]): Promise<void> {
  if (!shards.length) return;
  await mkdir(join(dir, "shards"));
  for (const shard of shards) {
    await writeFile(join(dir, "shards", shard.name + ".md"), shard.contentMarkdown, { flag: "wx" });
  }
}
