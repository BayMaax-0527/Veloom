import { useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileEntry, PromptAttachment, SessionRecord } from "../../../shared/src/Types.js";
import { useChatText } from "../app/UseChatSessionMemory.js";
import { useChatActions, type UseChatActionsParams } from "../app/UseChatActions.js";
import { useMatterDrafts } from "../app/UseMatterDrafts.js";
import { useAppNavigation, type UseAppNavigationParams } from "../app/UseAppNavigation.js";
import { movedPrompt, publishProjectPathChange } from "../app/ProjectPathChanges.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { RightWorkbenchPane } from "./RightWorkbenchPane.js";
import { SpaceView } from "./SpaceView.js";
import { publishProjectFileDeleted } from "./SpaceViewHelpers.js";
import { spaceSelection } from "./SpaceSelection.js";

vi.mock("./RightWorkbenchTabBody.js", () => ({ RightWorkbenchTabBody: () => null }));
vi.mock("./SpaceViewEditorStage.js", () => ({
  SpaceViewEditorStage: ({
    onReturnToDirectory,
    fileContent,
  }: {
    onReturnToDirectory: () => void;
    fileContent: string;
  }) => (
    <button type="button" onClick={onReturnToDirectory}>
      {fileContent}
    </button>
  ),
}));

const project = { id: "p", name: "青松", path: "/demo", createdAt: "", lastOpenedAt: "" };
function entry(name: string): FileEntry {
  return {
    name,
    relativePath: name,
    path: project.path + "/" + name,
    isDirectory: false,
    size: 12,
    ext: ".md",
  };
}
const quote = entry("报价.md");
const scope = entry("范围.md");
const finalQuote = entry("青松最终报价.md");
const file: PromptAttachment = { ...quote, id: "file:" + quote.path, kind: "file" };
const noop = () => {};
const button = (name: string) => screen.getByRole("button", { name });
let restore = noop;
afterEach(() => {
  cleanup();
  restore();
  localStorage.clear();
});

function useComposer(session: string) {
  const text = useChatText(project.id, session);
  const drafts = useMatterDrafts(project.id, session, null, project.path, (owner, change) => {
    text.writeByScope(owner, movedPrompt(text.readByScope(owner), change));
  });
  const [navTab, selectTab] = useState<UseAppNavigationParams["navTab"]>("space");
  const shared = {
    ...drafts,
    activeProject: project,
    activeProjectId: project.id,
    activeSessionId: session,
    navTab,
    input: text.input,
    setInput: text.edit,
    setMessages: noop,
    setMessageTarget: noop,
    setShowRightPane: noop,
    setRequestedFilePath: noop,
    setQuickPinned: noop,
    setQuickOpen: noop,
    setActiveSessionId: noop,
  };
  const nav = useAppNavigation({ ...shared, selectTab } as unknown as UseAppNavigationParams);
  const chat = useChatActions({
    ...shared,
    displayedProjectId: nav.displayedProjectId,
    activeSessionRef: { current: session },
    activeSession: { id: session, projectId: project.id } as SessionRecord,
    setErrorText: noop,
    setShowJumpBottom: noop,
    stickToBottomRef: { current: false },
    restoreText: text.restore,
    retainUnsent: noop,
    setSessionToast: noop,
  } as unknown as UseChatActionsParams);
  return { nav, chat, drafts, text };
}

function renderSpace(onOpenFullChat = vi.fn()) {
  render(
    <>
      <SpaceView
        project={project}
        projects={[project]}
        category="all"
        onSelectProject={noop}
        onPickProject={noop}
        onAskAiInChat={noop}
        onOpenFullChat={onOpenFullChat}
      />
      <ConfirmDialogHost />
    </>
  );
  return onOpenFullChat;
}

