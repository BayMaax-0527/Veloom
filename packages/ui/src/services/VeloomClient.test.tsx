import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWelcomeLaunchpad } from "../components/ChatWelcomeLaunchpad.js";
import type { WelcomeLaunchpadCard } from "../components/ChatWelcomeLaunchpadModel.js";
import { SettingsModal } from "../components/SettingsModal.js";
import { useUsageLedger } from "../components/UsageData.js";
import type { ProjectRecord, ProviderInfo } from "../../../shared/src/Types.js";
import {
  createEmptyUsageSummary,
  createMockVeloomClient,
  getVeloomClient,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  resetVeloomClient,
  tryGetVeloomClient,
  useVeloomClient,
  VeloomClientProvider,
} from "./VeloomClient.js";

afterEach(() => {
  cleanup();
  resetVeloomClient();
  delete (window as { veloom?: unknown }).veloom;
});

describe("VeloomClient abstraction and mock factory", () => {
  it("throws a clear error when no Electron bridge or mock is injected", () => {
    expect(tryGetVeloomClient()).toBeNull();
    expect(() => getVeloomClient()).toThrow(/IPC Bridge/);
  });

  it("supports Provider-scoped injection without mutating window.veloom", async () => {
    const mockClient = createMockVeloomClient({
      projects: {
        list: async () => [
          {
            id: "p1",
            name: "Detached Workspace",
            path: "/tmp/detached",
            createdAt: "2026-12-01T00:00:00Z",
            lastOpenedAt: "2026-12-14T00:00:00Z",
          },
        ],
      },
    });

    function ProbeComponent() {
      const client = useVeloomClient();
      const [name, setName] = React.useState("loading");
      React.useEffect(() => {
        void client.projects.list().then((rows) => setName(rows[0]?.name ?? "empty"));
      }, [client]);
      return <div data-testid="project-name">{name}</div>;
    }

    render(
      <VeloomClientProvider client={mockClient}>
        <ProbeComponent />
      </VeloomClientProvider>
    );

    expect((window as { veloom?: unknown }).veloom).toBeUndefined();
    await waitFor(() => {
      expect(screen.getByTestId("project-name").textContent).toBe("Detached Workspace");
    });
  });

  it("drives UsageData hook cleanly through VeloomClient without Electron", async () => {
    const getStats = vi.fn(async (range, projectId) => {
      const summary = createEmptyUsageSummary(range, projectId ?? null);
      summary.totals.turns = 12;
      summary.totals.reportedTokenTurns = 12;
      summary.totals.totalTokens = 42_000;
      return summary;
    });

    const installed = installMockVeloomClient({ usage: { getStats } });
    try {
      function UsageProbe() {
        const { stats, loading } = useUsageLedger("7d", "proj-1", true);
        if (loading) return <span>loading</span>;
        return <span data-testid="usage-total">{stats?.totals.totalTokens ?? 0}</span>;
      }

      render(<UsageProbe />);
      await waitFor(() => {
        expect(screen.getByTestId("usage-total").textContent).toBe("42000");
      });
      expect(getStats).toHaveBeenCalledWith("7d", "proj-1");
    } finally {
      installed.restore();
    }
  });

  it("renders real ChatWelcomeLaunchpad and SettingsModal detached from Electron via mock client", async () => {
    const sampleProject: ProjectRecord = {
      id: "proj-1",
      name: "Veloom",
      path: "/tmp/veloom",
      createdAt: "2026-10-01T00:00:00Z",
      lastOpenedAt: "2026-12-14T00:00:00Z",
    };
    const sampleProvider: ProviderInfo = {
      id: "codex",
      label: "Codex",
      vendor: "OpenAI",
      protocol: "acp-adapter",
      kind: "acp",
      cliInstalled: true,
      cliPath: "/usr/local/bin/codex",
      cliVersion: "1.2.0",
      adapterAvailable: true,
      launchCommand: "codex-acp",
      launchArgs: [],
      ready: true,
    };

    const installed = installMockVeloomClient({
      providers: {
        list: async () => [sampleProvider],
      },
      projects: {
        list: async () => [sampleProject],
      },
    });

    try {
      const onOpenRow = vi.fn();
      const cards: WelcomeLaunchpadCard[] = [
        {
          id: "todos",
          title: "待办推进",
          headerMeta: "1 项",
          headerTarget: "todo",
          rows: [
            {
              id: "a1",
              title: "验证脱离 Electron 的前端组件测试",
              meta: "今天",
              badge: "优先",
              badgeTone: "accent",
              target: { kind: "todo", actionId: "a1" },
            },
          ],
        },
      ];

      const { unmount } = render(
        <ChatWelcomeLaunchpad
          cards={cards}
          onOpenHeader={vi.fn()}
          onOpenRow={onOpenRow}
          onInsertPrompt={vi.fn()}
        />
      );
      expect(screen.getAllByText("待办推进").length).toBeGreaterThanOrEqual(1);
      fireEvent.click(screen.getByText("验证脱离 Electron 的前端组件测试"));
      expect(onOpenRow).toHaveBeenCalledTimes(1);
      expect(onOpenRow.mock.calls[0]?.[0]?.target).toEqual({ kind: "todo", actionId: "a1" });
      unmount();

      render(
        <VeloomClientProvider client={installed.client}>
          <SettingsModal
            open={true}
            onOpenChange={vi.fn()}
            section="general"
            onChangeSection={vi.fn()}
            themePreference="light"
            onChangeThemePreference={vi.fn()}
            preferences={MOCK_DEFAULT_PREFERENCES}
            onUpdatePreferences={(patch) => installed.client.settings.setPreferences(patch)}
            providers={[sampleProvider]}
            project={sampleProject}
            onRefreshProviders={async () => {}}
          />
        </VeloomClientProvider>
      );

      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(screen.getAllByRole("heading", { name: "常规" }).length).toBeGreaterThanOrEqual(1);
    } finally {
      installed.restore();
    }
  });
});
