import { DEFAULT_LOOMI_APPEARANCE } from "@veloom/shared";
import {
  cloneDefaultPromptTemplates,
  formatLocalIsoDate,
  type PromptTemplateItem,
} from "@veloom/shared/PromptTemplates.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  PromptAttachment,
  SkillInfo,
} from "@veloom/shared/Types.js";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import type { LiteView } from "@veloom/shared/LoomLite.js";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import {
  createEmptyCoreState,
  createMockVeloomClient,
  installMockVeloomClient,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { Composer } from "./Composer.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import { SettingsPromptTemplatesSection } from "./SettingsPromptTemplatesSection.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeBasePreferences(templates?: PromptTemplateItem[]): AppPreferences {
  return {
    theme: "system",
    contentFontSize: 14,
    codeFontSize: 12,
    enterKeyMode: "enter",
    defaultProviderId: "openai",
    defaultModelId: "gpt-4.1",
    defaultThoughtLevel: null,
    closeBehavior: "tray",
    openAtLogin: false,
    notifications: {
      chatCompletedInBackground: true,
      scheduleCompleted: true,
      permissionNeededInBackground: true,
      todoDueReminder: true,
      loomDecisionReady: true,
    },
    cliOverrides: {},
    hiddenCliProviders: [],
    cliInstallDir: null,
    promptTemplates: templates ?? cloneDefaultPromptTemplates(),
    promptTemplatesCustomized: false,
  };
}

function ComposerHarness({
  projectName = "2026 Q2 采购项目",
  templates = cloneDefaultPromptTemplates(),
  skills = [],
  initialAttachments = [],
  onSend,
}: {
  projectName?: string | null;
  templates?: PromptTemplateItem[];
  skills?: SkillInfo[];
  initialAttachments?: PromptAttachment[];
  onSend: () => void;
}) {
  const [value, setValue] = useState("");
  const [attachments, setAttachments] = useState<PromptAttachment[]>(initialAttachments);
  return (
    <Composer
      value={value}
      onChange={setValue}
      draftScopeKey="session-tpl"
      attachments={attachments}
      onChangeAttachments={setAttachments}
      projectRoot={projectName ? "/workspace/proc" : null}
      projectName={projectName}
      loomEnabled={false}
      availableCommands={[]}
      skills={skills}
      promptTemplates={templates}
      providers={[]}
      providerId="openai"
      config={null}
      selectedModelId="gpt-4.1"
      selectedThoughtLevel={null}
      loadingConfig={false}
      isStreaming={false}
      onSelectProvider={() => {}}
      onSelectModel={() => {}}
      onSelectThoughtLevel={() => {}}
      onSend={onSend}
      onCancel={() => {}}
    />
  );
}

function LoomiMainHarness({
  snapshot,
  templates,
  skills,
  projectName = "华东采购项目",
}: {
  snapshot: CoreState;
  templates: PromptTemplateItem[];
  skills?: SkillInfo[];
  projectName?: string | null;
}) {
  const agent = useProactiveAgent(true, 0, "proj-1");
  return (
    <ProactiveAgentView
      agent={agent}
      snapshot={snapshot}
      defaultDomain="work"
      project={projectName ? { id: "proj-1", path: "/workspace/proc", name: projectName } : null}
      enterKeyMode="enter"
      promptTemplates={templates}
      running={false}
      onSettings={vi.fn()}
      onRun={vi.fn().mockResolvedValue(undefined)}
      onRefresh={vi.fn().mockResolvedValue(undefined)}
      {...(skills ? {} : {})}
    />
  );
}

function SettingsHost({
  initialPrefs,
  patches,
}: {
  initialPrefs: AppPreferences;
  patches: AppPreferencesPatch[];
}) {
  const [prefs, setPrefs] = useState(initialPrefs);
  return (
    <SettingsPromptTemplatesSection
      preferences={prefs}
      skills={[{ name: "weekly", scope: "plugin" }]}
      engineCommands={[{ name: "deploy" }]}
      onUpdatePreferences={async (patch) => {
        patches.push(patch);
        const next: AppPreferences = {
          ...prefs,
          ...(patch.promptTemplates !== undefined ? { promptTemplates: patch.promptTemplates } : {}),
          ...(patch.promptTemplatesCustomized !== undefined
            ? { promptTemplatesCustomized: patch.promptTemplatesCustomized }
            : {}),
        };
        setPrefs(next);
        return next;
      }}
    />
  );
}

describe("B3-04 Prompt Templates (Settings CRUD, conflict resolution, and shared expansion)", () => {
  it("supports creating, editing, deleting, and detecting builtin/skill/template conflicts in Settings", async () => {
    const initialPrefs = makeBasePreferences();
    const patches: AppPreferencesPatch[] = [];
    const client = createMockVeloomClient({});

    render(
      <VeloomClientProvider client={client}>
        <SettingsHost initialPrefs={initialPrefs} patches={patches} />
        <ConfirmDialogHost />
      </VeloomClientProvider>
    );

    // Built-in weekly shows live conflict badge because a plugin skill named weekly is installed
    expect(screen.getByText(/同名冲突 · 插件技能/)).toBeTruthy();

    // Create a new template and verify builtin conflict warning on /compact + duplicate block on /weekly
    fireEvent.click(screen.getByRole("button", { name: "新建模板" }));
    const triggerInput = screen.getByLabelText("触发词（不含 /）");
    const titleInput = screen.getByLabelText("标题");
    const bodyInput = screen.getByLabelText("模板正文");

    fireEvent.change(triggerInput, { target: { value: "weekly" } });
    expect(screen.getByText(/个人模板触发词不可重复/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "保存模板" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(triggerInput, { target: { value: "compact" } });
    expect(screen.getByText(/内置命令/)).toBeTruthy();

    fireEvent.change(triggerInput, { target: { value: "vendor-audit" } });
    fireEvent.change(titleInput, { target: { value: "供应商稽核" } });
    fireEvent.change(bodyInput, { target: { value: "项目：{{project}}\n材料：{{selection}}" } });
    fireEvent.click(screen.getByRole("button", { name: "保存模板" }));

    await screen.findByText("/vendor-audit");
    expect(patches.at(-1)?.promptTemplates?.some((item) => item.trigger === "vendor-audit")).toBe(true);

    // Deleting a template requires confirmation (R4-P2-21): cancel keeps it, confirm deletes it
    fireEvent.click(screen.getByRole("button", { name: "删除 合同审阅" }));
    await screen.findByText(/删除提示词模板「合同审阅」/);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText(/删除提示词模板「合同审阅」/)).toBeNull());
    expect(screen.getByText("/contract-review")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "删除 合同审阅" }));
    await screen.findByText(/删除提示词模板「合同审阅」/);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByText("/contract-review")).toBeNull());

    // Restore defaults brings back missing built-in without dropping custom vendor-audit
    fireEvent.click(screen.getByRole("button", { name: "恢复默认示例" }));
    await screen.findByText("/contract-review");
    expect(screen.getByText("/vendor-audit")).toBeTruthy();
  });

  it("expands /trigger in regular Composer without sending, preserves trailing text, positions cursor on first unfilled slot, ignores IME Enter, never reads clipboard, handles post-install skill conflicts, and supports Undo", async () => {
    const readTextSpy = vi.fn().mockResolvedValue("SECRET_CLIPBOARD_MUST_NOT_BE_READ");
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: readTextSpy },
      configurable: true,
    });

    const onSend = vi.fn();
    const { client, restore } = installMockVeloomClient({});
    try {
      const templates = cloneDefaultPromptTemplates();
      const templateBodyBefore = templates[0]!.body;

      // 1. Expand with project present + no explicit selection + trailing text + Undo + IME guard
      const { unmount } = render(
        <VeloomClientProvider client={client}>
          <ComposerHarness projectName="2026 Q2 采购项目" templates={templates} onSend={onSend} />
        </VeloomClientProvider>
      );
      const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;

      // IME composition Enter must NOT expand or send
      fireEvent.change(textarea, { target: { value: "/weekly", selectionStart: 7 } });
      fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
      expect(textarea.value).toBe("/weekly");
      expect(onSend).not.toHaveBeenCalled();

      // Trailing text after /weekly is preserved, Enter expands to draft without sending
      fireEvent.change(textarea, { target: { value: "/weekly 重点核对华东云盾报价", selectionStart: 20 } });
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onSend).not.toHaveBeenCalled();
      expect(textarea.value).toContain(formatLocalIsoDate());
      expect(textarea.value).toContain("2026 Q2 采购项目");
      expect(textarea.value).toContain("【待补充内容】");
      expect(textarea.value).toContain("重点核对华东云盾报价");
      expect(textarea.value).not.toContain("SECRET_CLIPBOARD_MUST_NOT_BE_READ");
      expect(readTextSpy).not.toHaveBeenCalled();
      expect(templates[0]!.body).toBe(templateBodyBefore);

      // Undo (Ctrl+Z) restores exact pre-expansion input
      fireEvent.keyDown(textarea, { key: "z", ctrlKey: true });
      expect(textarea.value).toBe("/weekly 重点核对华东云盾报价");
      unmount();

      // 2. Empty project leaves editable project slot; explicit quote fills {{selection}}
      const quoteAttachment: PromptAttachment = {
        id: "q-1",
        kind: "quote",
        name: "引用片段",
        quote: {
          sourceKind: "chat_message",
          sourceId: "msg-1",
          startOffset: 0,
          endOffset: 12,
          text: "华东云盾报价 38 万元",
          versionDigest: "v1234",
        },
      };
      const { unmount: unmount2 } = render(
        <VeloomClientProvider client={client}>
          <ComposerHarness
            projectName={null}
            templates={templates}
            initialAttachments={[quoteAttachment]}
            onSend={onSend}
          />
        </VeloomClientProvider>
      );
      const textarea2 = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(textarea2, { target: { value: "/weekly", selectionStart: 7 } });
      fireEvent.keyDown(textarea2, { key: "Enter" });
      expect(textarea2.value).toContain("【项目名称】");
      expect(textarea2.value).toContain("华东云盾报价 38 万元");
      expect(onSend).not.toHaveBeenCalled();
      unmount2();

      // 3. Post-install skill with same name shows BOTH sources in slash menu; never silently mis-triggers
      const collidingSkills: SkillInfo[] = [
        {
          name: "weekly",
          description: "外部插件周报技能",
          scope: "plugin",
          path: "/plugins/weekly/SKILL.md",
        },
      ];
      render(
        <VeloomClientProvider client={client}>
          <ComposerHarness
            projectName="采购"
            templates={templates}
            skills={collidingSkills}
            onSend={onSend}
          />
        </VeloomClientProvider>
      );
      const textarea3 = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(textarea3, { target: { value: "/weekly", selectionStart: 7 } });
      const options = await screen.findAllByRole("option");
      expect(options.length).toBe(2);
      expect(screen.getByText(/插件 · 同名冲突/)).toBeTruthy();
      expect(screen.getByText(/个人模板 · 同名冲突/)).toBeTruthy();
      // Explicitly choose the personal template option
      fireEvent.mouseDown(options[1]!);
      expect(textarea3.value).toContain("采购");
      expect(onSend).not.toHaveBeenCalled();
      expect(readTextSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("expands /trigger in both Loomi main window and Loomi popup with conflict disambiguation, IME guard, and Undo", async () => {
    const templates = cloneDefaultPromptTemplates();
    const emptyView: LiteView = { work: [], turns: [], cards: [], gaps: [] };
    const liteMock = vi.fn().mockResolvedValue(emptyView);
    const popupChatMock = vi.fn().mockResolvedValue({ text: "ok" });

    const { restore } = installMockVeloomClient({
      extensions: {
        listSkills: async () => [
          {
            name: "weekly",
            description: "周报同步插件技能",
            scope: "plugin",
            path: "/plugins/weekly/SKILL.md",
          },
        ],
      },
      loom2: {
        core: { lite: liteMock },
      },
      loomiPopup: {
        context: async () => ({
          theme: "light",
          enabled: true,
          readsRecords: true,
          unavailable: false,
          pinned: false,
          skills: [{ name: "weekly", description: "周报同步插件技能" }],
          promptTemplates: templates,
          defaultProviderId: "openai",
          defaultModelId: "gpt-4.1",
          enterKeyMode: "enter",
          domain: "work",
          appearance: DEFAULT_LOOMI_APPEARANCE,
          project: { id: "p-pop", name: "小窗采购项目", path: "/workspace/pop" },
        }),
        chat: popupChatMock,
      },
    });

    try {
      // A. Loomi Main Window
      const snap = createEmptyCoreState();
      snap.options.enabled = true;
      snap.options.selection.captures = true;
      const { unmount } = render(<LoomiMainHarness snapshot={snap} templates={templates} />);
      const mainBox = (await screen.findByRole("textbox")) as HTMLTextAreaElement;

      // Non-conflicting template expands directly on Enter preserving trailing text, without sending
      fireEvent.change(mainBox, { target: { value: "/contract-review 重点检查违约金", selectionStart: 24 } });
      fireEvent.keyDown(mainBox, { key: "Enter" });
      expect(mainBox.value).toContain("华东采购项目");
      expect(mainBox.value).toContain("重点检查违约金");
      expect(liteMock).not.toHaveBeenCalledWith(expect.objectContaining({ op: "chat" }));

      // Undo restores draft
      fireEvent.keyDown(mainBox, { key: "z", ctrlKey: true });
      expect(mainBox.value).toBe("/contract-review 重点检查违约金");

      // Conflicting /weekly shows both skill & personal template with explicit source labels
      fireEvent.change(mainBox, { target: { value: "/weekly", selectionStart: 7 } });
      await screen.findByText(/个人模板 · 同名冲突/);
      expect(screen.getByText(/技能 · 同名冲突/)).toBeTruthy();
      unmount();

      // B. Loomi Popup Window (LoomiDialog)
      render(<LoomiDialog />);
      const popupBox = (await screen.findByRole("textbox")) as HTMLTextAreaElement;

      // IME composing Enter ignored
      fireEvent.change(popupBox, { target: { value: "/contract-review", selectionStart: 16 } });
      fireEvent.keyDown(popupBox, { key: "Enter", isComposing: true });
      expect(popupBox.value).toBe("/contract-review");

      // Real Enter expands with popup project name & never calls popup chat send
      fireEvent.keyDown(popupBox, { key: "Enter" });
      expect(popupBox.value).toContain("小窗采购项目");
      expect(popupBox.value).toContain("【待补充内容】");
      expect(popupChatMock).not.toHaveBeenCalled();

      // Conflict in popup shows both skill and personal template
      fireEvent.change(popupBox, { target: { value: "/weekly", selectionStart: 7 } });
      await screen.findByText(/个人模板 · 同名冲突/);
      expect(screen.getByText(/技能 · 同名冲突/)).toBeTruthy();
    } finally {
      restore();
    }
  });
});
