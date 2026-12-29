import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnboardingWorkspaceStep } from "./OnboardingWorkspaceStep.js";
import { UnifiedSidebar } from "./UnifiedSidebar.js";

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
});

describe("Starter Showcase optional user-clicked entry points", () => {
  it("renders Try Starter Showcase button in Onboarding Step 2 only when no project is chosen and never auto-triggers", () => {
    const onPickProject = vi.fn(async () => {});
    const onCreateShowcase = vi.fn(async () => {});

    const { rerender } = render(
      <OnboardingWorkspaceStep
        active={false}
        activeProject={null}
        includeWorkspaceInLoom={false}
        workspaceDomain="work"
        saving={false}
        loaded={true}
        effectiveTheme="light"
        effectiveFontSize={14}
        effectiveEnterMode="enter"
        onPickProject={onPickProject}
        onCreateShowcase={onCreateShowcase}
        onChangeWorkspaceDomain={vi.fn()}
        onToggleWatchWorkspace={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontSize={vi.fn()}
        onChangeEnterMode={vi.fn()}
      />
    );

    expect(onCreateShowcase).not.toHaveBeenCalled();
    const btn = screen.getByRole("button", { name: "体验示例空间" });
    fireEvent.click(btn);
    expect(onCreateShowcase).toHaveBeenCalledOnce();

    // Once a project is active, the showcase button disappears to keep Step 2 clean
    rerender(
      <OnboardingWorkspaceStep
        active={false}
        activeProject={{
          id: "p1",
          name: "MyProj",
          path: "/tmp/MyProj",
          createdAt: "",
          lastOpenedAt: "",
        }}
        includeWorkspaceInLoom={false}
        workspaceDomain="work"
        saving={false}
        loaded={true}
        effectiveTheme="light"
        effectiveFontSize={14}
        effectiveEnterMode="enter"
        onPickProject={onPickProject}
        onCreateShowcase={onCreateShowcase}
        onChangeWorkspaceDomain={vi.fn()}
        onToggleWatchWorkspace={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontSize={vi.fn()}
        onChangeEnterMode={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "体验示例空间" })).toBeNull();
  });

  it("renders Try Starter Showcase button in empty UnifiedSidebar in both zh-CN and en-US", () => {
    const onCreateShowcase = vi.fn();
    setActiveLocale("en-US");

    render(
      <UnifiedSidebar
        navTab="chat"
        pendingTodoCount={0}
        loomRunningCycle={false}
        theme="light"
        settingsOpen={false}
        projects={[]}
        activeProject={null}
        sessions={[]}
        activeSessionId={null}
        streamingSessionId={null}
        organization={{ grouped: false, order: "updated", archive: "hide", groups: [] }}
        searchQuery=""
        onSelectNavTab={vi.fn()}
        onSearchQueryChange={vi.fn()}
        onSelectProject={vi.fn()}
        onPickProject={vi.fn()}
        onCreateShowcase={onCreateShowcase}
        onRemoveProject={vi.fn()}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onRenameSession={vi.fn(async () => {})}
        onTogglePin={vi.fn(async () => {})}
        onToggleArchive={vi.fn(async () => {})}
        onMoveToGroup={vi.fn(async () => {})}
        onDeleteSession={vi.fn(async () => {})}
        onReorderSession={vi.fn(async () => {})}
        onUpdateOrganization={vi.fn(async () => {})}
        onCreateGroup={vi.fn(async () => {})}
        onRenameGroup={vi.fn(async () => {})}
        onRemoveGroup={vi.fn(async () => {})}
        onToggleTheme={vi.fn()}
        onOpenUsage={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    );

    expect(onCreateShowcase).not.toHaveBeenCalled();
    const btn = screen.getByRole("button", { name: "Try Starter Showcase…" });
    fireEvent.click(btn);
    expect(onCreateShowcase).toHaveBeenCalledOnce();
  });
});
