import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  ProviderInfo,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SkillInfo,
  StreamEvent,
} from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { SchedulesView } from "./SchedulesView.js";

const project = { id: "p", name: "工作", path: "/project", createdAt: "", lastOpenedAt: "" };
const provider: ProviderInfo = {
  id: "api:x",
  label: "接口",
  vendor: "测试",
  protocol: "api-openai",
  kind: "api",
  ready: true,
  cliInstalled: false,
  cliPath: null,
  cliVersion: null,
  adapterAvailable: false,
  launchCommand: null,
  launchArgs: [],
};
const skill: SkillInfo = {
  scope: "global",
  kind: "replication",
  name: "仓储月报",
  description: "各仓交接单中的数量、含税金额和交接日期",
  managedPersonalId: "warehouse",
  path: "/skills/warehouse/SKILL.md",
  targetFormat: "xlsx",
};
const task: ScheduledTaskRecord = {
  id: "job",
  name: "月末交接",
  projectId: project.id,
  providerId: provider.id,
  modelId: "model",
  thoughtLevel: "medium",
  enabled: true,
  cron: "0 7 1 * *",
  prompt: "上月数据",
  selectedSkillId: "warehouse",
  mindmapPath: null,
  docPaths: ["规则.md"],
  externalPaths: ["/Archive"],
  permissions: {
    projectWrites: false,
    commands: false,
    nativeAgent: false,
    externalMcp: true,
    loomWrites: false,
  },
  loom: null,
  dingtalk: null,
  scheduleSince: "",
  lastScheduledAt: null,
  collectionCursor: null,
  collectionPendingUntil: null,
  lastRunAt: "2026-03-01T07:00:00Z",
  lastRunStatus: "partial",
  createdAt: "",
  updatedAt: "",
};
const question = "缺少北仓明细，请补充。";
const run: ScheduledTaskRunRecord = {
  id: "march",
  taskId: task.id,
  projectId: project.id,
  providerId: provider.id,
  scheduledAt: task.lastRunAt,
  startedAt: "2026-03-01T07:00:10Z",
  finishedAt: "2026-03-01T07:00:50Z",
  status: "partial",
  summary: `资料不完整 · ${question}`,
  error: null,
  output: question,
  replication: { skillId: "warehouse", prompt: task.prompt, cron: task.cron, question },
};
const file = {
  id: "report",
  path: "/project/Reports/交接.xlsx",
  relativePath: "Reports/交接.xlsx",
  name: "交接.xlsx",
  createdAt: 1,
};
let restore: () => void;
afterEach(() => {
  cleanup();
  restore?.();
  setActiveLocale("zh-CN");
});

function setup(entry: "new" | "edit" | "history", existing = task, records = [run]) {
  const listSkills = vi.fn(async () => [
    skill,
    { ...skill, managedPersonalId: "disabled", enabled: false },
    { ...skill, managedPersonalId: "stale", externallyModified: true },
    { ...skill, managedPersonalId: "pending", pendingRestoreApproval: true },
    { ...skill, managedPersonalId: "manual", kind: undefined },
    { ...skill, managedPersonalId: undefined },
  ]);
  const pickExternalPaths = vi.fn(async () => [
    "/Inbound/北仓.xlsx",
    "/Inbound/旧.xlsx",
    "/Inbound/北仓.xlsx",
  ]);
  const runNow = vi.fn(async () => ({ ok: true }));
  const upsert = vi.fn(
    async (input: ScheduledTaskInput) => ({ ...existing, ...input }) as ScheduledTaskRecord
  );
  const onOpenLocalFile = vi.fn();
  const projectRuns = () => records.map((item) => ({ ...item, taskName: existing.name }));
  const listeners = new Set<(event: StreamEvent) => void>();
  restore = installMockVeloomClient({
    chat: {
      onEvent: (listen) => {
        listeners.add(listen);
        return () => listeners.delete(listen);
      },
    },
    extensions: { listSkills },
    files: { pickExternalPaths },
    schedules: {
      list: async () => (entry === "new" ? [] : [existing]),
      listProjectRuns: async () => (entry === "new" ? [] : projectRuns()),
      listRuns: async () => records,
      upsert,
      runNow,
    },
  }).restore;
  function page(selectedRunId = records[0]?.id, updated?: ScheduledTaskRunRecord) {
    return (
      <SchedulesView
        project={project}
        providers={[provider]}
        activeView={entry === "history" ? "history" : "all"}
        selectedTaskId={entry === "edit" ? existing.id : null}
        selectedRunId={entry === "history" ? selectedRunId : null}
        createSignal={0}
        latestRunUpdate={updated ? { taskId: existing.id, run: updated } : null}
        onOpenLocalFile={onOpenLocalFile}
      />
    );
  }
  const view = render(page());
  return {
    runNow,
    upsert,
    listSkills,
    pickExternalPaths,
    onOpenLocalFile,
    emit: (event: StreamEvent) =>
      act(() => {
        for (const listener of listeners) listener(event);
      }),
    selectRun: (id: string) => view.rerender(page(id)),
    updated: (item: ScheduledTaskRunRecord) => view.rerender(page(item.id, item)),
  };
}

