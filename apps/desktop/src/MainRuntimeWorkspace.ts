import { createHash } from "node:crypto";
import { watch as fsWatch } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { shell } from "electron";
import { readCanvasDrafts, writeCanvasDraft } from "../../../packages/shared/src/CanvasState.js";
import {
  readEditableText,
  resolveProjectPath,
  saveEditableText,
} from "../../../packages/shared/src/ProjectFiles.js";
import { applyTextReplacement } from "../../../packages/shared/src/TextDrafts.js";
import type {
  CanvasDraftRecord,
  DraftResolution,
  DraftResolutionInput,
  StreamEvent,
} from "../../../packages/shared/src/Types.js";
import type { MainRuntime } from "./MainRuntime.js";

export function sendEvent(rt: MainRuntime, event: StreamEvent): void {
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    rt.mainWindow.webContents.send("veloom:event", event);
  }
}

export function notifyLoom2Updated(rt: MainRuntime, projectId: string, reason: string): void {
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    rt.mainWindow.webContents.send("veloom:loom2:updated", { projectId, reason });
  }
  try {
    rt.refreshTray?.();
  } catch {
    // ignore tray refresh error
  }
}

export function registeredRoot(rt: MainRuntime, projectRoot: string): string {
  const root = resolve(projectRoot);
  if (!rt.db.listProjects().some((project) => resolve(project.path) === root)) {
    throw new Error("该目录尚未在 Veloom 中打开为项目");
  }
  return root;
}

export function assertInsideProject(
  rt: MainRuntime,
  targetPath: string,
  projectRoot: string,
  allowMissing = false
): Promise<string> {
  return resolveProjectPath(registeredRoot(rt, projectRoot), targetPath, allowMissing);
}

let activeFileWatchSeq = 0;
const appWrittenTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function markAppWritten(rt: MainRuntime, filePath: string): void {
  const normalized = resolve(filePath);
  const active = rt.activeFileWatcher;
  if (active && active.filePath === normalized) {
    if (active.timer) clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.timer = null;
      sendEvent(rt, { type: "file_changed", filePath: active.filePath });
    }, 240);
    return;
  }
  // Broadcast workspace file writes even when not matching the single actively watched file
  const prevTimer = appWrittenTimers.get(normalized);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    appWrittenTimers.delete(normalized);
    sendEvent(rt, { type: "file_changed", filePath: normalized });
  }, 240);
  timer.unref?.();
  appWrittenTimers.set(normalized, timer);
}

export function stopActiveFileWatcher(rt: MainRuntime): void {
  activeFileWatchSeq += 1;
  if (!rt.activeFileWatcher) return;
  if (rt.activeFileWatcher.timer) {
    clearTimeout(rt.activeFileWatcher.timer);
  }
  try {
    rt.activeFileWatcher.watcher.close();
  } catch {
    // ignore watcher close error
  }
  rt.activeFileWatcher = null;
}

export function watchProjectFile(rt: MainRuntime, safeFile: string): void {
  const normalized = resolve(safeFile);
  if (rt.activeFileWatcher?.filePath === normalized) return;
  stopActiveFileWatcher(rt);
  const seq = activeFileWatchSeq;
  const dir = dirname(normalized);
  const targetNameNfc = basename(normalized).normalize("NFC");
  try {
    const watcher = fsWatch(dir, (_eventType, filename) => {
      if (seq !== activeFileWatchSeq) return;
      if (filename && filename.toString().normalize("NFC") !== targetNameNfc) return;
      markAppWritten(rt, normalized);
    });
    watcher.on("error", () => {
      if (seq === activeFileWatchSeq) stopActiveFileWatcher(rt);
    });
    rt.activeFileWatcher = { watcher, filePath: normalized, timer: null };
  } catch {
    rt.activeFileWatcher = null;
  }
}

export function readDraftsFromDisk(rt: MainRuntime): Promise<CanvasDraftRecord[]> {
  return readCanvasDrafts(rt.draftsDir, rt.legacyDraftsFile);
}

export function draftProjectRoot(rt: MainRuntime, draft: CanvasDraftRecord): string | null {
  if (draft.projectRoot) return draft.projectRoot;
  if (!isAbsolute(draft.filePath)) return null;
  return (
    rt.db
      .listProjects()
      .map((project) => resolve(project.path))
      .filter((root) => {
        const path = relative(root, draft.filePath);
        return path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
      })
      .sort((a, b) => b.length - a.length)[0] ?? null
  );
}

export async function resolveCanvasDraft(
  rt: MainRuntime,
  params: DraftResolutionInput
): Promise<DraftResolution> {
  if (rt.resolvingDrafts.has(params.draftId)) return { ok: false, error: "正在处理该草稿" };
  rt.resolvingDrafts.add(params.draftId);
  try {
    const target = (await readDraftsFromDisk(rt)).find((draft) => draft.draftId === params.draftId);
    if (!target || target.status !== "pending") return { ok: false, error: "修订草稿不存在或已处理" };
    const root = registeredRoot(rt, params.projectRoot);
    if (draftProjectRoot(rt, target) !== root) throw new Error("该草稿属于另一项目");
    // Rejection remains possible after a file is removed.
    const file = await resolveProjectPath(root, target.filePath, params.status === "rejected");
    if (!target.filePath || file === root) throw new Error("修订草稿未关联项目文件");
    let updatedContent: string | undefined;
    let revision: string | undefined;
    if (params.status === "applied") {
      const snapshot = await readEditableText(file);
      if (target.baseRevision && target.baseRevision !== snapshot.revision) {
        throw new Error("草稿生成后文件已变更，请核对最新内容并重新生成修订");
      }
      if (!target.baseRevision && (target.kind === "mindmap" || !target.originalText)) {
        throw new Error("旧草稿缺少原文件版本，请重新生成后再采纳");
      }
      if (params.nextContent !== undefined) {
        if (params.expectedRevision !== snapshot.revision)
          throw new Error("编辑器中的版本已过期，请重新读取");
        updatedContent = params.nextContent;
      } else if (target.kind === "mindmap") {
        throw new Error("请在思维导图中选择要采纳的修订");
      } else {
        updatedContent = applyTextReplacement(snapshot.content, target.originalText, target.replacement);
      }
      revision = await saveEditableText(root, file, updatedContent, snapshot.revision);
      markAppWritten(rt, file);
    }
    const resolved = { ...target, status: params.status };
    await writeCanvasDraft(rt.draftsDir, resolved);
    sendEvent(rt, { type: "draft_updated", draft: resolved });
    return { ok: true, updatedContent, revision };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rt.resolvingDrafts.delete(params.draftId);
  }
}

export async function syncNewDraftsFromDisk(rt: MainRuntime): Promise<void> {
  const drafts = await readDraftsFromDisk(rt);
  const resolvedOld: CanvasDraftRecord[] = [];
  const cutoffMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const draft of drafts) {
    if (!rt.knownDraftIds.has(draft.draftId)) {
      rt.knownDraftIds.add(draft.draftId);
      if (draft.status === "pending") {
        sendEvent(rt, { type: "draft_proposed", draft });
      }
    }
    if (draft.status !== "pending") {
      resolvedOld.push(draft);
    }
  }
  // Prune resolved draft JSON files older than 7 days (keeping recent 200) so draftsDir stays bounded
  for (const stale of resolvedOld.slice(200)) {
    const ts = Date.parse(stale.createdAt);
    if (!Number.isFinite(ts) || ts < cutoffMs) {
      const key = createHash("sha256").update(stale.draftId).digest("hex");
      await shell.trashItem(join(rt.draftsDir, `${key}.json`)).catch(() => {});
    }
  }
}
