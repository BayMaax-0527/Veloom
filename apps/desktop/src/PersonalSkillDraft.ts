import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { detectPersonalSkillSensitiveRisks } from "@veloom/config-store/StorePersonalSkills.js";
import {
  personalSkillChange,
  personalSkillSave,
  personalSkillToolInput,
} from "@veloom/shared/PersonalSkillSchemas.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type {
  PersonalSkillReviewDraft,
  PersonalSkillShardInput,
  SessionGoalState,
} from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";

// Both engines forward review requests to this process. Only batches of
// the same task need to wait for one another.
const pendingWrites = new Map<string, Promise<unknown>>();
function withDraft<T>(path: string, edit: () => Promise<T>) {
  const result = (pendingWrites.get(path) ?? Promise.resolve()).catch(() => {}).then(edit);
  pendingWrites.set(path, result);
  return result.finally(() => {
    if (pendingWrites.get(path) === result) pendingWrites.delete(path);
  });
}

export type ReviewContext = { sessionId: string; runId?: string; loomi?: boolean };
type Change = ReturnType<typeof personalSkillChange.parse>;

function combine(previous: Change, next: Change): Change {
  if (
    previous.overwriteManagedId &&
    next.overwriteManagedId &&
    previous.overwriteManagedId !== next.overwriteManagedId
  )
    throw new Error("请先完成本次草稿的审阅，再更新其他技能。");
  if (previous.mode && next.mode && previous.mode !== next.mode)
    throw new Error("同一份草稿不能同时创建和更新技能。");
  const shards = new Map(previous.shards?.map((part) => [part.name, part]));
  const removed = new Set(previous.removeShards);
  const writes = new Set<string>();
  for (const part of next.shards ?? []) {
    if (writes.has(part.name) || next.removeShards?.includes(part.name))
      throw new Error("同一分片不能重复提交或同时修改和删除。");
    writes.add(part.name);
    removed.delete(part.name);
    shards.set(part.name, { ...shards.get(part.name), ...part });
  }
  for (const name of next.removeShards ?? []) {
    shards.delete(name);
    removed.add(name);
  }
  return personalSkillChange.parse({
    ...previous,
    ...next,
    shards: [...shards.values()],
    removeShards: [...removed],
  });
}

export function changedPart(edited: PersonalSkillShardInput, original?: PersonalSkillShardInput) {
  return edited.contentMarkdown !== original?.contentMarkdown || edited.title !== original.title;
}

async function assemble(rt: MainRuntime, change: Change): Promise<PersonalSkillReviewDraft> {
  const old = change.overwriteManagedId
    ? await rt.configStore.readPersonalSkill(change.overwriteManagedId)
    : undefined;
  const { mode: _, ...merged } = combine(
    old
      ? {
          name: old.skill.name,
          description: old.skill.description,
          body: old.body,
          kind: old.skill.kind,
          targetFormat: old.skill.targetFormat,
          shards: old.shards,
        }
      : {},
    change
  );
  if (!merged.name || !merged.description || !merged.body)
    throw new Error("请补齐技能名称、简介和总纲后再提交审阅。");
  const draft = personalSkillSave.parse(merged);
  if (draft.kind !== "replication" && draft.body.trim().length < 16)
    throw new Error("技能步骤正文过短，请整理清楚适用条件、步骤与输出规范。");
  const before = new Map(old?.shards?.map((part) => [part.name, part]));
  const changedShards = draft.shards
    ?.filter((part) => old?.changedShards?.includes(part.name) || changedPart(part, before.get(part.name)))
    .map((part) => part.name);
  const risks = detectPersonalSkillSensitiveRisks(
    [
      draft.name,
      draft.description,
      draft.body,
      ...(draft.shards ?? []).flatMap((part) => [part.title, part.contentMarkdown]),
    ].join("\n")
  );
  return { ...draft, risks, changedShards, bodyChanged: old?.bodyChanged || draft.body !== old?.body };
}

// Keep staged changes with this task's existing scratch files, including while
// the user is answering questions. Release the lock before showing the editor.
export async function preparePersonalSkillDraft(
  rt: MainRuntime,
  args: Record<string, unknown>,
  replication?: SessionGoalState["replication"],
  context?: ReviewContext,
  signal?: AbortSignal
) {
  const { stageOnly, stepsMarkdown, ...change } = personalSkillToolInput.parse(args);
  const next: Change = stepsMarkdown === undefined ? change : { ...change, body: stepsMarkdown };
  function assertTarget(change: Change) {
    if (
      change.overwriteManagedId &&
      (change.mode === "create" ||
        (replication?.skillId && change.overwriteManagedId !== replication.skillId))
    )
      throw new Error("更新目标与所选技能不一致。");
  }
  assertTarget(next);
  function bind(prior: Change) {
    assertTarget(prior);
    const bound = combine(prior, next);
    if (replication) bound.kind = "replication";
    if (bound.mode === "update" || bound.overwriteManagedId) {
      bound.mode = "update";
      bound.overwriteManagedId ??= replication?.skillId;
      if (!bound.overwriteManagedId) throw new Error("请指定需要更新的受管技能。");
    }
    return bound;
  }
  const scratch = rt.portableRuntimeService?.scratch;
  if (!context?.runId || !scratch) {
    if (stageOnly) throw new Error("分批暂存需要当前任务。");
    return assemble(rt, bind({}));
  }
  const lease = await scratch.acquire(context.sessionId, context.runId);
  const file = join(lease.dir, ".personal-skill-draft.json");
  try {
    return await withDraft(file, async () => {
      signal?.throwIfAborted();
      const info = await lstat(file).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        return null;
      });
      if (info && !info.isFile()) throw new Error("技能草稿文件异常。");
      const prior = info ? personalSkillChange.parse(JSON.parse(await readFile(file, "utf8"))) : {};
      const combined = bind(prior);
      if (stageOnly) {
        await writeStateJson(file, combined);
        return { staged: true, shards: combined.shards?.map((part) => part.name) };
      }
      const draft = await assemble(rt, combined);
      signal?.throwIfAborted();
      if (info) await moveToSystemTrash(file);
      return draft;
    });
  } finally {
    lease.release();
  }
}
