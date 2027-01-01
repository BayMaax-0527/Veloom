import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { LiteCardView, LiteFactView } from "@veloom/shared/LoomLite.js";
import type { ManagedPersonalSkill } from "@veloom/shared/Types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { LoomiMemoryCard } from "./LoomiRichCards.js";
import { PluginsSkillsDirectory } from "./PluginsSkillsDirectory.js";

type AgentController = Parameters<typeof LoomiMemoryCard>[0]["agent"];

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
  vi.restoreAllMocks();
});

describe("LoomiMemoryCard preference provenance & stopPreference (M07)", () => {
  it("renders owner/inferred provenance and dispatches stopPreference for active inferred preferences", () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const agent = {
      pending: false,
      run,
      focus: vi.fn(),
      focusWork: vi.fn(),
      view: { turns: [], cards: [], work: [], gaps: [] },
    } as unknown as AgentController;

    const facts: LiteFactView[] = [
      {
        id: "f-inferred",
        text: "回复应当礼貌且简短",
        validFrom: Date.now() - 86400000,
        createdAt: Date.now() - 86400000,
        basisKind: "inferred",
        factKind: "preference",
        scopeTarget: "bob@client.example",
        preferenceEvidenceCount: 2,
        citations: [{ originalId: "o1", title: "报价回信" }],
      },
      {
        id: "f-owner",
        text: "对外报价单必须注明不含税",
        validFrom: Date.now() - 86400000,
        createdAt: Date.now() - 86400000,
        basisKind: "owner",
        factKind: "preference",
        citations: [{ originalId: "o2", title: "本人设定" }],
      },
    ];
    const card: LiteCardView = {
      id: "c-mem",
      title: "记忆核查",
      statusBadge: "记忆核查",
      preparedSummary: "偏好核查",
      facets: { memoryInspect: ["f-inferred", "f-owner"] },
      citations: [],
      facts,
      state: "open",
      updatedAt: Date.now(),
      domain: "work",
    };

    render(<LoomiMemoryCard card={card} facts={facts} agent={agent} />);

    expect(screen.getByText(/根据 2 次已采纳改稿推测/)).toBeTruthy();
    expect(screen.getByText(/bob@client\.example/)).toBeTruthy();
    expect(screen.getByText(/你明确说过/)).toBeTruthy();

    const stopButtons = screen.getAllByRole("button", { name: "停止采用" });
    expect(stopButtons).toHaveLength(1);
    fireEvent.click(stopButtons[0]!);
    expect(run).toHaveBeenCalledWith({ op: "stopPreference", factId: "f-inferred" });
  });
});

describe("PluginsSkillsDirectory managed personal skills lifecycle (M15/M16)", () => {
  it("supports creating, disabling, approving restored skills, and moving managed personal skills to Trash", async () => {
    const managedList: ManagedPersonalSkill[] = [
      {
        id: "ps:quote-1",
        slug: "quote-1",
        name: "vendor-quote-review",
        description: "统一口径整理供应商报价",
        path: "/tmp/skills/quote-1/SKILL.md",
        enabled: true,
        contentSha256: "abc123",
        externallyModified: false,
        pendingRestoreApproval: false,
        createdAt: "2026-12-26T00:00:00Z",
        updatedAt: "2026-12-26T00:00:00Z",
      },
      {
        id: "ps:restored-2",
        slug: "restored-2",
        name: "weekly-brief-template",
        description: "周报汇总结构",
        path: "/tmp/skills/restored-2/SKILL.md",
        enabled: false,
        contentSha256: "def456",
        externallyModified: false,
        pendingRestoreApproval: true,
        createdAt: "2026-12-26T00:00:00Z",
        updatedAt: "2026-12-26T00:00:00Z",
      },
    ];

    const listPersonalSkills = vi.fn().mockResolvedValue(managedList);
    const savePersonalSkill = vi.fn().mockResolvedValue({ ok: true, skill: managedList[0] });
    const togglePersonalSkill = vi.fn().mockResolvedValue({ ok: true, skills: managedList });
    const approveRestoredPersonalSkill = vi.fn().mockResolvedValue({ ok: true, skills: managedList });
    const removePersonalSkill = vi.fn().mockResolvedValue({ ok: true, skills: [] });
    const onReloadExtensions = vi.fn().mockResolvedValue(undefined);
    const showNotice = vi.fn();

    (window as unknown as { veloom: unknown }).veloom = {
      extensions: {
        revealExtensionPath: vi.fn().mockResolvedValue({ ok: true }),
        importSkillFolder: vi.fn().mockResolvedValue({ ok: false }),
        listPersonalSkills,
        savePersonalSkill,
        togglePersonalSkill,
        approveRestoredPersonalSkill,
        removePersonalSkill,
      },
    };

    render(
      <>
        <PluginsSkillsDirectory
          skills={[
            {
              name: "vendor-quote-review",
              description: "统一口径整理供应商报价",
              path: "/tmp/skills/quote-1/SKILL.md",
              scope: "global",
              managedPersonalId: "ps:quote-1",
              enabled: true,
            },
          ]}
          installedEntries={[]}
          hasProject={false}
          skillSearch=""
          onSkillSearchChange={() => {}}
          busyKeys={new Set()}
          runAction={async (_k, fn) => {
            await fn();
          }}
          onReloadExtensions={onReloadExtensions}
          showNotice={showNotice}
        />
        <ConfirmDialogHost />
      </>
    );

    await waitFor(() => {
      expect(screen.getByText("确认恢复并启用")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "停用" }));
    await waitFor(() => {
      expect(togglePersonalSkill).toHaveBeenCalledWith("ps:quote-1", false);
    });

    fireEvent.click(screen.getByRole("button", { name: "确认恢复并启用" }));
    await waitFor(() => {
      expect(approveRestoredPersonalSkill).toHaveBeenCalledWith("ps:restored-2");
    });

    fireEvent.click(screen.getByRole("button", { name: "新建个人技能" }));
    fireEvent.change(screen.getByPlaceholderText(/供应商比价流程/), {
      target: { value: "contract-check" },
    });
    fireEvent.change(screen.getByPlaceholderText(/一句话说明/), {
      target: { value: "合同核对常用步骤" },
    });
    fireEvent.change(screen.getByPlaceholderText(/适用条件/), {
      target: { value: "## 步骤\n1. 核对甲乙方\n2. 核对付款节点" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存技能" }));

    await waitFor(() => {
      expect(savePersonalSkill).toHaveBeenCalledWith({
        name: "contract-check",
        description: "合同核对常用步骤",
        body: "## 步骤\n1. 核对甲乙方\n2. 核对付款节点",
      });
    });

    const trashButtons = screen.getAllByRole("button", { name: "移入废纸篓" });
    fireEvent.click(trashButtons[0]!);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除" }));
    await waitFor(() => {
      expect(removePersonalSkill).toHaveBeenCalledWith("ps:quote-1");
    });
  });
});
