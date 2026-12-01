import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { Notification } from "electron";
import {
  AcpGatewaySession,
  detectProviders,
  extractProviderConfigState,
  isApiProviderId,
} from "../../../packages/acp-gateway/src/index.js";
import { getLoomContextInjection } from "../../../packages/context-loom/src/loom.js";
import { parseMindMapJson, serializeMindMapToPlaybook } from "../../../packages/shared/src/mindmap.js";
import {
  applyStreamEventToBlocks,
  extractLegacySummaryFromBlocks,
} from "../../../packages/shared/src/timeline.js";
import type {
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  StreamEvent,
  TimelineBlock,
} from "../../../packages/shared/src/types.js";
import type { VeloomDatabase } from "./database.js";

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  const parts = field.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return false;

  for (const part of parts) {
    if (part === "*") return true;
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return false;

    if (rangePart === "*") {
      if ((value - min) % step === 0) return true;
      continue;
    }

    if (rangePart.includes("-")) {
      const [startStr, endStr] = rangePart.split("-");
      const start = Number(startStr);
      const end = Number(endStr);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
        return false;
      }
      if (value >= start && value <= end && (value - start) % step === 0) return true;
      continue;
    }

    const exact = Number(rangePart);
    if (!Number.isInteger(exact) || exact < min || exact > max) return false;
    if (stepPart) {
      if (value >= exact && (value - exact) % step === 0) return true;
    } else if (value === exact) {
      return true;
    }
  }
  return false;
}

export function validateCronExpression(expr: string): { valid: boolean; error?: string } {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return { valid: false, error: "Cron 表达式必须为 5 段（分 时 日 月 周），例如：0 9 * * 1-5" };
  }
  const ranges: Array<[number, number, string]> = [
    [0, 59, "分钟"],
    [0, 23, "小时"],
    [1, 31, "日期"],
    [1, 12, "月份"],
    [0, 7, "星期"],
  ];
  for (let i = 0; i < 5; i += 1) {
    const field = fields[i];
    const [min, max, label] = ranges[i];
    if (!/^[\d*,\-/]+$/.test(field)) {
      return { valid: false, error: `${label}字段包含非法字符：${field}` };
    }
    let anyMatch = false;
    for (let v = min; v <= max; v += 1) {
      if (matchCronField(field, v, min, max)) {
        anyMatch = true;
        break;
      }
    }
    if (!anyMatch) {
      return { valid: false, error: `${label}字段「${field}」超出有效范围（${min}-${max}）` };
    }
  }
  return { valid: true };
}

export function matchesCron(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay(); // 0 = Sun, 1 = Mon ... 6 = Sat

  const dowMatches = matchCronField(fields[4], dow, 0, 7) || (dow === 0 && matchCronField(fields[4], 7, 0, 7));
  return (
    matchCronField(fields[0], minute, 0, 59) &&
    matchCronField(fields[1], hour, 0, 23) &&
    matchCronField(fields[2], dom, 1, 31) &&
    matchCronField(fields[3], month, 1, 12) &&
    dowMatches
  );
}

interface SchedulerDeps {
  db: VeloomDatabase;
  appRoot: string;
  buildMcpServers: (projectName: string) => Promise<acp.McpServer[]>;
  getActiveLoomDir: () => Promise<string | null>;
  runApiTask?: (params: {
    task: ScheduledTaskRecord;
    projectName: string;
    projectPath: string;
    prompt: string;
    runId: string;
  }) => Promise<TimelineBlock[]>;
  onRunUpdated: (taskId: string, run: ScheduledTaskRunRecord) => void;
}

export class TaskScheduler {
  private readonly deps: SchedulerDeps;
  private timer: NodeJS.Timeout | null = null;
  private readonly runningTasks = new Set<string>();
  private readonly firedMinuteKeys = new Map<string, string>();

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    const now = new Date();
    const minuteKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    const enabledTasks = this.deps.db.listAllEnabledScheduledTasks();

