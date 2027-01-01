import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getActiveLocale, setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  ManagedPersonalSkill,
  PersonalSkillReviewDraft,
  SavePersonalSkillInput,
  StreamEvent,
} from "@veloom/shared/Types.js";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { usePersonalSkillReview } from "../app/UsePersonalSkillReview.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { PersonalSkillEditorModal } from "./PersonalSkillEditorModal.js";
import { PluginsSkillsDirectory } from "./PluginsSkillsDirectory.js";
import { PluginsWorkbenchView } from "./PluginsWorkbenchView.js";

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
const save = () => fireEvent.click(screen.getByRole("button", { name: "保存对照表" }));
const edit = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

it("opens the changed section, preserves edits across tabs, and retries without losing any sections", async () => {
  const submit = vi
    .fn<(input: SavePersonalSkillInput) => Promise<string | null>>()
    .mockRejectedValueOnce(Error("写入失败"))
    .mockResolvedValueOnce(null);
  const close = vi.fn();
  render(<PersonalSkillEditorModal open initialDraft={draft} onSubmit={submit} onClose={close} />);
  expect(screen.getByRole("dialog", { name: "审阅参数对照表变更" })).toBeTruthy();
  expect(screen.getAllByRole("tab")).toHaveLength(5);
  expect(screen.getByRole("tab", { name: /内部抵销.*有变更/ }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByText(/retired/)).toBeTruthy();
  edit(/分片 内部抵销/, "按实际发生额抵销");
  activate(/^主要参数/);
  expect(screen.getByDisplayValue(/保留总纲/)).toBeTruthy();
  edit(/^参数$/, "修订总纲\n");
  activate(/内部抵销/);
  expect(screen.getByDisplayValue("按实际发生额抵销")).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  save();
  expect(screen.getByRole("button", { name: "保存中…", busy: true }).hasAttribute("disabled")).toBe(true);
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
  edit(/分片 内部抵销/, fit + "x");
  activate(/^主要参数/);
  save();
  expect(screen.getByRole("alert").textContent).toContain("48 KiB");
  expect(submit).not.toHaveBeenCalled();
  edit(/分片 内部抵销/, fit);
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
  edit(/^简介$/, "调整简介");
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
  edit(/分片 内部抵销/, "更新抵销");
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
  fireEvent.keyDown(screen.getByLabelText(/分片 内部抵销/), { key: "Escape" });
  await screen.findByDisplayValue("另一份月报");
  expect(resolvePersonalSkillReview).toHaveBeenCalledExactlyOnceWith("first", { approved: false });
  expect(hide).not.toHaveBeenCalled();
  emit({ type: "personal_skill_review_resolved", requestId: "second" });
  expect(screen.queryByRole("tab")).toBeNull();
  expect(resolvePersonalSkillReview).toHaveBeenCalledOnce();
});

function MainReview({ event }: { event: StreamEvent }) {
  const { onSkillEvent, editor } = usePersonalSkillReview();
  useEffect(() => {
    onSkillEvent(event);
    onSkillEvent(event);
  }, [event, onSkillEvent]);
  return editor;
}

it("main chat reviews a parameter reference table once and never describes its fields as executable instructions", async () => {
  const resolvePersonalSkillReview = vi.fn().mockResolvedValue({ ok: true });
  restore = installMockVeloomClient({ extensions: { resolvePersonalSkillReview } }).restore;
  const event: StreamEvent = {
    type: "personal_skill_review_request",
    requestId: "table",
    draft: { ...draft, overwriteManagedId: undefined, removeShards: undefined, changedShards: undefined },
  };
  render(<MainReview event={event} />);
  const dialog = await screen.findByRole("dialog", { name: "审阅并保存参数对照表" });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByLabelText("表名")).toBeTruthy();
  expect(screen.getByLabelText("简介")).toBeTruthy();
  expect(screen.getByLabelText("参数")).toBeTruthy();
  expect(screen.getByRole("tablist", { name: "参数与分片" })).toBeTruthy();
  const text = [
    dialog.textContent,
    ...Array.from(dialog.querySelectorAll("input,textarea"), (el) => el.getAttribute("placeholder")),
  ].join(" ");
  for (const word of ["技能", "指令", "步骤"]) expect(text).not.toContain(word);
  expect(text).toContain("字段关系");
  edit(/^参数$/, "来源为各分部的月度流水，金额单位为元。");
  save();
  await waitFor(() =>
    expect(resolvePersonalSkillReview).toHaveBeenCalledExactlyOnceWith("table", {
      approved: true,
      name: skill.name,
      description: skill.description,
      body: "来源为各分部的月度流水，金额单位为元。",
      shards: parts,
    })
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("groups legacy and new tables separately from ordinary skills and acts on the selected file", async () => {
  const current = {
    ...skill,
    id: "managed:revenue",
    path: "/owned/revenue/REFERENCE.md",
    name: "revenue-Q1",
  };
  const pending = { ...skill, enabled: false, pendingRestoreApproval: true };
  const revealExtensionPath = vi.fn(),
    togglePersonalSkill = vi.fn().mockResolvedValue({ ok: true });
  const approveRestoredPersonalSkill = vi.fn().mockResolvedValue({ ok: true });
  const showNotice = vi.fn();
  restore = installMockVeloomClient({
    extensions: {
      listPersonalSkills: async () => [current, pending],
      revealExtensionPath,
      togglePersonalSkill,
      approveRestoredPersonalSkill,
    },
  }).restore;
  render(
    <PluginsSkillsDirectory
      skills={[
        { ...current, managedPersonalId: current.id, scope: "global" },
        {
          name: "common-workflow",
          path: "/shared/ordinary/SKILL.md",
          scope: "global",
          description: "常用资料整理",
        },
      ]}
      installedEntries={[]}
      hasProject={false}
      skillSearch=""
      onSkillSearchChange={vi.fn()}
      busyKeys={new Set()}
      runAction={async (_key, task) => {
        await task();
      }}
      onReloadExtensions={async () => {}}
      showNotice={showNotice}
    />
  );
  fireEvent.click(await screen.findByRole("tab", { name: /参数对照表.*2/ }));
  expect(screen.getAllByRole("article")).toHaveLength(2);
  expect(screen.queryByText("Common Workflow")).toBeNull();
  const currentFile = screen.getByRole("button", { name: current.name });
  expect(currentFile.title).not.toContain("SKILL.md");
  fireEvent.click(currentFile);
  expect(revealExtensionPath).toHaveBeenCalledWith(current.path);
  fireEvent.click(screen.getByRole("button", { name: "停用" }));
  await waitFor(() => expect(showNotice).toHaveBeenCalledWith("已停用参数对照表「revenue-Q1」。"));
  expect(togglePersonalSkill).toHaveBeenCalledWith(current.id, false);
  fireEvent.click(screen.getByRole("button", { name: "确认恢复并启用" }));
  await waitFor(() => expect(showNotice).toHaveBeenCalledWith("已恢复并启用参数对照表「集团月报」。"));
  expect(approveRestoredPersonalSkill).toHaveBeenCalledWith(skill.id);
  fireEvent.click(screen.getByRole("tab", { name: /个人/ }));
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByText("Common Workflow")).toBeTruthy();
});

it("uses business parameters and sections in English for both old and new table formats", () => {
  const previous = getActiveLocale();
  setActiveLocale("en-US");
  try {
    render(
      <PersonalSkillEditorModal
        open
        editingSkill={skill}
        initialBody="Source ledger"
        initialShards={parts}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
      />
    );
    const dialog = screen.getByRole("dialog", { name: "Edit parameter reference table" });
    expect(dialog.textContent).not.toMatch(/skill|steps|instructions/i);
    expect(screen.getByLabelText("Table name")).toBeTruthy();
    expect(screen.getByLabelText("Parameters")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save table" })).toBeTruthy();
  } finally {
    cleanup();
    setActiveLocale(previous);
  }
});

it("keeps all disabled tables discoverable in the workbench even when the runtime list omits them", async () => {
  const listPersonalSkills = vi.fn(async () => [{ ...skill, enabled: false }]);
  restore = installMockVeloomClient({ extensions: { listPersonalSkills } }).restore;
  render(
    <PluginsWorkbenchView
      activeView={{ kind: "skills" }}
      onSelectView={vi.fn()}
      catalog={null}
      loadingCatalog={false}
      onRefreshCatalog={vi.fn()}
      plugins={[]}
      skills={[]}
      installedEntries={[]}
      authProbes={{}}
      onUpdateAuthProbe={vi.fn()}
      onReloadExtensions={vi.fn()}
      project={null}
      providers={[]}
      activeProviderId="codex"
      activeEngineLabel="Codex"
      engineFilterOnlyCurrent={false}
      onToggleEngineFilter={vi.fn()}
      onRunPromptInChat={vi.fn()}
    />
  );
  await screen.findByRole("tab", { name: /参数对照表.*1/ });
  expect(screen.getByRole("button", { name: /技能与参数对照表.*1/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "启用" })).toBeTruthy();
  expect(listPersonalSkills).toHaveBeenCalledOnce();
});

const parameterRecord = {
  name: "parameters",
  title: "旧标题",
  contentMarkdown: "金额格式为千分位，保留两位小数。\n",
};
const logicText = "仅保留本期有业务的分部，按净收入降序。\n";

it("reviews logic before reference parameters in one table without reordering writes", async () => {
  const { emit, resolvePersonalSkillReview } = await openPopup();
  const extra = { ...parts[0]!, name: "parameters_old" };
  emit({
    type: "personal_skill_review_request",
    requestId: "two",
    loomi: true,
    draft: {
      ...draft,
      overwriteManagedId: undefined,
      body: logicText,
      changedShards: undefined,
      removeShards: undefined,
      shards: [extra, parameterRecord],
    },
  });
  await screen.findByRole("tab", { name: "核心复刻逻辑", selected: true });
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "核心复刻逻辑",
    "参考参数对照表",
    "原始数据",
  ]);
  expect((screen.getByRole("textbox", { name: "核心复刻逻辑" }) as HTMLTextAreaElement).value).toBe(
    logicText
  );
  expect(screen.getByRole("dialog", { name: "审阅并保存参数对照表" }).textContent).toContain(
    "先核实本期变化并更正数据，再参考参数优化版式"
  );
  activate(/^参考参数对照表/);
  expect((screen.getByRole("textbox", { name: "参考参数对照表" }) as HTMLTextAreaElement).value).toBe(
    parameterRecord.contentMarkdown
  );
  fireEvent.change(screen.getByRole("textbox", { name: "参考参数对照表" }), {
    target: { value: "金额保留一位小数。" },
  });
  activate(/^核心复刻逻辑/);
  expect((screen.getByRole("textbox", { name: "核心复刻逻辑" }) as HTMLTextAreaElement).value).toBe(
    logicText
  );
  expect(resolvePersonalSkillReview).not.toHaveBeenCalled();
  save();
  await waitFor(() =>
    expect(resolvePersonalSkillReview).toHaveBeenCalledExactlyOnceWith("two", {
      approved: true,
      name: skill.name,
      description: skill.description,
      body: logicText,
      shards: [extra, { ...parameterRecord, contentMarkdown: "金额保留一位小数。" }],
    })
  );
});

it("highlights a revised parameters record and edits it without touching other sections", async () => {
  const onSubmit = vi.fn().mockResolvedValue(null);
  render(
    <PersonalSkillEditorModal
      open
      editingSkill={{ ...skill, externallyModified: true }}
      initialBody={logicText}
      initialShards={[parts[1]!, parameterRecord]}
      changedShards={["parameters"]}
      onSubmit={onSubmit}
      onClose={vi.fn()}
    />
  );
  expect(screen.getByRole("tab", { name: /参考参数对照表.*有变更/, selected: true })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "参考参数对照表" }), {
    target: { value: "版式按本期增列" },
  });
  save();
  await waitFor(() =>
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        overwriteManagedId: skill.id,
        body: logicText,
        shards: [{ ...parameterRecord, contentMarkdown: "版式按本期增列" }],
      })
    )
  );
});
