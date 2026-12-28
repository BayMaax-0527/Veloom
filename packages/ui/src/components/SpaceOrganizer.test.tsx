import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type { FileEntry, ProjectRecord } from "../../../shared/src/Types.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { SPACE_DRAG_MIME } from "./SpaceOrganizerPanel.js";
import { SpaceView } from "./SpaceView.js";

vi.mock("./SpaceViewEditorStage.js", () => ({
  SpaceViewEditorStage: () => null,
}));

const project: ProjectRecord = {
  id: "proj-1",
  name: "测试空间",
  path: "/demo",
  createdAt: "",
  lastOpenedAt: "",
};

const noop = () => {};
let restore = noop;

interface MockFs {
  dirs: Set<string>;
  files: Array<{ path: string; size: number; mtimeMs: number }>;
}

function makeEntry(absPath: string, isDirectory: boolean, size = 128, mtimeMs = 1000): FileEntry {
  const relativePath = absPath.slice(project.path.length + 1);
  const name = relativePath.split("/").pop() ?? relativePath;
  const dot = name.lastIndexOf(".");
  return {
    name,
    path: absPath,
    relativePath,
    isDirectory,
    size: isDirectory ? 0 : size,
    ext: isDirectory ? "" : dot >= 0 ? name.slice(dot).toLowerCase() : "",
    mtimeMs,
  };
}

function createMockFileClient(fs: MockFs) {
  const parentOf = (p: string) => {
    const idx = p.lastIndexOf("/");
    return idx > 0 ? p.slice(0, idx) : "/";
  };

  const list = vi.fn(async (dirPath: string) => {
    if (!fs.dirs.has(dirPath)) throw new Error("ENOENT");
    const entries: FileEntry[] = [];
    for (const d of fs.dirs) {
      if (d !== dirPath && parentOf(d) === dirPath) {
        entries.push(makeEntry(d, true));
      }
    }
    for (const f of fs.files) {
      if (parentOf(f.path) === dirPath) {
        entries.push(makeEntry(f.path, false, f.size, f.mtimeMs));
      }
    }
    return entries;
  });

  const listProjectFiles = vi.fn(async () =>
    fs.files.map((f) => makeEntry(f.path, false, f.size, f.mtimeMs))
  );

  const createDir = vi.fn(async (dirPath: string) => {
    if (fs.dirs.has(dirPath)) throw new Error("目标名称已存在");
    fs.dirs.add(dirPath);
    return { ok: true };
  });

  const moveItems = vi.fn(async (sourcePaths: string[], targetDir: string) => {
    const moved: Array<{ from: string; to: string }> = [];
    for (const src of sourcePaths) {
      const name = src.split("/").pop()!;
      const dest = `${targetDir}/${name}`;
      const file = fs.files.find((f) => f.path === src);
      if (file) {
        file.path = dest;
        moved.push({ from: src, to: dest });
        continue;
      }
      if (fs.dirs.has(src)) {
        fs.dirs.delete(src);
        fs.dirs.add(dest);
        moved.push({ from: src, to: dest });
      }
    }
    return { moved };
  });

  return { list, listProjectFiles, createDir, moveItems };
}

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    dropEffect: "move",
    effectAllowed: "move",
    get types() {
      return Array.from(store.keys());
    },
    setData: (type: string, val: string) => {
      store.set(type, val);
    },
    getData: (type: string) => store.get(type) ?? "",
  };
}

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  restore();
});