    for (const task of enabledTasks) {
      if (this.runningTasks.has(task.id)) continue;
      if (this.firedMinuteKeys.get(task.id) === minuteKey) continue;
      if (!matchesCron(task.cron, now)) continue;

      this.firedMinuteKeys.set(task.id, minuteKey);
      void this.runTask(task.id);
    }
  }

  private async buildPromptAndDirs(
    task: ScheduledTaskRecord,
    projectPath: string
  ): Promise<{ prompt: string; additionalDirectories: string[] }> {
    const sections: string[] = [
      `# 定时任务：${task.name}`,
      `触发时间：${new Date().toLocaleString("zh-CN")}`,
      "",
      "## 任务目标与指令",
      task.prompt.trim(),
    ];

    if (task.mindmapPath) {
      const fullMindmapPath = isAbsolute(task.mindmapPath)
        ? task.mindmapPath
        : resolve(projectPath, task.mindmapPath);
      try {
        const raw = await readFile(fullMindmapPath, "utf8");
        const doc = parseMindMapJson(raw, task.name);
        const playbook = serializeMindMapToPlaybook(doc);
        sections.push(
          "",
          `## 可选执行步骤（来自附带思维导图：${relative(projectPath, fullMindmapPath) || task.mindmapPath}）`,
          "请按以下脑图分支逻辑逐步执行并核对各节点要点：",
          playbook
        );
      } catch {
        sections.push("", `（注：附带思维导图 ${task.mindmapPath} 暂时无法读取，请按主指令继续执行）`);
      }
    }

    if (task.docPaths.length > 0) {
      sections.push("", "## 可选参考文档（项目内）");
      for (const docPath of task.docPaths) {
        const rel = isAbsolute(docPath) ? relative(projectPath, docPath) : docPath;
        sections.push(`- \`${rel}\``);
      }
    }

    const additionalDirs = new Set<string>();
    const activeLoomDir = await this.deps.getActiveLoomDir();
    if (activeLoomDir) {
      additionalDirs.add(activeLoomDir);
      const injection = await getLoomContextInjection(activeLoomDir);
      if (injection) {
        sections.unshift(injection, "");
      }
    }

    if (task.externalPaths.length > 0) {
      sections.push("", "## 可选项目外文件 / 目录（已获本地授权）");
      for (const extPath of task.externalPaths) {
        sections.push(`- \`${extPath}\``);
        try {
          const info = await stat(extPath);
          additionalDirs.add(info.isDirectory() ? extPath : dirname(extPath));
        } catch {
          additionalDirs.add(dirname(extPath));
        }
      }
    }

    sections.push("", "完成后请输出简明清晰的中文执行结果摘要。");
    return {
      prompt: sections.join("\n"),
      additionalDirectories: Array.from(additionalDirs),
    };
  }

  async runTask(taskId: string): Promise<{ ok: boolean; runId?: string; error?: string }> {
    if (this.runningTasks.has(taskId)) {
      return { ok: false, error: "该定时任务正在运行中，请稍候。" };
    }
    const task = this.deps.db.getScheduledTask(taskId);
    if (!task) return { ok: false, error: "定时任务不存在" };
    const project = this.deps.db.getProject(task.projectId);
    if (!project) return { ok: false, error: "关联项目不存在" };

    if (isApiProviderId(task.providerId)) {
      if (!this.deps.runApiTask) {
        return { ok: false, error: "当前运行时未启用 API 定时任务执行器。" };
      }
      this.runningTasks.add(taskId);
      const run = this.deps.db.createTaskRun(task);
      this.deps.onRunUpdated(taskId, run);
      void this.executeApiInBackground(task, project.name, project.path, run.id);
      return { ok: true, runId: run.id };
    }

    const providers = await detectProviders(this.deps.appRoot);
    const provider = providers.find((p) => p.id === task.providerId);
    if (!provider || !provider.ready || !provider.launchCommand) {
      return { ok: false, error: `引擎「${task.providerId}」尚未就绪，请先确认对应 CLI 已安装。` };
    }

    this.runningTasks.add(taskId);
    const run = this.deps.db.createTaskRun(task);
    this.deps.onRunUpdated(taskId, run);

    void this.executeInBackground(task, project.name, project.path, provider.launchCommand, provider.launchArgs, run.id);
    return { ok: true, runId: run.id };
  }

  private async executeApiInBackground(
    task: ScheduledTaskRecord,
    projectName: string,
    projectPath: string,
    runId: string
  ): Promise<void> {
    let blocks: TimelineBlock[] = [];
    try {
      const { prompt } = await this.buildPromptAndDirs(task, projectPath);
      blocks = await this.deps.runApiTask!({ task, projectName, projectPath, prompt, runId });
      const summaryData = extractLegacySummaryFromBlocks(blocks);
      const output = summaryData.content || "（定时任务已完成，无文本输出）";
      const summary = output.replace(/\s+/g, " ").trim().slice(0, 140);

      const finished = this.deps.db.finishTaskRun(runId, task.id, {
        status: "succeeded",
        summary,
        output,
        blocks,
        error: null,
      });
      this.deps.onRunUpdated(task.id, finished);

      if (Notification.isSupported()) {
        new Notification({
          title: `Veloom 定时任务完成：${task.name}`,
          body: summary,
        }).show();
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const finished = this.deps.db.finishTaskRun(runId, task.id, {
        status: "failed",
        summary: `执行失败：${errMsg.slice(0, 100)}`,
        output: extractLegacySummaryFromBlocks(blocks).content,
        blocks,
        error: errMsg,
      });
      this.deps.onRunUpdated(task.id, finished);
    } finally {
      this.runningTasks.delete(task.id);
    }
  }

  private async executeInBackground(
    task: ScheduledTaskRecord,
    projectName: string,
    projectPath: string,
    command: string,
    args: string[],
    runId: string
  ): Promise<void> {
    let blocks: TimelineBlock[] = [];
    const client = new AcpGatewaySession({
      command,
      args,
      cwd: projectPath,
      onEvent: (ev) => {
        let se: StreamEvent | null = null;
        if (ev.type === "text_delta" && ev.text) {
          se = { type: "text_delta", sessionId: runId, text: ev.text };
        } else if (ev.type === "thought_delta" && ev.text) {
          se = { type: "thought_delta", sessionId: runId, text: ev.text };
        } else if (ev.type === "tool_call") {
          se = {
            type: "tool_call",
            sessionId: runId,
            tool: {
              toolCallId: ev.toolCallId,
              title: ev.title,
              name: ev.name,
              kind: ev.kind,
              status: ev.status,
              locations: ev.locations,
              inputPreview: ev.inputPreview,
              outputPreview: ev.outputPreview,
              diffs: ev.diffs,
            },
          };
        } else if (ev.type === "tool_call_update") {
          se = {
            type: "tool_call_update",
            sessionId: runId,
            toolCallId: ev.toolCallId,
            title: ev.title,
            name: ev.name,
            kind: ev.kind,
            status: ev.status,
            locations: ev.locations,
            inputPreview: ev.inputPreview,
            outputPreview: ev.outputPreview,
            diffs: ev.diffs,
          };
        } else if (ev.type === "plan_update") {
          se = {
            type: "plan_update",
            sessionId: runId,
            planId: ev.planId,
            format: ev.format,
            entries: ev.entries,
            markdown: ev.markdown,
            path: ev.path,
          };
        }
        if (se) {
          blocks = applyStreamEventToBlocks(blocks, se);
        }
      },
    });

    try {
      const { prompt, additionalDirectories } = await this.buildPromptAndDirs(task, projectPath);
      await client.connect();
      const mcpServers = await this.deps.buildMcpServers(projectName);
      const created = await client.createSession({
        cwd: projectPath,
        mcpServers,
        additionalDirectories,
      });

      let cfg = extractProviderConfigState(task.providerId, created.configOptions);
      if (task.modelId && cfg.modelConfigId && task.modelId !== cfg.currentModelId) {
        try {
          const updated = await client.setConfigOption(cfg.modelConfigId, task.modelId);
          cfg = extractProviderConfigState(task.providerId, updated.configOptions);
        } catch {
          // keep provider default
        }
      }
      if (task.thoughtLevel && cfg.thoughtConfigId && task.thoughtLevel !== cfg.currentThoughtLevel) {
        try {
          await client.setConfigOption(cfg.thoughtConfigId, task.thoughtLevel);
        } catch {
          // keep provider default
        }
      }

      await client.prompt(prompt);
      const summaryData = extractLegacySummaryFromBlocks(blocks);
      const output = summaryData.content || "（定时任务已完成，无文本输出）";
      const summary = output.replace(/\s+/g, " ").trim().slice(0, 140);

      const finished = this.deps.db.finishTaskRun(runId, task.id, {
        status: "succeeded",
        summary,
        output,
        blocks,
        error: null,
      });
      this.deps.onRunUpdated(task.id, finished);

      if (Notification.isSupported()) {
        new Notification({
          title: `Veloom 定时任务完成：${task.name}`,
          body: summary,
        }).show();
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const finished = this.deps.db.finishTaskRun(runId, task.id, {
        status: "failed",
        summary: `执行失败：${errMsg.slice(0, 100)}`,
        output: extractLegacySummaryFromBlocks(blocks).content,
        blocks,
        error: errMsg,
      });
      this.deps.onRunUpdated(task.id, finished);
    } finally {
      await client.close();
      this.runningTasks.delete(task.id);
    }
  }
}

export function isMindMapFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json");
}

export function normalizeProjectRelPath(projectRoot: string, filePath: string): string {
  return isAbsolute(filePath) ? relative(projectRoot, filePath) : join(".", filePath);
}
