import { isAbsolute, resolve } from "node:path";
import { canvasDraftPath, readCanvasDrafts, writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import type { VeloomPushChannel, VeloomPushEventMap } from "@veloom/shared/IpcContract.js";
import { readEditableText, resolveProjectPath, saveEditableText } from "@veloom/shared/ProjectFiles.js";
import { applyTextReplacement } from "@veloom/shared/TextDrafts.js";
import type {
  CanvasDraftRecord,
  DraftResolution,
  DraftResolutionInput,
  StreamEvent,
} from "@veloom/shared/Types.js";
import {
  canonicalPathsEqualSync,
  safeRelativeInsideRoot,
  toProjectRelativePosixPath,
} from "@veloom/shared/WinFsHelpers.js";
import { isDetachedWorkbenchWindowId, type WorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import {
  emitFileChangedDebounced,
  stopAllPooledFileWatchers,
  unwatchPooledProjectFile,
  watchPooledProjectFile,
} from "./FileWatcherPool.js";
import type { MainRuntime } from "./MainRuntime.js";
import {
  applyStagedOfficeDraft,
  OfficeDraftConflict,
  rebaseStagedOfficeDraft,
  rejectStagedOfficeDraft,
} from "./OfficeDraftStaging.js";
import { type SendRendererEventOptions, sendTypedRendererEvent } from "./SecureIpcPush.js";
import { StreamingDeltaCoalescer } from "./TurnEvents.js";

export interface LiveSessionForegroundHooks {
  verify: () => Promise<void>;
  loom: import("@veloom/shared/LoomTools").LoomToolCall;
  present?: (args: unknown) => Promise<{ ok: boolean; outputText: string; isError?: boolean }>;
  settings?: (args: unknown) => Promise<{ ok: boolean; outputText: string; isError?: boolean }>;
}

const activeEventSessionByPool = new WeakMap<MainRuntime, Map<string, string>>();
const streamDeltaCoalescers = new WeakMap<MainRuntime, StreamingDeltaCoalescer>();

function getStreamDeltaCoalescer(rt: MainRuntime): StreamingDeltaCoalescer {
  let coalescer = streamDeltaCoalescers.get(rt);
  if (!coalescer) {
    coalescer = new StreamingDeltaCoalescer((event) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:event", event);
    });
    streamDeltaCoalescers.set(rt, coalescer);
  }
  return coalescer;
}

export function flushStreamDeltas(rt: MainRuntime, sessionId?: string): void {
  const coalescer = streamDeltaCoalescers.get(rt);
  if (!coalescer) return;
  if (sessionId) coalescer.flush(sessionId);
  else coalescer.flushAll();
}

export function bindPoolEventSession(
  rt: MainRuntime,
  poolSessionKey: string,
  eventSessionId: string
): () => void {
  let map = activeEventSessionByPool.get(rt);
  if (!map) {
    map = new Map();
    activeEventSessionByPool.set(rt, map);
  }
  map.set(poolSessionKey, eventSessionId);
  return () => {
    if (map?.get(poolSessionKey) === eventSessionId) {
      map.delete(poolSessionKey);
    }
  };
}

export function resolvePoolEventSession(rt: MainRuntime, rawSessionId: string): string {
  const mapped = activeEventSessionByPool.get(rt)?.get(rawSessionId);
  if (mapped) return mapped;
  const liveEventId = rt.liveSessions?.get(rawSessionId)?.activeEventSessionId;
  if (liveEventId) return liveEventId;
  return rawSessionId;
}

const WORKBENCH_GLOBAL_STREAM_EVENTS = new Set<StreamEvent["type"]>([
  "theme_changed",
  "workbench_preferences_changed",
  "app_state_restored",
]);

const WORKBENCH_SCOPED_STREAM_EVENTS = new Set<StreamEvent["type"]>([
  "file_changed",
  "project_path_changed",
  "project_file_deleted",
  "draft_proposed",
  "draft_updated",
  "workbench_focus",
  "browser_download_updated",
  "turn_completed",
  "turn_released",
  "turn_error",
]);

function routeSingleHostBrowserOpenUrl(
  rt: MainRuntime,
  event: Extract<StreamEvent, { type: "browser_open_url" }>
): void {
  const hostWcId = event.sessionId
    ? (rt.browserBridge?.getSessionGuestHostWebContentsId?.(event.sessionId) ?? null)
    : null;
  if (hostWcId !== null) {
    if (rt.mainWindow && !rt.mainWindow.isDestroyed() && rt.mainWindow.webContents.id === hostWcId) {
      sendTypedRendererEvent(rt.mainWindow, "veloom:event", event);
      return;
    }
    const allDetached = rt.workbenchHub?.getDetachedBrowserWindows?.() ?? [];
    const matchedWin = allDetached.find((w) => !w.isDestroyed() && w.webContents.id === hostWcId);
    if (matchedWin) {
      sendTypedRendererEvent(matchedWin, "veloom:event", event);
      return;
    }
  }

  const scopedIds = resolveScopedWorkbenchTargetIds(rt, {
    sessionId: event.sessionId,
    projectId: event.projectId,
  }).filter(isDetachedWorkbenchWindowId);
  if (scopedIds.length > 0 && rt.workbenchHub?.getState) {
    const states = scopedIds
      .map((windowId) => {
        try {
          return { windowId, group: rt.workbenchHub!.getState(windowId).group };
        } catch {
          return null;
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const withBrowserAndSession = states.find(
      (s) =>
        Boolean(event.sessionId && s.group.activeSessionId === event.sessionId) &&
        s.group.tabs.some((t) => t.kind === "browser")
    );
    const withBrowser =
      withBrowserAndSession ?? states.find((s) => s.group.tabs.some((t) => t.kind === "browser"));
    const mainState = (() => {
      try {
        return rt.workbenchHub?.getState("main")?.group ?? null;
      } catch {
        return null;
      }
    })();
    const mainHasBrowser = Boolean(mainState?.tabs.some((t) => t.kind === "browser"));
    const chosenDetached =
      withBrowser && (!mainHasBrowser || Boolean(withBrowserAndSession))
        ? withBrowser.windowId
        : !mainHasBrowser && event.sessionId && mainState?.activeSessionId !== event.sessionId
          ? (states.find((s) => s.group.activeSessionId === event.sessionId)?.windowId ?? null)
          : null;
    if (chosenDetached) {
      const targetWins = rt.workbenchHub?.getDetachedBrowserWindows?.([chosenDetached]) ?? [];
      if (targetWins.length > 0) {
        sendTypedRendererEvent(targetWins[0]!, "veloom:event", event);
        return;
      }
    }
  }
  sendTypedRendererEvent(rt.mainWindow, "veloom:event", event);
}

export function resolveScopedWorkbenchTargetIds(
  rt: MainRuntime,
  scope: { projectId?: string | null; sessionId?: string | null; filePath?: string | null }
): WorkbenchWindowId[] {
  const targets: WorkbenchWindowId[] = ["main"];
  const windows = rt.workbenchHub?.listWindows?.() ?? [];
  if (windows.length === 0) return targets;
  const resolvedProjectId =
    scope.projectId ?? (scope.sessionId ? (rt.db?.getSession?.(scope.sessionId)?.projectId ?? null) : null);
  const filePath = scope.filePath?.trim() || null;
  for (const w of windows) {
    if (!isDetachedWorkbenchWindowId(w.windowId)) continue;
    const matchByProject = Boolean(resolvedProjectId && w.projectId && w.projectId === resolvedProjectId);
    const matchByPath = Boolean(
      filePath &&
        w.projectRoot &&
        (canonicalPathsEqualSync(w.projectRoot, filePath) ||
          safeRelativeInsideRoot(w.projectRoot, filePath) !== null)
    );
    if (matchByProject || matchByPath) {
      targets.push(w.windowId);
    }
  }
  return targets;
}

const CASE_INSENSITIVE_WATCHER_FS = process.platform === "darwin" || process.platform === "win32";

interface WindowWatchRef {
  filePath: string;
  count: number;
}

const watchedFilesByWindow = new WeakMap<MainRuntime, Map<WorkbenchWindowId, Map<string, WindowWatchRef>>>();

function normalizeWindowWatchKey(filePath: string): string {
  const normalized = resolve(filePath).normalize("NFC");
  return CASE_INSENSITIVE_WATCHER_FS ? normalized.toLowerCase() : normalized;
}

function getWindowWatchMap(rt: MainRuntime, ownerWindowId: WorkbenchWindowId): Map<string, WindowWatchRef> {
  let byWindow = watchedFilesByWindow.get(rt);
  if (!byWindow) {
    byWindow = new Map();
    watchedFilesByWindow.set(rt, byWindow);
  }
  let files = byWindow.get(ownerWindowId);
  if (!files) {
    files = new Map();
    byWindow.set(ownerWindowId, files);
  }
  return files;
}

export function broadcastWorkbenchEvent<C extends VeloomPushChannel>(
  rt: MainRuntime,
  channel: C,
  payload: VeloomPushEventMap[C],
  options?: SendRendererEventOptions,
  targetWindowIds?: readonly WorkbenchWindowId[]
): void {
  const targetSet = targetWindowIds ? new Set(targetWindowIds) : null;
  if (!targetSet || targetSet.has("main")) {
    sendTypedRendererEvent(rt.mainWindow, channel, payload, options);
  }
  const detachedWindows = rt.workbenchHub?.getDetachedBrowserWindows?.(targetWindowIds) ?? [];
  for (const win of detachedWindows) {
    sendTypedRendererEvent(win, channel, payload, options);
  }
}

export function sendEvent(rt: MainRuntime, event: StreamEvent): void {
  if (
    (event.type === "personal_skill_review_request" || event.type === "personal_skill_review_resolved") &&
    event.loomi
  ) {
    sendTypedRendererEvent(rt.loomiPopup, "veloom:event", event);
    if (event.type === "personal_skill_review_resolved" && event.saved)
      sendTypedRendererEvent(rt.mainWindow, "veloom:event", event);
    return;
  }
  if (
    "sessionId" in event &&
    (event.sessionId?.startsWith("loomi:") || event.sessionId?.startsWith("loomi-scope:"))
  ) {
    rt.loomiStreams?.get(event.sessionId)?.(event);
    if (
      event.type !== "elicitation_request" &&
      event.type !== "elicitation_resolved" &&
      event.type !== "permission_request" &&
      event.type !== "permission_resolved"
    ) {
      return;
    }
    const isResolved = event.type === "elicitation_resolved" || event.type === "permission_resolved";
    if (
      rt.loomiPopup &&
      !rt.loomiPopup.isDestroyed() &&
      (isResolved || rt.loomCore?.isPopupLoomiSession?.(resolvePoolEventSession(rt, event.sessionId)))
    ) {
      sendTypedRendererEvent(rt.loomiPopup, "veloom:event", event);
    }
  }
  if (
    (event.type === "approvals_cleared" || event.type === "app_state_restored") &&
    rt.loomiPopup &&
    !rt.loomiPopup.isDestroyed()
  )
    sendTypedRendererEvent(rt.loomiPopup, "veloom:event", event);
  // Single-host routing for workbench_focus (view: "file"): deliver exclusively to the detached
  // window holding the file (focusing it), or only to "main" if none does.
  if (event.type === "workbench_focus" && event.view === "file" && event.path?.trim()) {
    const match = rt.workbenchHub?.findDetachedFile?.({
      projectRoot: event.projectRoot,
      filePath: event.path,
      focusIfFound: true,
    });
    if (match?.found && match.windowId) {
      const targetWins = rt.workbenchHub?.getDetachedBrowserWindows?.([match.windowId]) ?? [];
      for (const win of targetWins) {
        sendTypedRendererEvent(win, "veloom:event", event);
      }
      return;
    }
    sendTypedRendererEvent(rt.mainWindow, "veloom:event", event);
    return;
  }
  if (event.type === "browser_open_url") {
    routeSingleHostBrowserOpenUrl(rt, event);
    return;
  }
  if (event.type === "text_delta" || event.type === "thought_delta") {
    getStreamDeltaCoalescer(rt).push(event);
    return;
  }
  if ("sessionId" in event && typeof event.sessionId === "string" && event.sessionId) {
    streamDeltaCoalescers.get(rt)?.flush(event.sessionId);
  }
  sendTypedRendererEvent(rt.mainWindow, "veloom:event", event);
  if (WORKBENCH_GLOBAL_STREAM_EVENTS.has(event.type)) {
    const detachedWindows = rt.workbenchHub?.getDetachedBrowserWindows?.() ?? [];
    for (const win of detachedWindows) {
      sendTypedRendererEvent(win, "veloom:event", event);
    }
  } else if (WORKBENCH_SCOPED_STREAM_EVENTS.has(event.type)) {
    let targetIds: WorkbenchWindowId[] = ["main"];
    if (event.type === "turn_completed" || event.type === "turn_released" || event.type === "turn_error") {
      targetIds = resolveScopedWorkbenchTargetIds(rt, { sessionId: event.sessionId });
    } else if (event.type === "draft_proposed" || event.type === "draft_updated") {
      targetIds = resolveScopedWorkbenchTargetIds(rt, { filePath: event.draft.filePath });
    } else if (event.type === "file_changed") {
      targetIds = resolveScopedWorkbenchTargetIds(rt, { filePath: event.filePath });
    } else if (event.type === "project_path_changed" || event.type === "project_file_deleted") {
      targetIds = resolveScopedWorkbenchTargetIds(rt, { filePath: event.projectRoot });
    } else if (event.type === "workbench_focus") {
      targetIds = resolveScopedWorkbenchTargetIds(rt, {
        sessionId: event.sessionId,
        filePath: event.path ?? event.projectRoot,
      });
    } else if (event.type === "browser_download_updated") {
      targetIds = resolveScopedWorkbenchTargetIds(rt, { filePath: event.savePath });
    }
    const detachedTargets = targetIds.filter(isDetachedWorkbenchWindowId);
    if (detachedTargets.length > 0) {
      const detachedWindows = rt.workbenchHub?.getDetachedBrowserWindows?.(detachedTargets) ?? [];
      for (const win of detachedWindows) {
        sendTypedRendererEvent(win, "veloom:event", event);
      }
    }
  }
}

export function notifyLoom2Updated(rt: MainRuntime, projectId: string, reason: string): void {
  sendTypedRendererEvent(rt.mainWindow, "veloom:loom2:updated", { projectId, reason });
  try {
    rt.refreshTray?.();
  } catch {
    // ignore tray refresh error
  }
}

export function registeredRoot(rt: MainRuntime, projectRoot: string): string {
  const root = resolve(projectRoot);
  const matched = rt.db.listProjects().find((project) => canonicalPathsEqualSync(project.path, root));
  if (!matched) {
    throw new Error("该目录尚未在 Veloom 中打开为项目");
  }
  return resolve(matched.path);
}

export function assertInsideProject(
  rt: MainRuntime,
  targetPath: string,
  projectRoot: string,
  allowMissing = false
): Promise<string> {
  return resolveProjectPath(registeredRoot(rt, projectRoot), targetPath, allowMissing);
}

export function markAppWritten(rt: MainRuntime, filePath: string): void {
  emitFileChangedDebounced(rt, filePath, (ev) => sendEvent(rt, ev));
}

export function releaseWindowFileWatchers(rt: MainRuntime, ownerWindowId: WorkbenchWindowId): void {
  const byWindow = watchedFilesByWindow.get(rt);
  const files = byWindow?.get(ownerWindowId);
  if (!files) return;
  byWindow?.delete(ownerWindowId);
  for (const ref of files.values()) {
    for (let i = 0; i < ref.count; i += 1) {
      unwatchPooledProjectFile(rt, ref.filePath);
    }
  }
}

export function unwatchProjectFile(
  rt: MainRuntime,
  safeFile?: string | null,
  ownerWindowId: WorkbenchWindowId = "main",
  options?: { force?: boolean }
): void {
  if (!safeFile) {
    stopActiveFileWatcher(rt, { ownerWindowId, force: options?.force });
    return;
  }
  const key = normalizeWindowWatchKey(safeFile);
  if (options?.force) {
    const byWindow = watchedFilesByWindow.get(rt);
    if (byWindow) {
      for (const files of byWindow.values()) {
        files.delete(key);
      }
    }
    unwatchPooledProjectFile(rt, safeFile);
    return;
  }
  const files = watchedFilesByWindow.get(rt)?.get(ownerWindowId);
  const existing = files?.get(key);
  if (!existing || existing.count <= 0) {
    return;
  }
  if (existing.count <= 1) files!.delete(key);
  else existing.count -= 1;
  unwatchPooledProjectFile(rt, existing.filePath);
}

export function stopActiveFileWatcher(
  rt: MainRuntime,
  options?: { force?: boolean; ownerWindowId?: WorkbenchWindowId }
): void {
  const hasDetached = Boolean(rt.workbenchHub?.hasActiveDetachedWindows?.());
  if (!options?.force && !rt.isQuitting && hasDetached) {
    releaseWindowFileWatchers(rt, options?.ownerWindowId ?? "main");
    return;
  }
  watchedFilesByWindow.delete(rt);
  stopAllPooledFileWatchers(rt);
}

export function reconcileWindowWatcherPaths(
  rt: MainRuntime,
  options: { changes?: ReadonlyArray<{ from: string; to: string }>; deletedPath?: string }
): void {
  const byWindow = watchedFilesByWindow.get(rt);
  if (!byWindow) return;
  for (const files of byWindow.values()) {
    if (options.deletedPath) {
      for (const [key, ref] of [...files.entries()]) {
        if (
          canonicalPathsEqualSync(ref.filePath, options.deletedPath) ||
          toProjectRelativePosixPath(options.deletedPath, ref.filePath) !== null
        ) {
          files.delete(key);
        }
      }
    }
    if (options.changes?.length) {
      for (const [key, ref] of [...files.entries()]) {
        for (const change of options.changes) {
          const isExact = canonicalPathsEqualSync(ref.filePath, change.from);
          const rel = isExact ? null : toProjectRelativePosixPath(change.from, ref.filePath);
          if (!isExact && !rel) continue;
          const sep = change.to.includes("\\") && !change.to.includes("/") ? "\\" : "/";
          const trimmedTo = change.to.replace(/[\\/]+$/, "");
          const nextPath = isExact
            ? change.to
            : `${trimmedTo}${sep}${sep === "\\" ? rel!.replaceAll("/", "\\") : rel!}`;
          const normalized = resolve(nextPath).normalize("NFC");
          const nextKey = normalizeWindowWatchKey(normalized);
          files.delete(key);
          const existing = files.get(nextKey);
          if (existing) existing.count += ref.count;
          else files.set(nextKey, { filePath: normalized, count: ref.count });
          break;
        }
      }
    }
  }
}

export function watchProjectFile(
  rt: MainRuntime,
  safeFile: string,
  ownerWindowId: WorkbenchWindowId = "main"
): void {
  const normalized = resolve(safeFile).normalize("NFC");
  const key = normalizeWindowWatchKey(normalized);
  const files = getWindowWatchMap(rt, ownerWindowId);
  const existing = files.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    files.set(key, { filePath: normalized, count: 1 });
  }
  watchPooledProjectFile(rt, safeFile, (changedPath) => markAppWritten(rt, changedPath));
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
      .filter((root) => Boolean(safeRelativeInsideRoot(root, draft.filePath)))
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
    const initialDrafts = await readDraftsFromDisk(rt);
    const initialTarget = initialDrafts.find((draft) => draft.draftId === params.draftId);
    if (!initialTarget || initialTarget.status !== "pending") {
      return { ok: false, error: "修订草稿不存在或已处理" };
    }
    const root = registeredRoot(rt, params.projectRoot);
    const initialOwnerRoot = draftProjectRoot(rt, initialTarget);
    if (!initialOwnerRoot || !canonicalPathsEqualSync(initialOwnerRoot, root)) {
      throw new Error("该草稿属于另一项目");
    }
    // Rejection remains possible after a file is removed.
    const file = await resolveProjectPath(
      root,
      initialTarget.filePath,
      params.status === "rejected" || initialTarget.kind === "office"
    );
    if (!initialTarget.filePath || canonicalPathsEqualSync(file, root)) {
      throw new Error("修订草稿未关联项目文件");
    }
    // Serialize read-check-apply-write-rebase per canonical target file path so concurrent sibling
    // draft accepts cannot race or skip rebasing.
    return await withPathWriteLock(file, async () => {
      const drafts = await readDraftsFromDisk(rt);
      const target = drafts.find((draft) => draft.draftId === params.draftId);
      if (!target || target.status !== "pending") return { ok: false, error: "修订草稿不存在或已处理" };
      const ownerRoot = draftProjectRoot(rt, target);
      if (!ownerRoot || !canonicalPathsEqualSync(ownerRoot, root)) throw new Error("该草稿属于另一项目");

      let updatedContent: string | undefined;
      let revision: string | undefined;
      let copyPath: string | undefined;
      let previousBaseRevision: string | undefined;
      if (target.kind === "office") {
        if (params.status === "applied") {
          previousBaseRevision = target.officeMeta?.baseRevision || target.baseRevision;
          const applied = await applyStagedOfficeDraft({
            draft: target,
            targetPath: file,
            draftsDir: rt.draftsDir,
            dataDir: rt.dataDir,
            saveAsCopy: params.saveAsCopy,
            lockAlreadyHeld: true,
          });
          copyPath = applied.copyPath;
          revision = applied.revision;
          markAppWritten(rt, copyPath ?? file);
          rt.loomCore?.workspaceSaved?.(copyPath ?? file);
        } else {
          await rejectStagedOfficeDraft({ draft: target, draftsDir: rt.draftsDir });
        }
      } else if (params.status === "applied") {
        const snapshot = await readEditableText(file);
        previousBaseRevision = target.baseRevision || snapshot.revision;
        const editorMergedLiveRevision =
          params.nextContent !== undefined && params.expectedRevision === snapshot.revision;
        if (target.baseRevision && target.baseRevision !== snapshot.revision && !editorMergedLiveRevision) {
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
      if (target.kind === "office" && params.status === "rejected") {
        rt.knownDraftIds?.delete(target.draftId);
      } else {
        await writeCanvasDraft(rt.draftsDir, resolved);
      }
      sendEvent(rt, { type: "draft_updated", draft: resolved });
      // Re-read pending sibling drafts after write while still holding the per-file lock so sequential
      // accept / "Accept All" rebases every sibling cleanly.
      if (params.status === "applied" && !copyPath && revision && previousBaseRevision) {
        const latestDrafts = await readDraftsFromDisk(rt);
        const siblings = latestDrafts.filter(
          (d) =>
            d.draftId !== target.draftId &&
            d.status === "pending" &&
            d.filePath &&
            canonicalPathsEqualSync(resolve(d.filePath), file) &&
            (d.officeMeta?.baseRevision || d.baseRevision) === previousBaseRevision
        );
        if (siblings.length > 0) {
          const policy =
            target.kind === "office" ? await rt.configStore?.getPermissionPolicy?.().catch(() => null) : null;
          for (const sib of siblings) {
            if (sib.kind === "office" && target.kind === "office") {
              const rebased = await rebaseStagedOfficeDraft({
                draft: sib,
                targetPath: file,
                draftsDir: rt.draftsDir,
                dataDir: rt.dataDir,
                protectedFilePatterns: policy?.protectedFilePatterns,
                lockAlreadyHeld: true,
              });
              if (rebased) sendEvent(rt, { type: "draft_updated", draft: rebased });
            } else if (sib.kind !== "office" && updatedContent !== undefined) {
              const canRebase =
                sib.kind === "mindmap" ||
                (Boolean(sib.originalText) && updatedContent.includes(sib.originalText));
              if (canRebase) {
                const rebased: CanvasDraftRecord = { ...sib, baseRevision: revision };
                await writeCanvasDraft(rt.draftsDir, rebased);
                sendEvent(rt, { type: "draft_updated", draft: rebased });
              }
            }
          }
        }
      }
      return { ok: true, updatedContent, revision, ...(copyPath ? { copyPath } : {}) };
    });
  } catch (error) {
    if (error instanceof OfficeDraftConflict) return { ok: false, error: error.message, conflict: true };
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
  const candidates = resolvedOld.slice(200).filter((stale) => {
    const ts = Date.parse(stale.createdAt);
    return !Number.isFinite(ts) || ts < cutoffMs;
  });
  if (candidates.length > 0) {
    let trashItem: ((fullPath: string) => Promise<void>) | null = null;
    try {
      const electronMod = (await import("electron")) as {
        shell?: { trashItem?: (fullPath: string) => Promise<void> };
        default?: { shell?: { trashItem?: (fullPath: string) => Promise<void> } };
      };
      trashItem = electronMod.shell?.trashItem ?? electronMod.default?.shell?.trashItem ?? null;
    } catch {
      trashItem = null;
    }
    if (trashItem) {
      for (const stale of candidates) {
        if (stale.kind === "office") {
          await rejectStagedOfficeDraft({ draft: stale, draftsDir: rt.draftsDir }).catch(() => {});
          continue;
        }
        await trashItem(canvasDraftPath(rt.draftsDir, stale.draftId)).catch(() => {});
      }
    }
  }
}
