// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { MessageRecord, ProviderInfo, SessionRecord } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAppComposer } from "../app/AppComposerAndChat.js";
import { useComposerBusySubmit } from "../app/AppComposerBusySubmit.js";
import { HistoricalAssistantRow, type HistoricalRowHandlers } from "../app/HistoricalAssistantRow.js";
import type { AppState } from "../app/UseAppState.js";
import {
  createMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";

const PROVIDERS: ProviderInfo[] = [
  {
    id: "api:cloud-main",
    label: "Cloud Main",
    vendor: "OpenAI",
    protocol: "api-openai",
    kind: "api",
    cliInstalled: true,
    cliPath: null,
    cliVersion: null,
    adapterAvailable: true,
    ready: true,
    launchCommand: null,
    launchArgs: [],
  },
];

const LOCAL_OLLAMA_PROVIDER: ProviderInfo = {
  id: "api:local-ollama",
  label: "Local Ollama",
  vendor: "Ollama",
  protocol: "api-openai",
  kind: "api",
  cliInstalled: true,
  cliPath: null,
  cliVersion: null,
  adapterAvailable: true,
  ready: true,
  launchCommand: null,
  launchArgs: [],
};

const SESSION: SessionRecord = {
  id: "s-pass3",
  projectId: "proj-pass3",
  title: "Pass 3 Audit",
  providerId: "api:cloud-main",
  modelId: "gpt-5",
  thoughtLevel: null,
  modeId: null,
  acpSessionId: null,
  groupId: null,
  pinned: false,
  archived: false,
  loomReferenceEnabled: false,
  sortOrder: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  messageCount: 1,
};

const SURFACE_SPEC = {
  version: 1,
  root: "card",
  state: {},
  elements: {
    card: {
      type: "Card",
      props: { title: "Audit Surface Title", subtitle: "Checks 4-arg forwarding" },
      children: ["note"],
    },
    note: {
      type: "Callout",
      props: { title: "Check", body: "Title and location must arrive", tone: "info" },
    },
  },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function PrivacySendHarness({
  client,
  handleSend,
}: {
  client: ReturnType<typeof createMockVeloomClient>;
  handleSend: (
    inline?: boolean,
    flags?: { privacyProtected?: boolean },
    onConfirmed?: () => void
  ) => Promise<void>;
}) {
  const [input, setInput] = useState("hello private");
  const fakeApp = {
    prefs: {
      preferences: {
        ...MOCK_DEFAULT_PREFERENCES,
        privacyProviderId: "api:local-ollama",
      },
    },
    ext: { skills: [] },
    loom: { loomEnabled: false, loom2Snapshot: null },
    stream: { commandsBySession: {} },
    nav: { quickVisible: false, rightbarVisible: false },
    actions: {
      sendingKey: null,
      handlePickProject: vi.fn(),
      handleToggleLoomReference: vi.fn(),
      handleSelectProvider: vi.fn(),
      handleSelectModel: vi.fn(),
      handleSelectThoughtLevel: vi.fn(),
      handleSelectMode: vi.fn(),
      handleSend,
    },
    chatMemory: {
      activeQueuedItems: [],
      editQueuedFollowUp: vi.fn(),
      removeQueuedFollowUp: vi.fn(),
      enqueueFollowUp: vi.fn(),
    },
    agentWorkflow: null,
    agentCollab: null,
    providers: [...PROVIDERS, LOCAL_OLLAMA_PROVIDER],
    activeProject: null,
    activeProjectId: "proj-pass3",
    sessions: [SESSION],
    activeSession: SESSION,
    activeSessionId: SESSION.id,
    messages: [],
    currentProviderId: "api:cloud-main",
    currentModelId: "gpt-5",
    currentThoughtLevel: null,
    currentModeId: null,
    currentProviderConfig: null,
    draftLoomRef: false,
    loadingConfig: false,
    isStreaming: false,
    input,
    setInput,
    attachments: [],
    setAttachments: vi.fn(),
    quickInput: "",
    setQuickInput: vi.fn(),
    quickAttachments: [],
    setQuickAttachments: vi.fn(),
    quickSources: [],
    settingsOpen: false,
    navTab: "chat",
    pendingPermission: null,
    pendingElicitation: null,
    activeRightTabId: "",
    handlePreviewPlanReview: vi.fn(),
    handleStartSidechat: vi.fn(),
    handleControlSlashCommand: vi.fn(),
    openSettings: vi.fn(),
    taskMenu: undefined,
  } as unknown as AppState;

  return (
    <VeloomClientProvider client={client}>
      <FloatingToastViewport scope="app" />
      {renderAppComposer(fakeApp, false)}
    </VeloomClientProvider>
  );
}

describe("Convergence Audit Pass 3 UI regressions", () => {
  it("CA-P1-1: HistoricalAssistantRow forwards all 4 PreviewArtifact arguments", async () => {
    const onPreviewArtifact = vi.fn<PreviewArtifact>();
    const specJson = JSON.stringify(SURFACE_SPEC);
    const owner = { kind: "chat" as const, sessionId: SESSION.id, messageId: "m-hist-1" };
    const message: MessageRecord = {
      id: "m-hist-1",
      sessionId: SESSION.id,
      role: "assistant",
      content: `\`\`\`veloom-ui\n${specJson}\n\`\`\``,
      thought: "",
      toolCalls: [],
      providerId: "api:cloud-main",
      createdAt: "2026-01-01T00:00:01.000Z",
    };
    const handlersRef: React.MutableRefObject<HistoricalRowHandlers> = {
      current: {
        onOpenLocalFile: vi.fn(),
        onOpenWebUrl: vi.fn(),
        onOpenInSpace: vi.fn(),
        onPreviewArtifact,
        onPreviewMessageImage: vi.fn(),
        onRegenerate: vi.fn(),
        onExportMessageToSpace: vi.fn(),
        onDistillToLoom: vi.fn(),
        sessionTitleFallback: SESSION.title,
      },
    };

    render(
      <HistoricalAssistantRow
        message={message}
        isSearchTarget={false}
        isLatest={true}
        isStreaming={false}
        activeSession={SESSION}
        projectRoot={null}
        providerLabel="Cloud Main"
        loomEnabled={false}
        handlersRef={handlersRef}
      />
    );

    const openBtn = await screen.findByRole("button", { name: "在右栏打开面板" });
    fireEvent.click(openBtn);

    expect(onPreviewArtifact).toHaveBeenCalledTimes(1);
    expect(onPreviewArtifact).toHaveBeenCalledWith("veloom-ui", specJson, "Audit Surface Title", {
      owner: { ...owner, blockId: "m-hist-1-text" },
      slot: 0,
    });
  });

  it("CA-P1-3: AppComposerBusySubmit shows compactBusyToast when session is active and nothingToCompact without a session", () => {
    const enqueueFollowUp = vi.fn();
    render(<FloatingToastViewport scope="app" />);

    const hookWithSession = renderHook(
      ({ activeSessionId }: { activeSessionId: string | null }) =>
        useComposerBusySubmit({
          input: "/compact",
          setInput: vi.fn(),
          activeProjectId: "proj-pass3",
          activeSessionId,
          attachments: [],
          setAttachments: vi.fn(),
          effectiveBusyMode: "steer",
          effectiveSteerMode: "interrupt_restart",
          privacyModeEnabled: false,
          turnPrivacyProtected: false,
          enqueueFollowUp,
          tr: (key) => t(key),
        }),
      { initialProps: { activeSessionId: SESSION.id as string | null } }
    );

    act(() => {
      hookWithSession.result.current();
    });
    expect(screen.getByText(t("ah.chat.compactBusyToast"))).toBeTruthy();
    expect(screen.queryByText(t("ah.chat.nothingToCompact"))).toBeNull();
    expect(enqueueFollowUp).not.toHaveBeenCalled();

    // Clear first toast before testing no-session branch
    for (const closeBtn of screen.getAllByRole("button", { name: t("cm.toast.closeNotice") })) {
      fireEvent.click(closeBtn);
    }

    hookWithSession.rerender({ activeSessionId: null });
    act(() => {
      hookWithSession.result.current();
    });
    expect(screen.getByText(t("ah.chat.nothingToCompact"))).toBeTruthy();
    expect(enqueueFollowUp).not.toHaveBeenCalled();
  });

  it("CA-P1-2: does not lock session privacy when send fails, and locks only after send succeeds", async () => {
    const client = createMockVeloomClient();
    let shouldConfirmSend = false;
    const handleSend = vi.fn(
      async (_inline?: boolean, _flags?: { privacyProtected?: boolean }, onConfirmed?: () => void) => {
        if (shouldConfirmSend) onConfirmed?.();
      }
    );

    render(<PrivacySendHarness client={client} handleSend={handleSend} />);

    const privacySwitch = screen.getByRole("switch", { name: t("composer.privacyAria") });
    fireEvent.click(privacySwitch);
    expect(privacySwitch.getAttribute("aria-checked")).toBe("true");

    // Failed send must neither lock the session nor clear turnPrivacyOverride
    const sendBtn = screen.getByRole("button", { name: t("common.send") });
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(handleSend).toHaveBeenCalledTimes(1);
    });
    expect(handleSend).toHaveBeenLastCalledWith(false, { privacyProtected: true }, expect.any(Function));
    expect(privacySwitch.getAttribute("aria-checked")).toBe("true");

    // Verify session is NOT locked: toggling privacy off succeeds and shows off toast
    fireEvent.click(privacySwitch);
    expect(privacySwitch.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(t("composer.privacyLockedToast"))).toBeNull();

    // Toggle back on, succeed send -> session IS now locked
    fireEvent.click(privacySwitch);
    expect(privacySwitch.getAttribute("aria-checked")).toBe("true");
    shouldConfirmSend = true;
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(handleSend).toHaveBeenCalledTimes(2);
    });
    expect(handleSend).toHaveBeenLastCalledWith(false, { privacyProtected: true }, expect.any(Function));

    // Attempting to turn off after confirmed send must keep it locked and show locked toast
    await waitFor(() => {
      fireEvent.click(privacySwitch);
      expect(screen.getByText(t("composer.privacyLockedToast"))).toBeTruthy();
    });
    expect(privacySwitch.getAttribute("aria-checked")).toBe("true");
  });
});