describe("Space folder inbox & floating organizer panel", () => {
  it("shows only two top tabs (项目文件 & 待整理文件) and routes folder creation in 待整理文件 to project root", async () => {
    const inboxDir = `${project.path}/${SPACE_INBOX_DIR_NAME}`;
    const fs: MockFs = {
      dirs: new Set([project.path, inboxDir, `${project.path}/办公文档`]),
      files: [
        { path: `${inboxDir}/较早生成.md`, size: 100, mtimeMs: 1000 },
        { path: `${inboxDir}/最新生成.md`, size: 200, mtimeMs: 5000 },
        { path: `${project.path}/原有文档.md`, size: 50, mtimeMs: 2000 },
      ],
    };
    const mock = createMockFileClient(fs);
    restore = installMockVeloomClient({ files: mock }).restore;

    render(
      <>
        <SpaceView
          project={project}
          projects={[project]}
          category="all"
          onSelectProject={noop}
          onPickProject={noop}
          onAskAiInChat={noop}
        />
        <FloatingToastViewport scope="app" />
      </>
    );

    await screen.findByText("原有文档.md");
    // Only two top tabs (no file-type tabs like 导图/Office/媒体)
    const tabs = within(screen.getByRole("navigation", { name: "空间资产分类" })).getAllByRole("button");
    expect(tabs.map((el) => el.textContent?.replace(/\d+$/, "").trim())).toEqual(["项目文件", "待整理文件"]);
    expect(tabs[1].textContent).toContain("2");

    // 待整理文件 folder is hidden by default inside 项目文件 to avoid accidental tab bounce
    const initialRowNames = Array.from(document.querySelectorAll(".space-row-name")).map(
      (n) => n.textContent
    );
    expect(initialRowNames).toContain("办公文档");
    expect(initialRowNames).toContain("原有文档.md");
    expect(initialRowNames).not.toContain(SPACE_INBOX_DIR_NAME);

    // Switching via the top 待整理文件 tab shows inbox items sorted by mtime desc
    fireEvent.click(tabs[1]);
    await screen.findByText("最新生成.md");
    const rows = Array.from(document.querySelectorAll(".space-row-name")).map((n) => n.textContent);
    expect(rows).toEqual(["最新生成.md", "较早生成.md"]);

    // Turning on 显示隐藏文件 inside 项目文件 reveals 待整理文件 folder again
    fireEvent.click(tabs[0]);
    await screen.findByText("原有文档.md");
    fireEvent.click(screen.getByRole("button", { name: "目录更多操作" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "显示隐藏文件" }));
    await waitFor(() => {
      const names = Array.from(document.querySelectorAll(".space-row-name")).map((n) => n.textContent);
      expect(names).toContain(SPACE_INBOX_DIR_NAME);
    });
    // Clicking the revealed 待整理文件 folder still switches smoothly to 待整理文件 tab
    fireEvent.click(screen.getByRole("button", { name: SPACE_INBOX_DIR_NAME }));
    await screen.findByText("最新生成.md");

    // Creating a folder from 待整理文件 toolbar targets Project Root, NOT 待整理文件/
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在项目根目录新建文件夹" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("输入文件夹名称"), {
      target: { value: "项目归档" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));

    await waitFor(() =>
      expect(mock.createDir).toHaveBeenCalledWith(`${project.path}/项目归档`, project.path)
    );
  });

  it("supports pinned right-side organizer tree, quick-release drop, undo toast, and multi-select batch drag", async () => {
    const inboxDir = `${project.path}/${SPACE_INBOX_DIR_NAME}`;
    const officeDir = `${project.path}/办公文档`;
    const fs: MockFs = {
      dirs: new Set([project.path, inboxDir, officeDir]),
      files: [
        { path: `${inboxDir}/方案A.md`, size: 120, mtimeMs: 3000 },
        { path: `${inboxDir}/方案B.md`, size: 140, mtimeMs: 2000 },
      ],
    };
    const mock = createMockFileClient(fs);
    restore = installMockVeloomClient({ files: mock }).restore;

    render(
      <>
        <SpaceView
          project={project}
          projects={[project]}
          category="inbox"
          onSelectProject={noop}
          onPickProject={noop}
          onAskAiInChat={noop}
        />
        <FloatingToastViewport scope="app" />
      </>
    );

    await screen.findByText("方案A.md");

    // Open pinned organizer panel
    fireEvent.click(screen.getByRole("button", { name: "整理" }));
    const panel = await screen.findByRole("complementary", { name: "文件夹整理浮层" });
    // Tree shows project folders (excluding 待整理文件 itself)
    expect(within(panel).getByRole("treeitem", { name: "办公文档" })).toBeTruthy();
    expect(within(panel).queryByRole("treeitem", { name: SPACE_INBOX_DIR_NAME })).toBeNull();

    // Create subfolder inside 办公文档 from the floating panel
    fireEvent.click(within(panel).getByRole("button", { name: "在「办公文档」下新建子文件夹" }));
    fireEvent.change(within(panel).getByPlaceholderText("输入文件夹名称"), {
      target: { value: "2026" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(mock.createDir).toHaveBeenCalledWith(`${officeDir}/2026`, project.path));

    // Quick-release single file drag onto 办公文档
    const rowA = screen.getByText("方案A.md").closest(".space-row")!;
    const officeNode = within(panel).getByRole("treeitem", { name: "办公文档" });
    const dt1 = makeDataTransfer();
    fireEvent.dragStart(rowA, { dataTransfer: dt1 });
    fireEvent.dragOver(officeNode, { dataTransfer: dt1 });
    fireEvent.drop(officeNode, { dataTransfer: dt1 });

    await waitFor(() =>
      expect(mock.moveItems).toHaveBeenCalledWith([`${inboxDir}/方案A.md`], officeDir, project.path)
    );
    await waitFor(() => expect(screen.queryByText("方案A.md")).toBeNull());

    // Undo toast restores the file back to 待整理文件
    const undoBtn = await screen.findByRole("button", { name: "撤销" });
    fireEvent.click(undoBtn);
    await waitFor(() =>
      expect(mock.moveItems).toHaveBeenLastCalledWith([`${officeDir}/方案A.md`], inboxDir, project.path)
    );
    await screen.findByText("方案A.md");

    // Multi-select both files and batch drag them into 办公文档/2026
    fireEvent.click(screen.getByRole("button", { name: "选择 方案A.md" }));
    fireEvent.click(screen.getByRole("button", { name: "选择 方案B.md" }));
    const subNode = await within(panel).findByRole("treeitem", { name: "2026" });
    const dt2 = makeDataTransfer();
    fireEvent.dragStart(screen.getByText("方案A.md").closest(".space-row")!, { dataTransfer: dt2 });
    expect(JSON.parse(dt2.getData(SPACE_DRAG_MIME))).toEqual([
      `${inboxDir}/方案A.md`,
      `${inboxDir}/方案B.md`,
    ]);
    fireEvent.dragOver(subNode, { dataTransfer: dt2 });
    fireEvent.drop(subNode, { dataTransfer: dt2 });

    await waitFor(() =>
      expect(mock.moveItems).toHaveBeenLastCalledWith(
        [`${inboxDir}/方案A.md`, `${inboxDir}/方案B.md`],
        `${officeDir}/2026`,
        project.path
      )
    );
  });

  it("spring-expands collapsed parent folder after 600ms drag-hover so user can drop into nested subfolder", async () => {
    const inboxDir = `${project.path}/${SPACE_INBOX_DIR_NAME}`;
    const officeDir = `${project.path}/办公文档`;
    const subDir = `${officeDir}/年度方案`;
    const fs: MockFs = {
      dirs: new Set([project.path, inboxDir, officeDir, subDir]),
      files: [{ path: `${inboxDir}/简报.pptx`, size: 512, mtimeMs: 4000 }],
    };
    const mock = createMockFileClient(fs);
    restore = installMockVeloomClient({ files: mock }).restore;

    render(
      <SpaceView
        project={project}
        projects={[project]}
        category="inbox"
        onSelectProject={noop}
        onPickProject={noop}
        onAskAiInChat={noop}
      />
    );

    await screen.findByText("简报.pptx");
    fireEvent.click(screen.getByRole("button", { name: "整理" }));
    const panel = await screen.findByRole("complementary", { name: "文件夹整理浮层" });
    // Wait for prefetched subfolder list to load
    await waitFor(() => {
      const node = within(panel).getByRole("treeitem", { name: "办公文档" });
      expect(node.getAttribute("aria-expanded")).toBe("false");
    });
    expect(within(panel).queryByRole("treeitem", { name: "年度方案" })).toBeNull();

    vi.useFakeTimers();
    const fileRow = screen.getByText("简报.pptx").closest(".space-row")!;
    const officeNode = within(panel).getByRole("treeitem", { name: "办公文档" });
    const dt = makeDataTransfer();
    fireEvent.dragStart(fileRow, { dataTransfer: dt });
    fireEvent.dragOver(officeNode, { dataTransfer: dt });

    // Before 600ms, still collapsed
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(within(panel).queryByRole("treeitem", { name: "年度方案" })).toBeNull();

    // After 600ms hover, automatically expands nested subfolder
    act(() => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    const subNode = await within(panel).findByRole("treeitem", { name: "年度方案" });
    fireEvent.dragOver(subNode, { dataTransfer: dt });
    fireEvent.drop(subNode, { dataTransfer: dt });

    await waitFor(() =>
      expect(mock.moveItems).toHaveBeenCalledWith([`${inboxDir}/简报.pptx`], subDir, project.path)
    );
  });

  it("supports direct drag-and-drop onto folder rows and parent back button in 项目文件", async () => {
    const folderDir = `${project.path}/客户资料`;
    const fs: MockFs = {
      dirs: new Set([project.path, folderDir]),
      files: [{ path: `${project.path}/报价单.md`, size: 80, mtimeMs: 2000 }],
    };
    const mock = createMockFileClient(fs);
    restore = installMockVeloomClient({ files: mock }).restore;

    render(
      <SpaceView
        project={project}
        projects={[project]}
        category="all"
        onSelectProject={noop}
        onPickProject={noop}
        onAskAiInChat={noop}
      />
    );

    await screen.findByText("报价单.md");
    const fileRow = screen.getByText("报价单.md").closest(".space-row")!;
    const folderRow = screen.getByText("客户资料").closest(".space-row")!;
    const dt1 = makeDataTransfer();
    fireEvent.dragStart(fileRow, { dataTransfer: dt1 });
    fireEvent.dragOver(folderRow, { dataTransfer: dt1 });
    fireEvent.drop(folderRow, { dataTransfer: dt1 });

    await waitFor(() =>
      expect(mock.moveItems).toHaveBeenCalledWith([`${project.path}/报价单.md`], folderDir, project.path)
    );

    // Drill into 客户资料 and drag file back up onto the parent-folder back button
    fireEvent.click(screen.getByRole("button", { name: "客户资料" }));
    await screen.findByText("报价单.md");
    const nestedRow = screen.getByText("报价单.md").closest(".space-row")!;
    const backBtn = screen.getByRole("button", { name: "上一级文件夹" });
    const dt2 = makeDataTransfer();
    fireEvent.dragStart(nestedRow, { dataTransfer: dt2 });
    fireEvent.dragOver(backBtn, { dataTransfer: dt2 });
    fireEvent.drop(backBtn, { dataTransfer: dt2 });

    await waitFor(() =>
      expect(mock.moveItems).toHaveBeenLastCalledWith([`${folderDir}/报价单.md`], project.path, project.path)
    );
  });
});
