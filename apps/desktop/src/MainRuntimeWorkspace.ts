import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import {
  emitFileChangedDebounced,
  stopAllPooledFileWatchers,
  unwatchPooledProjectFile,
  watchPooledProjectFile,
} from "./FileWatcherPool.js";
import { readCanvasDrafts, writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import { readEditableText, resolveProjectPath, saveEditableText } from "@veloom/shared/ProjectFiles.js";
import { applyTextReplacement } from "@veloom/shared/TextDrafts.js";
import type {
  CanvasDraftRecord,
  DraftResolution,
  DraftResolutionInput,
  StreamEvent,
} from "@veloom/shared/Types.js";
import { canonicalPathsEqualSync, safeRelativeInsideRoot } from "@veloom/shared/WinFsHelpers.js";
import type { MainRuntime } from "./MainRuntime.js";

const activeEventSessionByPool = new WeakMap<MainRuntime, Map<string, string>>();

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

export function sendEvent(rt: MainRuntime, event: StreamEvent): void {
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
  sendTypedRendererEvent(rt.mainWindow, "veloom:event", event);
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

export function unwatchProjectFile(rt: MainRuntime, safeFile?: string | null): void {
  unwatchPooledProjectFile(rt, safeFile);
}

export function stopActiveFileWatcher(rt: MainRuntime): void {
  stopAllPooledFileWatchers(rt);
}

export function watchProjectFile(rt: MainRuntime, safeFile: string): void {
  watchPooledProjectFile(rt, safeFile, (normalized) => markAppWritten(rt, normalized));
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
    const target = (await readDraftsFromDisk(rt)).find((draft) => draft.draftId === params.draftId);
    if (!target || target.status !== "pending") return { ok: false, error: "修订草稿不存在或已处理" };
    const root = registeredRoot(rt, params.projectRoot);
    const ownerRoot = draftProjectRoot(rt, target);
    if (!ownerRoot || !canonicalPathsEqualSync(ownerRoot, root)) throw new Error("该草稿属于另一项目");
    // Rejection remains possible after a file is removed.
    const file = await resolveProjectPath(root, target.filePath, params.status === "rejected");
    if (!target.filePath || canonicalPathsEqualSync(file, root)) throw new Error("修订草稿未关联项目文件");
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
        const key = createHash("sha256").update(stale.draftId).digest("hex");
        await trashItem(join(rt.draftsDir, `${key}.json`)).catch(() => {});
      }
    }
  }
}
