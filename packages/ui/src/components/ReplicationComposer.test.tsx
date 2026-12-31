import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PromptAttachment, SkillInfo } from "@veloom/shared/Types.js";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { Composer } from "./Composer.js";
import { buildLoomiComposerMenuItems } from "./LoomiComposerMenu.js";

const skills: SkillInfo[] = [
  {
    name: "集团 月报",
    kind: "replication",
    description: "按部门汇总净额与内部抵销",
    targetFormat: "xlsx",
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
});