function change(field: HTMLElement, value: string) {
  fireEvent.change(field, { target: { value } });
}
function button(name: string) {
  return screen.getByRole("button", { name });
}

it("offers a table saved in Loomi while the current task draft stays open", async () => {
  const { emit, listSkills } = setup("new");
  fireEvent.click(within(screen.getByRole("toolbar")).getByRole("button", { name: "新建定时任务" }));
  const picker = await screen.findByLabelText("参数对照表");
  change(picker, "warehouse");
  listSkills.mockResolvedValueOnce([skill, { ...skill, name: "新月报", managedPersonalId: "new" }]);
  emit({ type: "personal_skill_review_resolved", requestId: "review", saved: true, loomi: true });
  expect(await screen.findByRole("option", { name: "新月报 · XLSX" })).toBeTruthy();
  expect((picker as HTMLSelectElement).value).toBe("warehouse");
  expect((screen.getByLabelText("任务名称") as HTMLInputElement).value).toBe("仓储月报");
});

it("selects a parameter reference table by work name and retains its scope without requiring extra instructions", async () => {
  const { upsert, listSkills } = setup("new");
  fireEvent.click(within(screen.getByRole("toolbar")).getByRole("button", { name: "新建定时任务" }));
  const picker = await screen.findByLabelText("参数对照表");
  expect(listSkills).toHaveBeenCalledWith(project.path);
  expect(
    within(picker)
      .getAllByRole("option")
      .map((el) => el.textContent)
  ).toEqual(["不使用对照表", "仓储月报 · XLSX"]);
  change(picker, "warehouse");
  expect(screen.getByText("参考范围 · 各仓交接单中的数量、含税金额和交接日期")).toBeTruthy();
  expect((screen.getByLabelText("工作要求（可选）") as HTMLTextAreaElement).required).toBe(false);
  expect(screen.getByLabelText("写入项目内文件").getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText(/在隔离环境中离线分析/)).toBeTruthy();
  await waitFor(() => expect(button("创建任务").hasAttribute("disabled")).toBe(false));
  fireEvent.click(button("创建任务"));
  await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
  expect(upsert.mock.calls[0][0]).toMatchObject({
    selectedSkillId: "warehouse",
    name: "仓储月报",
    prompt: "",
    permissions: { projectWrites: true },
  });
});

it("does not change an ordinary form without saved tables, including after a failed load", async () => {
  const { listSkills } = setup("new");
  listSkills.mockRejectedValueOnce(new Error("离线")).mockResolvedValueOnce([]);
  fireEvent.click(within(screen.getByRole("toolbar")).getByRole("button", { name: "新建定时任务" }));
  fireEvent.click(await screen.findByRole("button", { name: "重试" }));
  await waitFor(() => expect(listSkills).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("参数对照表")).toBeNull();
  expect((screen.getByLabelText("任务指令") as HTMLTextAreaElement).required).toBe(true);
  expect(screen.getByLabelText("写入项目内文件").getAttribute("aria-checked")).toBe("false");
});

