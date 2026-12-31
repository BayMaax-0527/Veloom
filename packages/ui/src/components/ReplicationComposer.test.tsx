import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PromptAttachment, SkillInfo } from "@veloom/shared/Types.js";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderAppComposer } from "../app/AppComposerAndChat.js";
import type { AppState } from "../app/UseAppState.js";
import { useChatText } from "../app/UseChatSessionMemory.js";
import { clearSessionDraft } from "../app/WorkspaceSessionStorage.js";
import { installMockVeloomClient, MOCK_DEFAULT_PREFERENCES } from "../services/VeloomClient.js";
import { Composer } from "./Composer.js";
import { buildSlashOptions } from "./ComposerHelpers.js";
import { buildLoomiComposerMenuItems, LoomiComposerMenu } from "./LoomiComposerMenu.js";

const skills: SkillInfo[] = [
  {
    name: "集团 月报",
    kind: "replication",
    description: "按部门汇总净额与内部抵销",
    targetFormat: "xlsx",
    shards: ["来源", "规则"].map((name) => ({ name, sizeBytes: 10, sha256: "x" })),
    managedPersonalId: "monthly",
    path: "/owned",
    scope: "global",
  },
  { name: "集团 月报", description: "普通技能", path: "/other", scope: "project" },
  {
    name: "停用",
    kind: "replication",
    description: "不再使用",
    managedPersonalId: "old",
    path: "/old",
    scope: "global",
    enabled: false,
  },
];
const nothing = () => {};
function Host({
  initial = "",
  onSend = nothing,
  startFiles,
}: {
  initial?: string;
  onSend?: () => void;
  startFiles?: PromptAttachment[];
}) {
  const [value, setValue] = useState(initial);
  const [attachments, setAttachments] = useState<PromptAttachment[]>(
    startFiles ??
      ["华东部门明细.xlsx", "集团经营月报.pptx", "华南部门明细.xlsx"].map((name, index) => ({
        name,
        kind: "file",
        path: "/tmp/" + name,
        id: String(index),
        size: 18432,
      }))
  );
  return (
    <Composer
      value={value}
      onChange={setValue}
      attachments={attachments}
      onChangeAttachments={setAttachments}
      projectRoot="/tmp/proj"
      projectName="集团月报"
      loomEnabled={false}
      availableCommands={[]}
      skills={skills}
      providers={[]}
      providerId="api:default"
      config={null}
      selectedModelId={null}
      selectedThoughtLevel={null}
      loadingConfig={false}
      isStreaming={false}
      enterKeyMode="enter"
      onSelectProvider={nothing}
      onSelectModel={nothing}
      onSelectThoughtLevel={nothing}
      onSend={onSend}
      onCancel={nothing}
    />
  );
}

let restore: () => void;
beforeEach(() => {
  restore = installMockVeloomClient().restore;
});
afterEach(() => {
  cleanup();
  restore();
});

it("replication: switching roles respects manual changes and does not add controls in normal chat", () => {
  render(<Host />);
  const input = screen.getByRole("textbox");
  expect(screen.queryByText("目标")).toBeNull();
  fireEvent.change(input, { target: { value: "/replicate 提炼月报" } });
  expect(screen.getByText("复刻模式")).toBeTruthy();
  expect(screen.getByText("目标").getAttribute("aria-label")).toContain("集团经营月报.pptx");
  fireEvent.click(screen.getAllByText("源")[0]);
  expect(screen.getByText("目标").getAttribute("aria-label")).toContain("华东部门明细.xlsx");
  fireEvent.change(input, { target: { value: "普通消息" } });
  expect(screen.queryByText("目标")).toBeNull();
  fireEvent.change(input, { target: { value: "/replicate " } });
  expect(screen.getByText("目标").getAttribute("aria-label")).toContain("华东部门明细.xlsx");
});

const external = (name: string): PromptAttachment => ({
  id: name,
  name,
  kind: "file",
  path: "/external/" + name,
  isDirectory: name === "folder",
});
function mockDrop() {
  restore();
  const inspectLocalPaths = vi.fn(async (paths: string[]) => ({
    attachments: paths
      .flatMap((path) =>
        path === "/external/folder" ? ["A.xlsx", "B.xlsx", "C.xlsx"] : [path.split("/").at(-1)!]
      )
      .map((name) => ({
        ...external(name),
        replicationStructure: {
          linkedSheets: name === "A.xlsx",
          reportObjects: false,
          multipleSheets: name === "A.xlsx",
        },
      })),
    warnings: [],
  }));
  restore = installMockVeloomClient({
    files: {
      resolveDroppedFiles: async (files) => ({
        attachments: files.map((file) => external(file.name)),
        warnings: [],
      }),
      inspectLocalPaths,
    },
  }).restore;
  return inspectLocalPaths;
}