describe("Space and session drafts", () => {
  it("sends a blank new session without prior files, images, quick sources or text, then resumes A", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    restore = installMockVeloomClient({
      files: { inspectProjectFile: async () => "pinned" },
      chat: { send },
    }).restore;
    const { result, rerender } = renderHook(useComposer, { initialProps: "A" });
    const img: PromptAttachment = { kind: "image", id: "img", name: "截图", dataBase64: "SECRET" };
    act(() => {
      result.current.text.edit("报价草稿");
      result.current.drafts.setAttachments([file, img]);
      result.current.drafts.setQuickAttachments([img]);
      result.current.drafts.setQuickSources([
        { label: "报价", kind: "file", text: "单价165元", reference: file },
      ]);
    });
    const stale = result.current.drafts.setAttachments;
    rerender("B");
    act(() => {
      stale([file]);
      result.current.text.edit("开场白");
    });
    expect(result.current.drafts.quickAttachments).toEqual([]);
    expect(result.current.drafts.quickSources).toEqual([]);
    await act(async () => result.current.chat.handleSend());
    expect(send).toHaveBeenCalledWith("B", "开场白", undefined);
    rerender("A");
    expect(result.current.text.input).toBe("报价草稿");
    expect(result.current.drafts.attachments).toEqual([{ ...file, fileIdentity: "pinned" }, img]);
    expect(result.current.drafts.quickAttachments).toEqual([img]);
    expect(result.current.drafts.quickSources[0].text).toBe("单价165元");
    expect(localStorage.getItem("veloom:ui:sessionDrafts:v1")).not.toContain("SECRET");
  });

  it("propagates the confirmed space rename to inactive drafts, navigation, right tabs and first send", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    let files = [quote];
    restore = installMockVeloomClient({
      files: {
        inspectProjectFile: async () => "pinned",
        list: async () => files,
        listProjectFiles: async () => files,
        renameItem: async () => {
          files = [finalQuote];
          return { ok: true, newPath: finalQuote.path };
        },
      },
      chat: { send },
    }).restore;
    const { result, rerender } = renderHook(useComposer, { initialProps: "A" });
    act(() => result.current.nav.handleSpaceLocation(quote.name));
    await act(async () => {
      await result.current.nav.moveToChat("请查看项目文件 `报价.md`：", quote.path);
    });
    expect(result.current.drafts.attachments[0].fileIdentity).toBe("pinned");
    const history = result.current.drafts.attachments[0];
    rerender("B");
    const tabs = vi.fn();
    render(
      <RightWorkbenchPane
        projectRoot={project.path}
        visible={false}
        fullscreen={false}
        requestedFilePath={quote.path}
        onTabsChange={tabs}
        onToggleFullscreen={noop}
        onCollapse={noop}
        onRefreshDrafts={async () => {}}
        drafts={[]}
        onAskAiForSelection={noop}
      />
    );
    renderSpace();
    fireEvent.click(await screen.findByRole("button", { name: "报价.md 更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    fireEvent.change(screen.getByDisplayValue(quote.name), { target: { value: "青松最终报价.md" } });
    fireEvent.click(button("保存"));
    await waitFor(() => expect(tabs.mock.calls.at(-1)?.[0].activeTabId).toBe("preview:" + finalQuote.path));
    expect(result.current.drafts.attachments).toEqual([]);
    expect(result.current.nav.visits.before.at(-1)?.space.path).toBe(finalQuote.name);
    expect(history.path).toBe(quote.path);
    rerender("A");
    expect(result.current.text.input).toContain(finalQuote.name);
    expect(result.current.drafts.attachments[0]).toMatchObject({
      name: finalQuote.name,
      id: "file:" + finalQuote.path,
      path: finalQuote.path,
      fileIdentity: "pinned",
    });
    await act(async () => result.current.chat.handleSend());
    expect(send).toHaveBeenCalledWith("A", expect.stringContaining(finalQuote.name), [
      expect.objectContaining({ path: finalQuote.path }),
    ]);
  });

  it("replays a renamed space visit, but never reads an external replacement under the same name", async () => {
    let identity = "original";
    const readText = vi.fn(async () => ({ content: "报价待周五复核。", revision: "rev", size: 10 }));
    const ack = async () => ({ ok: true });
    const cancelled = vi.fn();
    restore = installMockVeloomClient({
      files: {
        inspectProjectFile: async () => identity,
        list: async () => [quote],
        listProjectFiles: async () => [quote],
        watchFile: ack,
        unwatchFile: ack,
        setActiveCanvas: ack,
        readText,
      },
    }).restore;
    const props = {
      project,
      projects: [project],
      category: "all" as const,
      onSelectProject: noop,
      onPickProject: noop,
      onAskAiInChat: noop,
      onNavigationCancelled: cancelled,
    };
    const { rerender } = render(<SpaceView {...props} />);
    fireEvent.click(await screen.findByText(quote.name));
    fireEvent.click(await screen.findByText("报价待周五复核。"));
    act(() =>
      publishProjectPathChange({
        root: project.path,
        from: quote.path,
        to: finalQuote.path,
        directory: false,
      })
    );
    rerender(<SpaceView {...props} requestedFilePath={finalQuote.path} />);
    fireEvent.click(await screen.findByText("报价待周五复核。"));
    expect(readText).toHaveBeenLastCalledWith(finalQuote.path, project.path);
    rerender(<SpaceView {...props} />);
    identity = "replacement";
    rerender(<SpaceView {...props} requestedFilePath={finalQuote.path} />);
    await waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1));
    expect(readText).toHaveBeenCalledTimes(2);
  });

  it("keeps the draft on a host rejection before turn_started", async () => {
    restore = installMockVeloomClient({
      files: { inspectProjectFile: async () => "pin" },
      chat: {
        send: async () => ({ ok: false, error: "请重新选择文件" }),
      },
    }).restore;
    const { result } = renderHook(useComposer, { initialProps: "A" });
    await act(async () => {
      await result.current.nav.moveToChat("核对", quote.path);
    });
    await act(async () => result.current.chat.handleSend());
    expect(result.current.text.input).toBe("核对");
    expect(result.current.drafts.attachments[0].path).toBe(quote.path);
  });

  it.each(["横向对比成表", "参考起草"])(
    "uses both files for %s, move and trash even when one is hidden",
    async (action) => {
      const files = [quote, scope];
      const deleteItem = vi.fn(async () => ({ ok: true }));
      restore = installMockVeloomClient({
        files: { list: async () => files, listProjectFiles: async () => files, deleteItem },
      }).restore;
      const open = renderSpace();
      await screen.findByText(quote.name);
      fireEvent.click(button("目录更多操作"));
      fireEvent.click(screen.getByText("批量选择"));
      fireEvent.click(button("选择 " + quote.name));
      fireEvent.click(button("选择 " + scope.name));
      const filter = screen.getByLabelText("搜索空间文件");
      fireEvent.change(filter, { target: { value: "范围" } });
      fireEvent.click(button("网格视图"));
      expect(screen.queryByText(quote.name)).toBeNull();
      fireEvent.click(button("已选 2 项，1 项已隐藏"));
      expect(screen.getByRole("dialog").textContent).toContain("报价.md（已隐藏）");
      fireEvent.click(button("关闭"));
      fireEvent.click(button("取消全选可见项"));
      expect(button("已选 1 项，1 项已隐藏")).toBeTruthy();
      fireEvent.click(button("全选可见项"));
      fireEvent.click(button("清空搜索"));
      expect(button("已选 2 项")).toBeTruthy();
      fireEvent.change(filter, { target: { value: "范围" } });
      fireEvent.click(button("移动"));
      const dialog = screen.getByRole("dialog");
      expect(dialog.textContent).toContain("报价.md（已隐藏）");
      expect(dialog.textContent).toContain(scope.name);
      fireEvent.click(within(dialog).getByText("取消"));
      fireEvent.click(button("废纸篓"));
      expect(screen.getByRole("dialog").textContent).toContain("报价.md（已隐藏）");
      fireEvent.click(button("取消"));
      expect(deleteItem).not.toHaveBeenCalled();
      fireEvent.click(button(action));
      expect(open).toHaveBeenCalledWith(expect.stringContaining("- 报价.md\n- 范围.md"), quote.path, [
        scope.path,
      ]);
    }
  );

  it("keeps only unprocessed items selected after a partially failed move", async () => {
    const folder = { ...entry("交付"), isDirectory: true };
    const files = [quote, scope, folder];
    const moveItems = vi.fn(async () => ({
      moved: [{ from: quote.path, to: folder.path + "/" + quote.name }],
      error: "范围.md 不可移动",
    }));
    restore = installMockVeloomClient({
      files: { list: async () => files, listProjectFiles: async () => files, moveItems },
    }).restore;
    renderSpace();
    await screen.findByText(quote.name);
    fireEvent.click(button("目录更多操作"));
    fireEvent.click(screen.getByText("批量选择"));
    fireEvent.click(button("选择 " + quote.name));
    fireEvent.click(button("选择 " + scope.name));
    fireEvent.change(screen.getByLabelText("搜索空间文件"), { target: { value: "范围" } });
    fireEvent.click(button("移动"));
    fireEvent.click(within(screen.getByRole("dialog")).getByText("交付"));
    fireEvent.click(button("确认移动"));
    await waitFor(() => expect(button("已选 1 项")).toBeTruthy());
    expect(moveItems).toHaveBeenCalledWith([quote.path, scope.path], folder.path, project.path);
    expect(button("取消选择 " + scope.name)).toBeTruthy();
  });

  it("never submits an unresolved or unreadable file and preserves unrelated prose", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    restore = installMockVeloomClient({
      files: {
        inspectProjectFile: async () => {
          throw new Error("ENOENT");
        },
      },
      chat: { send },
    }).restore;
    const { result } = renderHook(useComposer, { initialProps: "A" });
    await act(async () => {
      result.current.text.edit("- 报价.md");
      result.current.drafts.setAttachments([file]);
    });
    await act(async () => result.current.chat.handleSend());
    expect(send).not.toHaveBeenCalled();
    expect(result.current.drafts.attachments[0].fileIdentity).toBe("missing");
    act(() =>
      publishProjectPathChange({
        root: project.path,
        from: quote.path,
        to: finalQuote.path,
        directory: false,
      })
    );
    expect(result.current.text.input).toBe("- 报价.md");
  });

  it("moves only directory descendants and excludes unsupported items only from document actions", async () => {
    restore = installMockVeloomClient({ files: { inspectProjectFile: async () => "pin" } }).restore;
    const { result } = renderHook(useComposer, { initialProps: "A" });
    await act(async () =>
      result.current.drafts.setAttachments([
        { ...file, path: "/demo/sub/报价.md" },
        { ...file, path: "/demo/sub2/报价.md" },
      ])
    );
    act(() =>
      publishProjectPathChange({ root: project.path, from: "/demo/sub", to: "/demo/new", directory: true })
    );
    expect(result.current.drafts.attachments.map((item) => item.path)).toEqual([
      "/demo/new/报价.md",
      "/demo/sub2/报价.md",
    ]);
    const selection = spaceSelection(
      [quote, entry("照片.png"), { ...entry("目录"), isDirectory: true }],
      [quote]
    );
    expect(selection.files).toEqual([quote]);
    expect(selection.hidden.size).toBe(2);
    expect(selection.paths.length).toBe(3);
  });

  it("closes matching RightWorkbenchPane preview tabs on Space project-file-deleted events without dangling activeTabId", () => {
    const tabs = vi.fn();
    render(
      <RightWorkbenchPane
        projectRoot={project.path}
        visible={true}
        fullscreen={false}
        initialState={{
          tabs: [
            {
              id: "preview:" + quote.path,
              kind: "preview",
              title: quote.name,
              entry: quote,
              initialMode: "preview",
            },
            {
              id: "preview:" + scope.path,
              kind: "preview",
              title: scope.name,
              entry: scope,
              initialMode: "preview",
            },
          ],
          activeTabId: "preview:" + quote.path,
        }}
        onTabsChange={tabs}
        onToggleFullscreen={noop}
        onCollapse={noop}
        onRefreshDrafts={async () => {}}
        drafts={[]}
        onAskAiForSelection={noop}
      />
    );

    // Different project root is ignored
    act(() => {
      publishProjectFileDeleted({ root: "/other-project", path: quote.path, directory: false });
    });
    expect(tabs.mock.calls.at(-1)?.[0].tabs).toHaveLength(2);

    // Same-tick batch + duplicate delete closes both preview tabs and lands on one valid guide tab
    act(() => {
      publishProjectFileDeleted({ root: project.path, path: quote.path, directory: false });
      publishProjectFileDeleted({ root: project.path, path: quote.path, directory: false });
      publishProjectFileDeleted({ root: project.path, path: scope.path, directory: false });
    });
    const latest = tabs.mock.calls.at(-1)?.[0];
    expect(latest.tabs).toHaveLength(1);
    expect(latest.tabs[0].kind).toBe("guide");
    expect(latest.activeTabId).toBe(latest.tabs[0].id);
  });
});