it("respects an explicit read-only choice while switching between a reference table and templates", async () => {
  setup("new");
  fireEvent.click(within(screen.getByRole("toolbar")).getByRole("button", { name: "新建定时任务" }));
  const picker = (await screen.findByLabelText("参数对照表")) as HTMLSelectElement;
  change(picker, "warehouse");
  const writes = screen.getByLabelText("写入项目内文件");
  fireEvent.click(writes);
  fireEvent.click(button("周五周报成稿"));
  expect(picker.value).toBe("");
  expect(screen.queryByText("参考范围 · 各仓交接单中的数量、含税金额和交接日期")).toBeNull();
  expect((screen.getByLabelText("任务指令") as HTMLTextAreaElement).required).toBe(true);
  change(picker, "warehouse");
  expect((screen.getByLabelText("工作要求（可选）") as HTMLTextAreaElement).value).toBe("");
  expect(writes.getAttribute("aria-checked")).toBe("false");
});

it("preserves project permissions, engine, timing and attachments when binding an existing job immediately before running", async () => {
  const { upsert, runNow } = setup("edit", { ...task, selectedSkillId: null });
  change(await screen.findByLabelText("参数对照表"), "warehouse");
  fireEvent.click(button("立即运行 月末交接"));
  await waitFor(() => expect(runNow).toHaveBeenCalledWith(task.id));
  expect(upsert.mock.invocationCallOrder[0]).toBeLessThan(runNow.mock.invocationCallOrder[0]);
  expect(upsert.mock.calls[0][0]).toMatchObject({
    selectedSkillId: "warehouse",
    prompt: task.prompt,
    permissions: task.permissions,
    externalPaths: task.externalPaths,
    docPaths: task.docPaths,
    cron: task.cron,
    providerId: task.providerId,
    modelId: task.modelId,
    thoughtLevel: task.thoughtLevel,
  });
});

it("keeps a missing binding distinct from a same-name replacement and supports explicit unbinding", async () => {
  setActiveLocale("en-US");
  const { upsert } = setup("edit", { ...task, selectedSkillId: "gone" });
  const picker = (await screen.findByLabelText("Parameter reference table")) as HTMLSelectElement;
  await within(picker).findByText("Original table unavailable");
  expect(picker.value).toBe("gone");
  change(picker, "");
  await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
  expect(upsert.mock.calls[0][0]).toMatchObject({
    selectedSkillId: null,
    prompt: task.prompt,
    permissions: task.permissions,
  });
});

it("opens links to this run's generated workbooks while leaving unrecognized sandbox links inactive", async () => {
  const { onOpenLocalFile } = setup("history", task, [
    {
      ...run,
      status: "succeeded",
      summary: "完成",
      output:
        "[下载工作簿](sandbox:/project/Reports/交接.xlsx) [引用](Reports/交接.xlsx) [别处](sandbox:/other/交接.xlsx)",
      replication: { ...run.replication!, question: undefined, generated: [file.path] },
    },
  ]);
  const detail = within(await screen.findByRole("article"));
  fireEvent.click(detail.getByText("下载工作簿"));
  fireEvent.click(detail.getByText("引用"));
  fireEvent.click(detail.getByText("别处"));
  expect(onOpenLocalFile).toHaveBeenCalledTimes(2);
  expect(onOpenLocalFile.mock.calls.map((args) => args[0])).toEqual([file.path, file.path]);
});

it("resumes the original record once with just the supplied answer and files, then opens the result in place", async () => {
  const records = [run];
  const { upsert, runNow, onOpenLocalFile } = setup("history", task, records);
  const detail = within(await screen.findByRole("article"));
  expect(detail.getAllByText(question, { exact: false })).toHaveLength(1);
  change(detail.getByLabelText("仅补充到本期"), " 东仓与北仓合并。 ");
  fireEvent.click(button("补充资料"));
  fireEvent.click(await detail.findByLabelText("移除 /Inbound/旧.xlsx"));
  expect(detail.getAllByText("/Inbound/北仓.xlsx")).toHaveLength(1);
  records[0] = {
    ...run,
    status: "succeeded",
    summary: "完成",
    output: "全局对账回执",
    replication: { ...run.replication!, question: undefined, files: [file] },
  };
  const submit = button("继续本期");
  fireEvent.click(submit);
  fireEvent.click(submit);
  fireEvent.click(await screen.findByRole("button", { name: "打开 交接.xlsx" }));
  expect(onOpenLocalFile).toHaveBeenCalledWith(file.path);
  expect(runNow).toHaveBeenCalledExactlyOnceWith(task.id, {
    runId: run.id,
    answer: "东仓与北仓合并。",
    paths: ["/Inbound/北仓.xlsx"],
  });
  expect(upsert).not.toHaveBeenCalled();
  expect(screen.queryByText("继续本期")).toBeNull();
  expect(screen.getAllByRole("article")).toHaveLength(1);
});

