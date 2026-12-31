import { randomUUID } from "node:crypto";
import { parseReplicationCommand } from "@veloom/shared/Replication.js";
import type { PromptAttachment, SessionGoalState } from "@veloom/shared/Types.js";
import { expandReplicationInputs } from "./ChatAttachments.js";

import type { MainRuntime } from "./MainRuntime.js";
import { editedReviewPrompt, forgetEditedReview } from "./PersonalSkillTool.js";
import { replicationGoalPrompt, startReplicationGoal } from "./ReplicationPrompt.js";

export async function prepareReplicationTurn(
  rt: MainRuntime,
  sessionId: string,
  projectRoot: string,
  text: string,
  binding: NonNullable<SessionGoalState["replication"]>,
  select: (inputMessageId?: string, supplementIds?: string[]) => ReadonlyMap<string, PromptAttachment>,
  protectedFilePatterns: string[] | undefined,
  signal: AbortSignal,
  anchorMessageId?: string | null
) {
  const command = parseReplicationCommand(text);
  if (command && anchorMessageId) binding = { ...binding, inputMessageId: anchorMessageId };
  signal.throwIfAborted();
  const goal = rt.goalDriver ? startReplicationGoal(rt.goalDriver, sessionId, text, binding) : undefined;
  const inputId = goal?.replication?.inputMessageId;
  const continuation = !command || (inputId && inputId !== anchorMessageId);
  const selected = select(continuation ? inputId : undefined, goal?.replication?.supplementIds);
  const inputs = await expandReplicationInputs(
    selected,
    projectRoot,
    rt.dataDir,
    protectedFilePatterns,
    signal,
    binding.mode === "replicate"
  );
  signal.throwIfAborted();
  const explicitTargets = new Set(
    [...selected].filter(([, file]) => file.replicationRole === "target").map(([path]) => path)
  );
  const runId = goal?.id ?? randomUUID();
  const remember = (files: Iterable<PromptAttachment>) => {
    if (goal)
      rt.goalDriver.rememberReplicationInputs(
        sessionId,
        runId,
        Array.from(files, (item) => item.id)
      );
  };
  if (continuation && selected.size) remember(selected.values());
  const scratch = rt.portableRuntimeService?.scratch;
  const copies = await scratch?.prepareInputCopies(sessionId, runId, inputs.paths, signal);
  const available = goal && continuation ? await scratch?.existingFiles(sessionId, runId) : undefined;
  const delivered =
    goal && continuation && binding.mode === "replay"
      ? rt.sessionWorkflows?.replicationDeliveries?.(sessionId, runId)
      : undefined;
  let reviewed = false;
  const prompt = [
    goal && replicationGoalPrompt(goal),
    binding.mode === "replicate" && editedReviewPrompt(sessionId, runId),
    goal?.lastProgressSummary && "上次进度：" + goal.lastProgressSummary,
    goal?.questionAnswers?.length ? "本任务的答复记录：" + JSON.stringify(goal.questionAnswers) : "",
    goal?.question ? "仍在等待答复的问题：" + JSON.stringify(goal.question) : "",
    delivered?.length
      ? "本期已向用户交付以下文件。结合上一轮核验结果和用户最新要求，只处理剩余事项。若已核验交付且没有新要求，立即以 complete 结束目标，不重复生成或发布。" +
        JSON.stringify(delivered)
      : "",
    available?.length
      ? "本任务已有草稿（仅文件名），复用已核实的进度，材料清单重列不代表新增或变更。" +
        (binding.mode === "replicate"
          ? "已暂存的参数对照表在任务目录的 .personal-skill-draft.json，独立彩排件在 rehearsal- 子目录。按已有进度检查差异，调整受影响的分片即可，不必重做盘点。"
          : "") +
        JSON.stringify(available)
      : "",
    "材料清单中 source 为源，target 为目标。优先采用用户指定角色与说明，未标出目标时依据结构判断。项目外单件授权仅覆盖所选文件。未能读取的材料请说明。",
    "用户指定项目内材料时可用 glob_project_files 查找。Python 可拼接下列项目根和相对路径读取：" + projectRoot,
    inputs.prompt,
    copies?.length
      ? "本机分析使用工作副本，Python 只读以下副本路径，原件路径仅作来源标识。" + JSON.stringify(copies)
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    runId,
    binding,
    paths: inputs.paths,
    roles: inputs.roles,
    explicitTargets,
    prompt,
    onReviewed() {
      reviewed = true;
    },
    async supplement(attachments: readonly PromptAttachment[]) {
      const added = new Map<string, PromptAttachment>();
      for (const item of attachments) if (item.path && item.kind === "file") added.set(item.path, item);
      if (!added.size) return "";
      const extra = await expandReplicationInputs(
        added,
        projectRoot,
        rt.dataDir,
        protectedFilePatterns,
        signal
      );
      const paths = await scratch?.prepareInputCopies(sessionId, runId, extra.paths, signal);
      signal.throwIfAborted();
      remember(added.values());
      for (const path of extra.paths) inputs.paths.add(path);
      for (const [path, role] of extra.roles) {
        if (role || !inputs.roles.has(path)) inputs.roles.set(path, role);
        if (role === "target") explicitTargets.add(path);
        else if (role === "source") explicitTargets.delete(path);
      }
      return [
        "用户本次附带的材料，按本轮意图判断是否属于当前任务，不要自动合并无关附件。",
        extra.prompt,
        paths?.length ? "本机 Python 使用以下副本路径：" + JSON.stringify(paths) : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
    async finish() {
      let current = goal && rt.goalDriver.getGoal(sessionId);
      if (reviewed && binding.mode === "replicate" && current?.id === runId && current.status === "active") {
        rt.goalDriver.updateGoal(sessionId, { expectedRevision: current.revision, status: "complete" });
        current = rt.goalDriver.getGoal(sessionId);
      }
      if (current?.id === runId && current.status !== "complete") return;
      if (current && current.id !== runId && rt.goalDriver.hasPendingRun(sessionId, runId)) return;
      forgetEditedReview(sessionId, runId);
      rt.sessionWorkflows?.retireReplicationTodos?.(sessionId, runId);
      await scratch?.finish(sessionId, runId).catch(() => {});
    },
  };
}
