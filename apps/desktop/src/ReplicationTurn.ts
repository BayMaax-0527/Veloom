import { randomUUID } from "node:crypto";
import { parseReplicationCommand } from "@veloom/shared/Replication.js";
import type { MessageRecord, PromptAttachment, SessionGoalState } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { editedReviewPrompt, forgetEditedReview } from "./PersonalSkillTool.js";
import { collectRunInputs, type ReplicationFile } from "./ReplicationFiles.js";
import { replicationGoalPrompt, startReplicationGoal, materialKey } from "./ReplicationPrompt.js";

export async function prepareReplicationTurn(
  rt: MainRuntime,
  sessionId: string,
  projectRoot: string,
  text: string,
  binding: NonNullable<SessionGoalState["replication"]>,
  select: (
    inputMessageId?: string,
    supplementIds?: string[],
    currentOnly?: boolean
  ) => ReadonlyMap<string, PromptAttachment>,
  protectedFilePatterns: string[] | undefined,
  signal: AbortSignal,
  anchorMessageId?: string | null,
  materialHistory?: readonly MessageRecord[]
) {
  const command = parseReplicationCommand(text);
  if (command && anchorMessageId) binding = { ...binding, inputMessageId: anchorMessageId };
  signal.throwIfAborted();
  const driver = rt.goalDriver;
  const previous = command && driver?.findWaitingReplication?.(sessionId, binding.mode, binding.skillId);
  let goal: SessionGoalState | undefined;
  let runId: string = randomUUID();
  const load = (
    items: ReadonlyMap<string, PromptAttachment>,
    records: ReplicationFile[],
    current?: ReplicationFile[]
  ) =>
    collectRunInputs(
      items,
      records,
      projectRoot,
      rt.dataDir,
      protectedFilePatterns,
      signal,
      binding.mode === "replicate",
      materialHistory,
      current
    );
  const scratch = rt.portableRuntimeService?.scratch;
  // Validate inputs before committing a new goal to SQLite, so pre-turn aborts or read errors
  // never leave an orphaned active goal or leaked scratch. Only load a saved goal's files
  // AFTER `startReplicationGoal` resolves the exact target goal ID.
  const preFresh = select(binding.inputMessageId, undefined, Boolean(command));
  const preInputs = await load(preFresh, []);
  signal.throwIfAborted();
  const prevGoal = driver ? driver.getGoal?.(sessionId) : null;
  goal = (driver ? startReplicationGoal(driver, sessionId, text, binding) : undefined) ?? undefined;
  runId = goal?.id ?? runId;
  const createdNewGoal = Boolean(goal && goal.id !== prevGoal?.id);
  const conflict = previous && previous.id !== runId ? previous : undefined;
  driver?.bindReplicationTurn?.(signal, runId);
  let inputs = preInputs;
  let copies: { source: string; path: string }[] | undefined;
  let prior: ReplicationFile[] | undefined;
  try {
    prior = goal && driver.replicationFiles?.(sessionId, runId);
    if (prior) {
      const goalFresh = select(goal?.replication?.inputMessageId, goal?.replication?.supplementIds, true);
      inputs = await load(goalFresh, prior);
    } else if (
      goal &&
      (goal.replication?.inputMessageId !== binding.inputMessageId || goal.replication?.supplementIds?.length)
    ) {
      const goalFresh = select(
        goal?.replication?.inputMessageId,
        goal?.replication?.supplementIds,
        Boolean(command)
      );
      inputs = await load(goalFresh, []);
    }
    signal.throwIfAborted();
    if (goal && inputs.records.length) driver.saveReplicationFiles?.(sessionId, runId, inputs.records);
    copies = await scratch?.prepareInputCopies(sessionId, runId, inputs.paths, signal);
  } catch (err) {
    if (createdNewGoal) {
      driver?.clearGoal?.(sessionId);
      await scratch?.finish(sessionId, runId).catch(() => {});
    }
    throw err;
  }
  function remember() {
    signal.throwIfAborted();
    if (goal && inputs.records.length) driver.saveReplicationFiles?.(sessionId, runId, inputs.records);
  }
  let reviewed = false;
  async function describe(continuation: boolean, copies: { source: string; path: string }[] | undefined) {
    const available = goal && continuation ? await scratch?.existingFiles(sessionId, runId) : undefined;
    const delivered =
      goal && continuation && binding.mode === "replay"
        ? rt.sessionWorkflows?.replicationDeliveries?.(sessionId, runId)
        : undefined;
    return [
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
            ? "可用 veloom_run_python 在本任务目录读取 .personal-skill-draft.json 和 rehearsal- 子目录中的彩排件。尚未入库的草稿用原保存工具直接传改动字段。复用已有盘点，检查剩余差异。"
            : "") +
          JSON.stringify(available)
        : "",
      "材料清单中 source 为源，target 为目标。优先采用用户指定角色与说明，未标出目标时依据结构判断。项目外单件授权仅覆盖所选文件。未能读取的材料请说明。",
      "用户指定项目内材料时可用 glob_project_files 查找。Python 可拼接下列项目根和相对路径读取：" +
        projectRoot,
      inputs.prompt,
      copies?.length
        ? "本机分析使用工作副本，Python 只读以下副本路径，原件路径仅作来源标识。" + JSON.stringify(copies)
        : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  const prompt = [
    conflict &&
      "本会话另有一项等待中的同类工作：" +
        JSON.stringify({
          id: conflict.id,
          objective: conflict.objective,
          progress: conflict.lastProgressSummary,
        }) +
        "。先按用户本次意图区分。另一期或独立工作直接按本次材料执行，不接入等待任务。若是对这项工作的继续、答复或补件，在读写文件之前先调用 veloom_update_goal({expectedRevision:" +
        goal?.revision +
        ", resumeRunId:" +
        JSON.stringify(conflict.id) +
        "})，以返回的原目标、材料、问题和进度继续，不需用户再确认。",
    await describe(!command || Boolean(prior), copies),
  ]
    .filter(Boolean)
    .join("\n");
  return {
    get runId() {
      return runId;
    },
    get documentScratchDir() {
      return binding.mode === "replicate" ? scratch?.path(sessionId, runId) : undefined;
    },
    binding,
    paths: inputs.paths,
    roles: inputs.roles,
    get records() {
      return inputs.records;
    },
    explicitTargets: inputs.explicitTargets,
    prompt,
    async resumeWaiting(waitingId: string, expectedRevision: number) {
      if (
        !conflict ||
        conflict.id !== waitingId ||
        !goal ||
        expectedRevision !== goal.revision ||
        goal.id !== runId
      )
        return;
      // Revalidate in isolation before the CAS. A clear/pause during disk reads
      // must not bring back either the old grant or a cancelled turn.
      const previousInputs =
        driver.replicationFiles(sessionId, waitingId) ??
        (await load(select(conflict.replication?.inputMessageId, conflict.replication?.supplementIds), []))
          .records;
      // Steers can add files after the command, including during revalidation.
      let current: ReplicationFile[];
      let combined: typeof inputs;
      do {
        current = inputs.records;
        combined = await load(new Map(), previousInputs, current);
      } while (current !== inputs.records);
      signal.throwIfAborted();
      const restored = driver.returnToWaiting(sessionId, runId, expectedRevision, waitingId);
      if (!restored) return;
      const temporary = runId;
      goal = restored;
      runId = restored.id;
      driver.bindReplicationTurn(signal, runId);
      inputs.paths.clear();
      inputs.roles.clear();
      inputs.explicitTargets.clear();
      for (const [path, role] of combined.roles) {
        inputs.paths.add(path);
        inputs.roles.set(path, role);
      }
      for (const path of combined.explicitTargets) inputs.explicitTargets.add(path);
      inputs.records = combined.records;
      inputs.prompt = combined.prompt;
      remember();
      await scratch?.finish(sessionId, temporary).catch(() => {});
      const restoredCopies = await scratch?.prepareInputCopies(sessionId, runId, inputs.paths, signal);
      return { goal, context: await describe(true, restoredCopies) };
    },
    onReviewed() {
      reviewed = true;
    },
    async supplement(attachments: readonly PromptAttachment[]) {
      const added = new Map<string, PromptAttachment>();
      for (const item of attachments)
        if (item.path && item.kind === "file") added.set(materialKey(item), item);
      if (!added.size) return "";
      const touched = new Set(attachments.map((item) => item.path));
      const extra = await load(
        added,
        inputs.records.filter((file) => touched.has(file.path))
      );
      const owner = runId;
      let paths = await scratch?.prepareInputCopies(sessionId, owner, extra.paths, signal);
      // Resuming retires the temporary run, including its working copies.
      if (owner !== runId) paths = await scratch?.prepareInputCopies(sessionId, runId, extra.paths, signal);
      inputs.records = [
        ...inputs.records.filter((file) => !extra.paths.has(file.path)),
        ...extra.records.filter((file) => extra.paths.has(file.path)),
      ];
      remember();
      for (const [path, role] of extra.roles) {
        inputs.paths.add(path);
        inputs.roles.set(path, role);
        if (extra.explicitTargets.has(path)) inputs.explicitTargets.add(path);
        else inputs.explicitTargets.delete(path);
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
