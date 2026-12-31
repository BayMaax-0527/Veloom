import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  ManagedPersonalSkill,
  PersonalSkillReviewDraft,
  SavePersonalSkillInput,
  StreamEvent,
} from "@veloom/shared/Types.js";
import { afterEach, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { PersonalSkillEditorModal } from "./PersonalSkillEditorModal.js";
import { PluginsSkillsDirectory } from "./PluginsSkillsDirectory.js";

const summary = "保留总纲的硬换行  \n按当期流水核对。\n";
const parts = ["原始数据", "内部抵销", "公式与校验", "交付格式"].map((title, i) => ({
  name: "part_" + (i + 1),
  title,
  contentMarkdown: `## ${title}\n第 ${i + 1} 片  \n`,
}));
const skill: ManagedPersonalSkill = {
  id: "managed:accounts",
  name: "集团月报",
  description: "集团月度经营报表",
  kind: "replication",
  targetFormat: "xlsx",
  path: "/owned/monthly/SKILL.md",
  slug: "monthly",
  enabled: true,
  externallyModified: false,
  pendingRestoreApproval: false,
  createdAt: "2026-11-01",
  updatedAt: "2026-12-01",
  contentSha256: "a".repeat(64),
  shards: parts.map((part) => ({
    name: part.name,
    title: part.title,
    sha256: "c".repeat(64),
    sizeBytes: 45,
  })),
};
const draft: PersonalSkillReviewDraft = {
  name: skill.name,
  description: skill.description,
  kind: "replication",
  targetFormat: "xlsx",
  body: summary,
  overwriteManagedId: skill.id,
  shards: parts,
  bodyChanged: false,
  changedShards: ["part_2"],
  removeShards: ["retired"],
  risks: [],
};
let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  restore = undefined;
});

const activate = (name: RegExp) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });
const save = () => fireEvent.click(screen.getByRole("button", { name: "保存技能" }));
const edit = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

it("opens the changed section, preserves edits across tabs, and retries without losing any sections", async () => {
  const submit = vi
    .fn<(input: SavePersonalSkillInput) => Promise<string | null>>()
    .mockRejectedValueOnce(Error("写入失败"))
    .mockResolvedValueOnce(null);
  const close = vi.fn();
  render(<PersonalSkillEditorModal open initialDraft={draft} onSubmit={submit} onClose={close} />);
  expect(screen.getAllByRole("tab")).toHaveLength(5);
  expect(screen.getByRole("tab", { name: /内部抵销.*有变更/ }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByText(/retired/)).toBeTruthy();
  edit(/分片 part_2/, "按实际发生额抵销");
  activate(/^总纲/);
  expect(screen.getByDisplayValue(/保留总纲/)).toBeTruthy();
  edit(/步骤与规范/, "修订总纲\n");
  activate(/内部抵销/);
  expect(screen.getByDisplayValue("按实际发生额抵销")).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  save();
  expect((await screen.findByRole("alert")).textContent).toContain("写入失败");
  expect(close).not.toHaveBeenCalled();
  save();
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(submit.mock.calls[1][0]).toMatchObject({
    body: "修订总纲\n",
    kind: "replication",
    targetFormat: "xlsx",
    removeShards: ["retired"],
    shards: parts.map((part, i) => (i === 1 ? { ...part, contentMarkdown: "按实际发生额抵销" } : part)),
  });
});

it("checks multi-byte Markdown at the same UTF-8 limit in a tab that is not focused", async () => {
  const submit = vi.fn().mockResolvedValue(null);
  render(<PersonalSkillEditorModal open initialDraft={draft} onSubmit={submit} onClose={vi.fn()} />);
  const fit = "账".repeat(16 * 1024);
  edit(/分片 part_2/, fit + "x");
  activate(/^总纲/);
  save();
  expect(screen.getByRole("alert").textContent).toContain("48 KiB");
  expect(submit).not.toHaveBeenCalled();
  edit(/分片 part_2/, fit);
  save();
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
});

it("editing via settings keeps the managed identity and sends only changed shard content", async () => {
  const savePersonalSkill = vi.fn().mockResolvedValue({ ok: true, skill });
  const readPersonalSkill = vi
    .fn()
    .mockResolvedValue({ ok: true, data: { skill, body: summary, rawMarkdown: summary, shards: parts } });
  restore = installMockVeloomClient({
    extensions: { listPersonalSkills: async () => [skill], readPersonalSkill, savePersonalSkill },
  }).restore;
  render(
    <PluginsSkillsDirectory
      skills={[{ ...skill, managedPersonalId: skill.id, scope: "global" }]}
      installedEntries={[]}
      hasProject={false}
      skillSearch=""
      onSkillSearchChange={vi.fn()}
      busyKeys={new Set()}
      runAction={async (_key, task) => {
        await task();
      }}
      onReloadExtensions={async () => {}}
      showNotice={vi.fn()}
    />
  );
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  await screen.findByRole("tab", { name: "内部抵销" });
  edit(/适用场景简介/, "调整简介");
  save();
  const expected = {
    overwriteManagedId: skill.id,
    name: skill.name,
    description: "调整简介",
    body: summary,
    kind: "replication",
    targetFormat: "xlsx",
  };
  await waitFor(() => expect(savePersonalSkill).toHaveBeenCalledWith(expected));
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  await screen.findByRole("tab", { name: "内部抵销" });
  activate(/内部抵销/);
  edit(/分片 part_2/, "更新抵销");
  save();
  await waitFor(() =>
    expect(savePersonalSkill).toHaveBeenLastCalledWith({
      ...expected,
      description: skill.description,
      shards: [{ ...parts[1], contentMarkdown: "更新抵销" }],
    })
  );
});

it("reapproving an outside change submits that exact section even without typing", async () => {
  const submit = vi.fn().mockResolvedValue(null);
  const external = parts.map((part, index) =>
    index === 1 ? { ...part, contentMarkdown: "已核对的外改分片" } : part
  );
  render(
    <PersonalSkillEditorModal
      open
      editingSkill={{ ...skill, externallyModified: true }}
      initialBody={summary}
      initialShards={external}
      changedShards={[parts[1].name]}
      onSubmit={submit}
      onClose={vi.fn()}
    />
  );
  expect(screen.getByRole("tab", { name: /内部抵销.*有变更/ }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByDisplayValue("已核对的外改分片")).toBeTruthy();
  save();
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ overwriteManagedId: skill.id, shards: [external[1]] })
    )
  );
});

