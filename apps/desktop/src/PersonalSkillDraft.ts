import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  detectPersonalSkillSensitiveRisks,
  normalizeSkillName,
} from "@veloom/config-store/StorePersonalSkills.js";
import {
  personalSkillChange,
  personalSkillSave,
  personalSkillToolInput,
  rehearsalFiles,
} from "@veloom/shared/PersonalSkillSchemas.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type {
  PersonalSkillReviewDraft,
  PersonalSkillShardInput,
  SessionGoalState,
} from "@veloom/shared/Types.js";
import { z } from "zod";
import type { MainRuntime } from "./MainRuntime.js";
import type { RehearsalResult } from "./RehearsalTypes.js";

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

export type RehearseFiles = ReturnType<typeof rehearsalFiles.parse>;
export type ReviewContext = {
  sessionId: string;
  runId?: string;
  loomi?: boolean;
  rehearsalInputs?: RehearseFiles;
  rehearse?: (draft: PersonalSkillReviewDraft, files: RehearseFiles) => Promise<RehearsalResult>;
};
export function ruleRevision(draft: PersonalSkillReviewDraft) {
  return createHash("sha256")
    .update(
      JSON.stringify([draft.body, draft.targetFormat, draft.shards?.map((s) => [s.name, s.contentMarkdown])])
    )
    .digest("hex");
}

const stagedChange = personalSkillChange.extend({
  rehearsalFiles: rehearsalFiles.optional(),
  generatedRevision: z.string().optional(),
});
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
  if (old && change.kind && (old.skill.kind ?? "general") !== change.kind)
    throw new Error("普通技能与参数对照表不能相互覆盖。");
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
    throw new Error(
      change.kind === "replication"
        ? "请补齐工作名称、简介和参数对照表后再提交审阅。"
        : "请补齐技能名称、简介和总纲后再提交审阅。"
    );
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
  const { stageOnly, stepsMarkdown, referenceMarkdown, parametersMarkdown, rehearse, ...change } =
    personalSkillToolInput.parse(args);
  const body = referenceMarkdown ?? stepsMarkdown;
  const next: Change = body === undefined ? change : { ...change, body };
  if (parametersMarkdown !== undefined)
    next.shards = [{ name: "parameters", contentMarkdown: parametersMarkdown }, ...(next.shards ?? [])];
  if (replication || referenceMarkdown !== undefined || parametersMarkdown !== undefined) {
    if (next.kind === "general") throw new Error("普通技能与参数对照表不能相互覆盖。");
    next.kind = "replication";
  }
  if (rehearse && !context?.rehearse) throw new Error("请在提炼任务里使用独立彩排。");
  function assertTarget(change: Change) {
    if (
      change.overwriteManagedId &&
      (change.mode === "create" ||
        (replication?.skillId && change.overwriteManagedId !== replication.skillId))
    )
      throw new Error("更新目标与所选技能不一致。");
  }
  assertTarget(next);
  async function bind(prior: Change) {
    assertTarget(prior);
    const bound = combine(prior, next);
    if (bound.mode === "update" || bound.overwriteManagedId) {
      if (stepsMarkdown !== undefined) bound.kind ??= "general";
      bound.mode = "update";
      bound.overwriteManagedId ??= replication?.skillId;
      // A follow-up after the goal has finished can carry only a name. Use the merged draft's kind.
      if (!bound.overwriteManagedId && bound.name) {
        const name = normalizeSkillName(bound.name);
        const matches = (await rt.configStore.listManagedPersonalSkills()).filter(
          (s) => normalizeSkillName(s.name) === name && (!bound.kind || (s.kind ?? "general") === bound.kind)
        );
        if (matches.length === 1) bound.overwriteManagedId = matches[0]!.id;
        else if (matches.length > 1) throw new Error("请指定要更新的是普通技能还是参数对照表。");
      }
      if (!bound.overwriteManagedId)
        throw new Error(
          bound.kind === "replication" ? "未找到要更新的参数对照表。" : "请指定需要更新的受管技能。"
        );
    }
    return bound;
  }
  const scratch = rt.portableRuntimeService?.scratch;
  if (!context?.runId || !scratch) {
    if (stageOnly) throw new Error("分批暂存需要当前任务。");
    return assemble(rt, await bind({}));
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
      const {
        generatedRevision,
        rehearsalFiles: previousFiles,
        ...prior
      } = info ? stagedChange.parse(JSON.parse(await readFile(file, "utf8"))) : {};
      const combined = await bind(prior);
      if (stageOnly) {
        await writeStateJson(file, { ...combined, generatedRevision, rehearsalFiles: previousFiles });
        return { staged: true, shards: combined.shards?.map((part) => part.name) };
      }
      const draft = await assemble(rt, combined);
      signal?.throwIfAborted();
      if (context.rehearse && !draft.overwriteManagedId && replication?.mode === "replicate") {
        if (!draft.shards?.some((part) => part.name === "parameters" && part.contentMarkdown.trim())) {
          await writeStateJson(file, { ...combined, rehearsalFiles: rehearse ?? previousFiles });
          return {
            staged: true,
            next: "已暂存核心复刻逻辑。用 parametersMarkdown 补入原件可核实的参考参数，再独立彩排。",
          };
        }
        const revision = ruleRevision(draft);
        const inputs = rehearse ?? previousFiles ?? {};
        context.rehearsalInputs = inputs;
        if (rehearse || revision !== generatedRevision) {
          await writeStateJson(file, { ...combined, rehearsalFiles: inputs });
          const result = await context.rehearse(draft, inputs);
          signal?.throwIfAborted();
          if (result.files.length)
            await writeStateJson(file, { ...combined, rehearsalFiles: inputs, generatedRevision: revision });
          return {
            staged: true,
            rehearsal: result,
            next: result.files.length
              ? "仅暂存。与原件和来源逐项比对，确认后用同一工具省略 rehearse 提交审阅。"
              : "没有生成彩排件。先核对生成过程和材料，查明原因后重试。",
          };
        }
      }
      if (info) await moveToSystemTrash(file);
      return draft;
    });
  } finally {
    lease.release();
  }
}