function drop(...names: string[]) {
  fireEvent.drop(document, {
    dataTransfer: { types: ["Files"], files: names.map((name) => new File([], name)), getData: () => "" },
  });
}

it("replication: an ordinary folder expands on command and a manual role survives later supplements", async () => {
  const inspect = mockDrop();
  render(<Host startFiles={[]} />);
  drop("folder");
  await screen.findByText("folder/");
  expect(inspect).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "/replicate " } });
  expect((await screen.findByText("目标")).getAttribute("aria-label")).toContain("A.xlsx");
  expect(screen.queryByText("folder/")).toBeNull();
  expect(inspect).toHaveBeenCalledWith(["/external/folder"], "/tmp/proj", "replicate");
  fireEvent.click(screen.getAllByText("源")[0]);
  drop("D.xlsx");
  await screen.findByText("D.xlsx");
  await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
  expect(screen.getAllByText("源")).toHaveLength(3);
  expect(screen.getByText("目标").getAttribute("aria-label")).toContain("B.xlsx");
});

it("replication: a separate final file can distinguish same-format inputs without guessing by sort order", async () => {
  const inspect = mockDrop();
  render(<Host initial="/replicate " startFiles={[]} />);
  drop("C.xlsx", "B.xlsx");
  await waitFor(() => expect(inspect).toHaveBeenCalledTimes(1));
  expect(screen.getAllByText("源")).toHaveLength(2);
  expect(screen.queryByText("目标")).toBeNull();
  drop("D.xlsx");
  expect((await screen.findByText("目标")).getAttribute("aria-label")).toContain("D.xlsx");
  expect(screen.getAllByText("源")).toHaveLength(2);
});

it("replication: files sharing their name and immediate parent are distinguishable before choosing a role", async () => {
  const files = ["A", "B"].map((id) => ({
    ...external("data.xls"),
    id,
    path: `/external/root/${id}/month/data.xls`,
  }));
  render(<Host startFiles={files} />);
  const input = screen.getByRole("textbox");
  expect(screen.queryByText(/A\/month/)).toBeNull();
  fireEvent.change(input, { target: { value: "/replicate " } });
  expect(screen.getByText(/^A\/month ·/)).toBeTruthy();
  expect(screen.getByText(/^B\/month ·/)).toBeTruthy();
  fireEvent.click(screen.getAllByText("源")[1]);
  expect(screen.getByText("目标").getAttribute("aria-label")).toContain("B/month/data.xls");
  fireEvent.change(input, { target: { value: "/replay " } });
  expect(screen.getByText(/^B\/month ·/)).toBeTruthy();
  expect(screen.queryByText("目标")).toBeNull();
});

it("replication: choose /replay and an eligible saved skill using Enter, then send exactly once", () => {
  const onSend = vi.fn();
  render(<Host onSend={onSend} />);
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "/repla", selectionStart: 6 } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("/replay ");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option").textContent).toContain("集团 月报");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("/replay 集团 月报 ");
  const withInstructions = input.value + "按本期重算";
  fireEvent.change(input, { target: { value: withInstructions, selectionStart: withInstructions.length } });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.queryByText(/暂无匹配/)).toBeNull();
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSend).toHaveBeenCalledTimes(1);
});

it("replication: Loomi uses the same saved skill selection", () => {
  const items = buildLoomiComposerMenuItems({
    atTrigger: null,
    slashTrigger: { query: "replay 集团" },
    projectFiles: [],
    compatibleSkills: skills,
    promptTemplates: [],
    conflictKeys: new Set(),
  });
  expect(items.map((s) => s.insertText)).toEqual(["/replay 集团 月报 "]);
  expect(items[0].sourceLabel).toBe("XLSX · 2 个分片");
  render(
    <LoomiComposerMenu items={items} kind="skill" activeIndex={0} onSelect={vi.fn()} onHover={vi.fn()} />
  );
  expect(screen.getByText("参数对照表")).toBeTruthy();
  expect(screen.queryByText("已启用技能")).toBeNull();
});

