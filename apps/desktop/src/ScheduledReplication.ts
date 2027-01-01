import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type {
  PermissionPolicy,
  PromptAttachment,
  ScheduledTaskRunRecord,
  SessionDeliverableItem,
} from "@veloom/shared/Types.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { ASK_USER_TOOL_NAME, PRESENT_FILES_TOOL_NAME } from "./AgentWorkflowSchemas.js";
import { resolvePresentableFile } from "./AgentWorkflowTools.js";
import { expandReplicationInputs } from "./ChatAttachments.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import type { MainRuntime } from "./MainRuntime.js";
import { hasNativeFileSandbox } from "./OsSandboxRunner.js";
import type { ScheduledRunContext } from "./Scheduler.js";

// A project scan observes concurrent writes as well as tool output. Only a
// presented file or a link to a file written by the run identifies a delivery.
function linkedPaths(root: string, output: string) {
  const paths = new Set<string>();
  function visit(node: Nodes) {
    if (node.type === "link") {
      const href = node.url.replace(/^sandbox:/i, "").split("#", 1)[0];
      if (!href || (/^(?!file:)[a-z][a-z0-9+.-]+:/i.test(href) && !/^[a-z]:[\\/]/i.test(href))) return;
      try {
        paths.add(resolve(root, /^file:/i.test(href) ? fileURLToPath(href) : decodeURIComponent(href)));
      } catch {
        // Malformed links remain text in the original result.
      }
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  if (output) visit(fromMarkdown(output));
  return paths;
}

function deliveryPaths(root: string, run: ScheduledTaskRunRecord) {
  const result = new Map<string, string>();
  const state = run.replication;
  for (const file of state?.files ?? []) result.set(normalizePathForCompare(file.path), file.relativePath);
  if (state?.generated?.length) {
    const written = new Set(state.generated.map((p) => normalizePathForCompare(p)));
    for (const path of linkedPaths(root, run.output ?? "")) {
      const key = normalizePathForCompare(path);
      if (written.has(key)) result.set(key, relative(root, path).split(sep).join("/"));
    }
  }
  return result;
}

function questionText(args: Record<string, unknown>) {
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question || !Array.isArray(args.options)) return question;
  const options = args.options.flatMap((option) => {
    if (typeof option === "string") return [option];
    if (typeof option?.label !== "string") return [];
    return [[option.label, option.description].filter(Boolean).join(" · ")];
  });
  return [question, ...options].join("\n");
}

export async function prepareScheduledReplay(
  rt: MainRuntime,
  context: ScheduledRunContext,
  inputs: Map<string, PromptAttachment>,
  missing: string[],
  policy: PermissionPolicy
) {
  const { task, run, project, signal } = context;
  const state = run.replication;
  if (!state || !task.selectedSkillId || state.skillId !== task.selectedSkillId)
    throw new Error("当前任务选择的参数对照表已更换，请检查任务设置。");
  const sessionId = `schedule:${run.id}`;
  const runId = run.id;
  const runtime = rt.portableRuntimeService;
  const scratch = runtime?.scratch;
  const python =
    task.permissions.projectWrites && (task.permissions.commands || hasNativeFileSandbox()) && runtime;
  const expanded = await expandReplicationInputs(
    inputs,
    project.path,
    rt.dataDir,
    policy.protectedFilePatterns,
    signal
  );
  const paths = expanded.paths;
  const written = new Set([...(state.generated ?? []), ...(state.files ?? []).map((file) => file.path)]);
  const delivered = deliveryPaths(project.path, run);
  const history = [];
  const period = run.scheduledAt ?? run.startedAt;
  const otherOutputs = new Set<string>();
  for (const previous of rt.db.listTaskRuns(task.id, "replication")) {
    if (previous.id === runId) continue;
    const previousFiles: string[] = [];
    for (const [key, name] of deliveryPaths(project.path, previous)) {
      if (otherOutputs.has(key) || delivered.has(key)) continue;
      otherOutputs.add(key);
      previousFiles.push(name);
    }
    // On a late retry, later reports are neither raw inputs nor prior-period references.
    const trigger = previous.scheduledAt ?? previous.startedAt;
    if (previousFiles.length && trigger <= period) history.push({ trigger, files: previousFiles });
  }
  for (const path of paths) {
    const key = normalizePathForCompare(path);
    if (delivered.has(key) || otherOutputs.has(key)) paths.delete(path);
  }
  const copies = python ? await scratch?.prepareInputCopies(sessionId, runId, paths, signal) : undefined;
  const drafts = await scratch?.existingFiles(sessionId, runId);
  const previousQuestion = state.question;
  const questions = new Set<string>();
  const files = new Map((state.files ?? []).map((item) => [normalizePathForCompare(item.path), item]));
  const prompt = [
    "仅处理这一次定时运行。周期和触发时间按本机时区，补件和重试沿用原期。以用户当前目标为准，结合任务要求和本期答复判断本期与上期。先按所选工作的核心复刻逻辑核对本期数据和内容，再参考参数对照表中的事实，按本期内容优化呈现。核实文件内期别和重复明细，排除临时文件、无关旧成品和本次输出，跨期滚存只取约定的上期输入。",
    "遇到差异先查证本期材料和原始依据。能核实的直接处理。仍缺少依据或需要改变业务口径时，结合用户已有答复集中询问尚未确定的事项，说明影响。",
    JSON.stringify({
      cron: state.cron,
      triggerLocal: new Date(period).toLocaleString("zh-CN"),
      paths: [...paths],
      unreadable: expanded.unreadable,
      previousDeliveries: history,
      supplements: state.paths,
      previousQuestion,
      answers: state.answers,
      previousOutput: run.output || undefined,
      alreadyWritten: [...written].filter((path) => !paths.has(path)),
      alreadyDelivered: [...delivered.values()],
      drafts,
    }),
    copies?.length ? "本机分析通过文件副本读取材料：" + JSON.stringify(copies) : "",
    "保留已核实的进度和独立成果。补件时复核变化，原位更新同一份成果及说明，避免重复汇入或发布。文件名按工作和期别命名，待补事项写在运行结果里。只读使用来源材料，最终文件保存到项目内约定位置。问题分组后一次用 veloom_ask_user 留在原结果，工具立即返回，不等待回复。用 veloom_present_files 提交成果或更新其说明，最终文字附全局对账回执。",
    !task.permissions.projectWrites
      ? "本次未授权写入项目。可核对和汇报已有内容，需要生成文件时在原结果说明。"
      : !python
        ? "当前系统不能提供离线脚本隔离，现有任务权限未允许本机命令。需要脚本时请在结果说明。"
        : "",
  ]
    .filter(Boolean)
    .join("\n");

  const verifyFile = (path: string) =>
    resolvePresentableFile(project.path, path, policy.protectedFilePatterns, rt.dataDir);
  const scheduledWorkflow = async (
    name: string,
    args: Record<string, unknown>,
    active?: AbortSignal
  ): Promise<ApiToolExecResult> => {
    signal.throwIfAborted();
    if (name === ASK_USER_TOOL_NAME) {
      const text = questionText(args);
      if (!text) return { isError: true, outputText: "请说明本期仍需补充的材料或业务答复。" };
      questions.add(text);
      state.question = [...questions].join("\n");
      rt.db.checkpointScheduledReplication(run);
      context.onIncompleteData?.(text);
      return { outputText: "已记录待补事项。请交付已完成部分及回执后结束本轮，不等待后台答复。" };
    }
    if (
      name !== PRESENT_FILES_TOOL_NAME ||
      !Array.isArray(args.files) ||
      !args.files.length ||
      args.files.length > 8
    )
      return { isError: true, outputText: "每次可提交 1 至 8 个项目内文件。" };
    const verified: SessionDeliverableItem[] = [];
    for (const item of args.files) {
      const resolved = await verifyFile(typeof item?.path === "string" ? item.path : "");
      verified.push({
        ...resolved,
        id: randomUUID(),
        createdAt: Date.now(),
        description: typeof item.description === "string" ? item.description.trim() : undefined,
      });
    }
    signal.throwIfAborted();
    active?.throwIfAborted();
    for (const item of verified) {
      const key = normalizePathForCompare(item.path);
      const existing = files.get(key);
      files.set(key, existing ? { ...item, id: existing.id, createdAt: existing.createdAt } : item);
    }
    state.files = [...files.values()];
    rt.db.checkpointScheduledReplication(run);
    return {
      outputText: JSON.stringify({ ok: true, files: state.files }),
      locations: verified.map(({ path }) => ({ path })),
    };
  };

  const hostTools = ["skill", "pdf_read", "document_render", "ask_user", "present_files"];
  const hostNames = [
    "veloom_read_skill",
    "veloom_read_pdf",
    "veloom_document_render",
    ASK_USER_TOOL_NAME,
    PRESENT_FILES_TOOL_NAME,
  ];
  if (python) {
    hostTools.push("python");
    hostNames.push("veloom_run_python");
    if (rt.jobRegistry) {
      hostTools.push("jobs");
      hostNames.push("veloom_job_list", "veloom_job_output", "veloom_job_kill");
    }
  }
  const started = Date.now();
  return {
    prompt,
    hostTools: hostTools.join(","),
    hostNames,
    workspace: {
      selectedSkillId: state.skillId,
      skillStore: rt.configStore,
      authorizedLocalPaths: paths,
      scheduledWorkflow,
      jobs: python && rt.jobRegistry ? { sessionId, registry: rt.jobRegistry } : undefined,
      capabilities: {
        sessionId,
        pythonRunId: runId,
        pythonInputPaths: paths,
        jobRegistry: rt.jobRegistry,
        replication: "replay" as const,
        portableRuntime: python || undefined,
      },
      authorize: async (request: ToolPermission) => !request.requireLiveConfirm,
    },
    written(path: string) {
      // A description belongs to the version that was presented, not a later in-place edit.
      const entry = files.get(normalizePathForCompare(path));
      if (written.has(path) && !entry?.description) return;
      if (entry?.description) delete entry.description;
      written.add(path);
      state.generated = [...written];
      rt.db.checkpointScheduledReplication(run);
    },
    async finish(completed: boolean) {
      await rt.jobRegistry?.disposeSession(sessionId);
      // A deeply nested file can fall outside the bounded project scan.
      // Check the named file using the same project/permission checks as present_files.
      const linked = new Set<string>();
      if (completed) {
        for (const path of linkedPaths(project.path, context.currentOutput?.() ?? "")) {
          const file = await verifyFile(path).catch(() => null);
          if (!file) continue;
          if (!written.has(file.path)) {
            const info = await stat(file.path).catch(() => null);
            if (!info || info.mtimeMs < started) continue;
            written.add(file.path);
          }
          linked.add(normalizePathForCompare(file.path));
        }
        if (linked.size) state.generated = [...written];
      }
      // Finishing a retry replaces the text of its previous receipt. Keep any
      // verified links that would otherwise disappear accessible as file cards.
      const count = files.size;
      for (const [key, name] of delivered) {
        if (files.has(key) || linked.has(key)) continue;
        const file = await verifyFile(name).catch(() => null);
        if (file && normalizePathForCompare(file.path) === key)
          files.set(key, { ...file, id: randomUUID(), createdAt: Date.parse(run.startedAt) });
      }
      if (count !== files.size) state.files = [...files.values()];
      if (completed && !questions.size) {
        delete state.question;
        if (missing.length && !files.size && !linked.size) {
          state.question = "尚未找到任务引用的材料：" + missing.join("、");
          context.onIncompleteData?.(state.question);
        }
      }
      if (count !== files.size || linked.size || (completed && !questions.size))
        rt.db.checkpointScheduledReplication(run);
      const userAborted =
        signal.aborted &&
        !(
          signal.reason &&
          typeof signal.reason === "object" &&
          (signal.reason as { name?: unknown }).name === "TimeoutError"
        );
      if ((completed && !state.question) || userAborted)
        await scratch?.finish(sessionId, runId).catch(() => {});
    },
  };
}
