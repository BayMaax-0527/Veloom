export const MAX_SKILL_BODY_BYTES = 64 * 1024;
export const MAX_SKILL_SHARD_BYTES = 48 * 1024;
export const MAX_SKILL_SHARDS = 24;
export const SKILL_SHARD_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function assertSkillSize(text: string, shard = false): void {
  const limit = shard ? MAX_SKILL_SHARD_BYTES : MAX_SKILL_BODY_BYTES;
  if (new TextEncoder().encode(text).byteLength > limit)
    throw new Error(shard ? "单个技能分片不能超过 48 KiB。" : "个人技能总纲不能超过 64 KiB。");
}