it("filters replay skills by full pinyin or initials and preserves existing instructions and files", async () => {
  const onSend = vi.fn();
  render(<Host onSend={onSend} />);
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  for (const query of ["jituanyuebao", "JTYB 本月按万元汇总"]) {
    const value = "/replay " + query;
    fireEvent.change(input, { target: { value, selectionStart: value.length } });
    const result = await screen.findByRole("option");
    expect(result.textContent).toContain("XLSX · 2 个分片");
    expect(result.querySelector(".lucide-file-spreadsheet")).toBeTruthy();
  }
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("/replay 集团 月报 本月按万元汇总");
  expect(screen.getByText("集团经营月报.pptx")).toBeTruthy();
  expect(onSend).not.toHaveBeenCalled();
});

it("draft selection survives a rename and restart, including busy Enter, and releases on an edited skill name", async () => {
  const queueFollowup = vi.fn(async () => ({ ok: true }));
  const steer = vi.fn(async () => ({ ok: true }));
  const handleSend = vi.fn();
  function Chat({ busy = false, renamed = false }: { busy?: boolean; renamed?: boolean }) {
    const { input, edit, selectReplay, replay } = useChatText("test-project", "selection-session");
    const app = {
      input,
      setInput: edit,
      selectReplay,
      replay,
      prefs: { preferences: MOCK_DEFAULT_PREFERENCES },
      ext: {
        skills: renamed
          ? [
              { ...skills[0], name: "已改名" },
              { ...skills[0], managedPersonalId: "reused" },
              { ...skills[0], name: "季报", managedPersonalId: "quarterly" },
            ]
          : skills,
      },
      loom: { loomEnabled: false, loom2Snapshot: null },
      stream: { commandsBySession: {} },
      nav: {},
      actions: { handleSend },
      chatMemory: { activeQueuedItems: [] },
      agentWorkflow: { queueFollowup, steer, queue: { nextStep: [], nextTurn: [] } },
      activeSessionId: "selection-session",
      activeProjectId: "test-project",
      currentProviderId: "api:default",
      activeProject: null,
      providers: [],
      sessions: [],
      attachments: [],
      setAttachments: nothing,
      isStreaming: busy,
    } as unknown as AppState;
    return renderAppComposer(app, false);
  }
  const write = (value: string) =>
    fireEvent.change(screen.getByRole("textbox"), { target: { value, selectionStart: value.length } });
  const enter = () => fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
  try {
    const first = render(<Chat />);
    write("/replay ");
    fireEvent.mouseDown(screen.getByRole("option"));
    first.unmount();
    const second = render(<Chat renamed />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("/replay 集团 月报 ");
    write("/replay 集团 月报 换算为万元");
    enter();
    expect(handleSend).toHaveBeenCalledWith(false, {
      replay: { name: "集团 月报", selectedSkillId: "monthly" },
    });
    second.rerender(<Chat renamed busy />);
    enter();
    expect(queueFollowup).toHaveBeenCalledWith(
      "selection-session",
      "/replay 集团 月报 换算为万元",
      undefined,
      { name: "集团 月报", selectedSkillId: "monthly" }
    );
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(""));
    write("/replicate 本期");
    enter();
    expect(queueFollowup).toHaveBeenCalledWith("selection-session", "/replicate 本期");
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(""));
    expect(steer).not.toHaveBeenCalled();
    second.rerender(<Chat renamed />);
    write("/replay 已改名");
    fireEvent.mouseDown(screen.getByRole("option"));
    write("/replay 季报 检查环比");
    enter();
    expect(handleSend).toHaveBeenLastCalledWith(false, {
      replay: { name: "季报", selectedSkillId: "quarterly" },
    });
    second.unmount();
  } finally {
    clearSessionDraft("test-project", "selection-session");
  }
});

it("lists a named parameter table only in replay and keeps a same-name ordinary skill callable", () => {
  expect(buildSlashOptions("集团", [], skills).map((x) => x.description)).toEqual(["普通技能"]);
  const entries = buildLoomiComposerMenuItems({
    atTrigger: null,
    slashTrigger: { query: "集团" },
    projectFiles: [],
    compatibleSkills: skills,
    promptTemplates: [],
    conflictKeys: new Set(),
  });
  expect(entries.map((x) => x.subtitle)).toEqual(["普通技能"]);
  expect(buildSlashOptions("replay 集团", [], skills).map((x) => x.description)).toEqual([
    skills[0].description,
  ]);
});