it("allows direct retry from task history when files are already back in the approved folder", async () => {
  setActiveLocale("en-US");
  const { runNow, pickExternalPaths } = setup("edit", task, [
    { ...run, status: "failed", error: "Interrupted" },
  ]);
  fireEvent.click(await screen.findByText("Runs"));
  fireEvent.click(await screen.findByRole("button", { name: "Retry this run" }));
  await waitFor(() => expect(runNow).toHaveBeenCalledWith(task.id, { runId: run.id }));
  expect(pickExternalPaths).not.toHaveBeenCalled();
});

it("keeps answers and supplements scoped to one period, including when a picker fails", async () => {
  const { runNow, pickExternalPaths, selectRun } = setup("history", task, [
    run,
    { ...run, id: "april", output: "" },
  ]);
  change(await screen.findByLabelText("仅补充到本期"), "仅三月");
  pickExternalPaths.mockRejectedValueOnce(new Error("目录不可用"));
  fireEvent.click(button("补充资料"));
  expect(await screen.findByText("目录不可用")).toBeTruthy();
  fireEvent.click(button("补充资料"));
  await screen.findByText("/Inbound/北仓.xlsx");
  selectRun("april");
  await waitFor(() => expect((screen.getByLabelText("仅补充到本期") as HTMLTextAreaElement).value).toBe(""));
  expect(screen.queryByText("/Inbound/北仓.xlsx")).toBeNull();
  expect(within(screen.getByRole("article")).getByText(question)).toBeTruthy();
  fireEvent.click(button("继续本期"));
  await waitFor(() => expect(runNow).toHaveBeenCalledWith(task.id, { runId: "april" }));
});

it("keeps partial deliveries accessible and clears the old reply on the next question in the same run", async () => {
  const records = [run];
  const { updated, runNow, onOpenLocalFile } = setup("edit", task, records);
  fireEvent.click(await screen.findByText("记录"));
  change(await screen.findByLabelText("仅补充到本期"), "北仓并入东仓");
  fireEvent.click(button("继续本期"));
  await waitFor(() =>
    expect(runNow).toHaveBeenCalledWith(task.id, { runId: run.id, answer: "北仓并入东仓" })
  );
  const followup = "新仓从本月开始并表吗？";
  records[0] = {
    ...run,
    finishedAt: "2026-03-01T07:06:50Z",
    summary: "资料不完整 · " + followup,
    output: "原仓库已完成对账。",
    replication: { ...run.replication!, question: followup, files: [file] },
  };
  updated(records[0]);
  expect(await screen.findByText(followup)).toBeTruthy();
  expect((screen.getByLabelText("仅补充到本期") as HTMLTextAreaElement).value).toBe("");
  expect(screen.getAllByRole("article")).toHaveLength(1);
  fireEvent.click(button("打开 交接.xlsx"));
  expect(onOpenLocalFile).toHaveBeenCalledWith(file.path);
  expect(runNow).toHaveBeenCalledTimes(1);
});

it("offers no retry on completed, running, cancelled, unrelated, or rebound records", async () => {
  const { runNow } = setup("edit", task, [
    { ...run, id: "a", status: "succeeded" },
    { ...run, id: "b", status: "running" },
    { ...run, id: "c", status: "cancelled" },
    { ...run, id: "d", replication: undefined },
    { ...run, id: "e", replication: { ...run.replication!, skillId: "other" } },
  ]);
  fireEvent.click(await screen.findByText("记录"));
  expect(await screen.findAllByRole("article")).toHaveLength(5);
  expect(screen.queryByText("继续本期")).toBeNull();
  expect(screen.queryByText("重试本期")).toBeNull();
  expect(runNow).not.toHaveBeenCalled();
});
