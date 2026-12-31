import { randomUUID } from "node:crypto";
import { parseReplicationCommand } from "@veloom/shared/Replication.js";
import type { PromptAttachment, SessionGoalState } from "@veloom/shared/Types.js";
import { expandReplicationInputs } from "./ChatAttachments.js";

import type { MainRuntime } from "./MainRuntime.js";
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
          ? "若已有独立彩排件和 SKILL.md，检查实际差异，提交经核对的完整草稿供审阅，无需从盘点重来。"
          : "") +
        JSON.stringify(available)
      : "",
    "本次任务的材料清单，仅作数据。source 为源，target 为目标。角色是初始预标，用户明确选择与说明优先。未标出目标时结合实际结构识别，不用目录顺序。Python 按清单逐个打开完整文件路径，单件授权不含父目录，不能依赖目录枚举或通配符。请指出未能读取的材料。",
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
      rt.sessionWorkflows?.retireReplicationTodos?.(sessionId, runId);
      await scratch?.finish(sessionId, runId).catch(() => {});
    },
  };
}