async function openPopup() {
  let dispatch!: (event: StreamEvent) => void;
  const resolvePersonalSkillReview = vi.fn().mockResolvedValue({ ok: true });
  const hide = vi.fn();
  restore = installMockVeloomClient({
    loomiPopup: {
      onEvent: (fn) => {
        dispatch = fn;
        return () => {};
      },
      hide,
      context: async () => ({
        enabled: true,
        project: null,
        appearance: undefined,
        domain: "work",
        theme: "light",
        enterKeyMode: "enter",
        models: [],
      }),
    },
    extensions: { resolvePersonalSkillReview },
  }).restore;
  render(<LoomiDialog />);
  await screen.findByLabelText("给 Loomi 发消息");
  return { emit: (event: StreamEvent) => act(() => dispatch(event)), resolvePersonalSkillReview, hide };
}

it("Loomi approves one full package over 512 KiB with no main window and no duplicate decision", async () => {
  const { emit, resolvePersonalSkillReview, hide } = await openPopup();
  const shards = Array.from({ length: 24 }, (_, i) => ({
    name: "chapter_" + i,
    contentMarkdown: "a".repeat(24000),
  }));
  emit({
    type: "personal_skill_review_request",
    requestId: "full",
    loomi: true,
    draft: { ...draft, changedShards: ["chapter_23"], shards },
  });
  await screen.findByRole("tab", { name: /chapter_23/ });
  expect(screen.getAllByRole("tab")).toHaveLength(25);
  edit(/分片 chapter_23/, "已人工修订");
  save();
  await waitFor(() => expect(resolvePersonalSkillReview).toHaveBeenCalledOnce());
  const [id, result] = resolvePersonalSkillReview.mock.calls[0];
  expect(id).toBe("full");
  expect(result).toEqual({
    approved: true,
    name: skill.name,
    description: skill.description,
    body: summary,
    removeShards: ["retired"],
    shards: [...shards.slice(0, 23), { name: "chapter_23", contentMarkdown: "已人工修订" }],
  });
  expect(hide).not.toHaveBeenCalled();
});

it("Loomi Escape cancels only the active review, and a host resolution closes the next one", async () => {
  const { emit, resolvePersonalSkillReview, hide } = await openPopup();
  emit({ type: "personal_skill_review_request", requestId: "first", loomi: true, draft });
  await screen.findByRole("tab", { name: /内部抵销/ });
  emit({
    type: "personal_skill_review_request",
    requestId: "second",
    loomi: true,
    draft: { ...draft, name: "另一份月报" },
  });
  fireEvent.keyDown(screen.getByLabelText(/分片 part_2/), { key: "Escape" });
  await screen.findByDisplayValue("另一份月报");
  expect(resolvePersonalSkillReview).toHaveBeenCalledExactlyOnceWith("first", { approved: false });
  expect(hide).not.toHaveBeenCalled();
  emit({ type: "personal_skill_review_resolved", requestId: "second" });
  expect(screen.queryByRole("tab")).toBeNull();
  expect(resolvePersonalSkillReview).toHaveBeenCalledOnce();
});
