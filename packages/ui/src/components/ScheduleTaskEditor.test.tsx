import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderInfo, ScheduledTaskInput, ScheduledTaskRecord } from "@veloom/shared";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { ScheduleTaskEditor } from "./ScheduleTaskEditor.js";

const project = { id: "p", name: "工作", path: "/p", createdAt: "", lastOpenedAt: "" };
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
const source = "calendar:" + "a".repeat(32);
let restore: () => void;
afterEach(() => {
  cleanup();
  restore?.();
});

function setup() {
  const state = createEmptyCoreState();
  state.options.enabled = true;
  state.options.selection.projectIds = [project.id];
  state.options.selection.calendarIds = ["work", "local"];
  state.options.selection.busyCalendarIds = ["local"];
  state.options.sources = [
    { source, account: "work", label: "项目日历", category: "calendar", domain: "work", localOnly: false },
    {
      source: "calendar:" + "b".repeat(32),
      account: "local",
      label: "忙闲日历",
      category: "calendar",
      domain: "work",
      localOnly: true,
    },
  ];
  const upsert = vi.fn(
    async (input: ScheduledTaskInput) => ({ ...input, id: "saved" }) as ScheduledTaskRecord
  );
  restore = installMockVeloomClient({
    schedules: { upsert },
    loom2: { core: { overview: async () => state } },
  }).restore;
  function open(task?: ScheduledTaskRecord) {
    return render(
      <ScheduleTaskEditor
        task={task}
        project={project}
        providers={[provider]}
        hidden={false}
        onCancel={vi.fn()}
        onSaved={vi.fn()}
      />
    );
  }
  const view = open();
  return {
    state,
    upsert,
    reopen: (task: ScheduledTaskRecord) => {
      view.unmount();
      open(task);
    },
    async save() {
      const submit = screen.getByRole("button", { name: "创建任务" }) as HTMLButtonElement;
      await waitFor(() => expect(submit.disabled).toBe(false));
      fireEvent.click(submit);
      await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
      return (await upsert.mock.results[0].value) as ScheduledTaskRecord;
    },
  };
}

const template = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const writeSwitch = () => screen.getByLabelText("写入项目内文件");

it("switching from the weekly report to any read-only template resets the default before save and reopen", async () => {
  const { save, reopen } = setup();
  for (const name of ["会前背景简报", "晚间收口复盘", "按脑图执行", "晨间简报"]) {
    template("周五周报成稿");
    expect(writeSwitch().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTitle("写入项目文件")).toBeTruthy();
    template(name);
    expect(writeSwitch().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTitle("仅可读取当前项目")).toBeTruthy();
  }
  const saved = await save();
  expect(saved.permissions.projectWrites).toBe(false);
  expect(saved.permissions.calendarSources).toBeUndefined();
  reopen(saved);
  expect(writeSwitch().getAttribute("aria-checked")).toBe("false");
});

it.each([false, true])(
  "preserves an explicit write choice of %s through later templates",
  async (enabled) => {
    const { save, reopen } = setup();
    template(enabled ? "晨间简报" : "周五周报成稿");
    fireEvent.click(writeSwitch());
    template("按脑图执行");
    template(enabled ? "晨间简报" : "周五周报成稿");
    expect(writeSwitch().getAttribute("aria-checked")).toBe(String(enabled));
    const saved = await save();
    expect(saved.permissions.projectWrites).toBe(enabled);
    reopen(saved);
    expect(writeSwitch().getAttribute("aria-checked")).toBe(String(enabled));
  }
);

it("saves only the explicitly selected detail source and lets users remove an unavailable grant", async () => {
  const { save, reopen, state, upsert } = setup();
  template("晨间简报");
  await screen.findByText("项目日历");
  expect(screen.queryByText("忙闲日历")).toBeNull();
  fireEvent.change(screen.getByLabelText("工作日历"), { target: { value: source } });
  expect(screen.getByTitle("读取 1 个工作日历")).toBeTruthy();
  const saved = await save();
  expect(saved.permissions.calendarSources).toEqual([source]);
  state.options.sources = [];
  reopen(saved);
  expect(screen.getByTitle("1 个日历不可用")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("移除 不可用的日历"));
  expect(screen.getByTitle("仅可读取当前项目")).toBeTruthy();
  await waitFor(() => expect(upsert.mock.calls[1]?.[0].permissions?.calendarSources).toEqual([]));
});
