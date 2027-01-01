import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import type { PdfWorkbenchEditInput, PdfWorkbenchEditResult } from "@veloom/shared";
import { isDetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import { PDFDocument } from "pdf-lib";
import {
  capturePreEditSnapshot,
  computeBufferSha256,
  computeFileRevisionSha256,
  restorePreEditSnapshot,
} from "./FileSnapshotStore.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten } from "./MainRuntimeWorkspace.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import { withPdfWriteLock } from "./PdfLibHelpers.js";
import { editPdfFromUi, inspectPdfDocument } from "./PdfWorkbenchOps.js";
import { resolveIpcSenderWindowId } from "./SecureIpc.js";

const MAX_UNDO_DEPTH = 10;
const MAX_PDF_UNDO_FILES = 50;
const pdfUndoStacks = new Map<string, Array<{ preSha256: string; postSha256: string }>>();
const pickedLocalPathsBySender = new Map<number, Set<string>>();
const registeredSenderCleanup = new WeakSet<object>();

export function recordWindowPickedLocalPaths(
  sender: { id: number; once?: (event: "destroyed", listener: () => void) => unknown },
  paths: Iterable<string>
): void {
  let set = pickedLocalPathsBySender.get(sender.id);
  if (!set) {
    set = new Set<string>();
    pickedLocalPathsBySender.set(sender.id, set);
  }
  for (const p of paths) {
    if (p) set.add(p);
  }
  if (!registeredSenderCleanup.has(sender) && typeof sender.once === "function") {
    registeredSenderCleanup.add(sender);
    sender.once("destroyed", () => {
      pickedLocalPathsBySender.delete(sender.id);
    });
  }
}

export function getWindowPickedLocalPaths(senderId: number): Set<string> {
  return new Set(pickedLocalPathsBySender.get(senderId) ?? []);
}

export function peekPdfCanUndo(filePath: string, currentRevision?: string): boolean {
  const stack = pdfUndoStacks.get(filePath);
  if (!stack || stack.length === 0 || !currentRevision) return false;
  return stack[stack.length - 1]!.postSha256 === currentRevision;
}

export async function undoLastPdfEdit(params: {
  dataDir: string;
  safeSourcePath: string;
  safeProjectRoot: string;
  expectedRevision?: string;
  onSaved?: (savedPath: string) => void;
}): Promise<PdfWorkbenchEditResult> {
  return withPdfWriteLock(
    params.safeSourcePath,
    async () => {
      const stack = pdfUndoStacks.get(params.safeSourcePath);
      const top = stack?.[stack.length - 1];
      if (!top) {
        return { ok: false, canUndo: false, error: "暂无可撤回的 PDF 写入记录" };
      }
      const currentBytes = await readFile(params.safeSourcePath).catch(() => null);
      const currentRev = currentBytes ? computeBufferSha256(currentBytes) : null;
      if (params.expectedRevision && currentRev && params.expectedRevision !== currentRev) {
        return {
          ok: false,
          conflict: true,
          revision: currentRev,
          canUndo: false,
          error: "PDF 文件已被外部修改，无法撤回上次写入",
        };
      }
      if (!currentRev || top.postSha256 !== currentRev) {
        stack.length = 0;
        return { ok: false, canUndo: false, error: "PDF 文件已变化，无法撤回上次写入" };
      }
      const restored = await restorePreEditSnapshot(
        params.dataDir,
        params.safeSourcePath,
        top.preSha256,
        true
      );
      if (!restored.ok) {
        return { ok: false, error: restored.error || "恢复 PDF 快照失败" };
      }
      stack.pop();
      if (stack.length === 0) pdfUndoStacks.delete(params.safeSourcePath);
      const nextBytes = await readFile(params.safeSourcePath);
      const nextRev = computeBufferSha256(nextBytes);
      const libDoc = await PDFDocument.load(nextBytes, { ignoreEncryption: true });
      params.onSaved?.(params.safeSourcePath);
      return {
        ok: true,
        savedPath: params.safeSourcePath,
        relativePath: relative(params.safeProjectRoot, params.safeSourcePath).replaceAll("\\", "/"),
        pageCount: libDoc.getPageCount(),
        revision: nextRev,
        canUndo: peekPdfCanUndo(params.safeSourcePath, nextRev),
      };
    },
    { projectRoot: params.safeProjectRoot }
  );
}

export function registerPdfWorkbenchIpc(
  rt: MainRuntime,
  handle: ReturnType<typeof import("./SecureIpc.js").createScopedIpcRegistrar>,
  assertInside: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>
): void {
  handle("veloom:files:inspectPdf", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = await assertInside(filePath, projectRoot);
    const res = await inspectPdfDocument(safeFile);
    return {
      ...res,
      canUndo: peekPdfCanUndo(safeFile, res.revision),
    };
  });

  handle("veloom:files:editPdf", async (_e, input: PdfWorkbenchEditInput) => {
    const safeRoot = await assertInside(input.projectRoot, input.projectRoot);
    const safeSource = await assertInside(input.filePath, safeRoot);
    if (input.action === "undo_last") {
      return undoLastPdfEdit({
        dataDir: rt.dataDir,
        safeSourcePath: safeSource,
        safeProjectRoot: safeRoot,
        expectedRevision: input.expectedRevision,
        onSaved: (savedPath) => markAppWritten(rt, savedPath),
      });
    }

    const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
    const senderWindowId = resolveIpcSenderWindowId(rt, _e);
    const isDetached = Boolean(senderWindowId && isDetachedWorkbenchWindowId(senderWindowId));
    const authorizedPaths = isDetached
      ? getWindowPickedLocalPaths(_e.sender.id)
      : new Set<string>([...rt.authorizedChatLocalPaths, ...rt.selectedExternalPaths]);
    let capturedPreSha: string | null = null;
    let wroteInPlace = false;
    const res = await editPdfFromUi(input, {
      safeSourcePath: safeSource,
      safeProjectRoot: safeRoot,
      resolveOutputPath: (relPath) => assertInside(relPath, safeRoot, true),
      resolveMergeSourcePath: async (rawPath) => {
        const resolved = await resolveAuthorizedOfficePath({
          projectRoot: safeRoot,
          rawPath,
          mode: "read",
          authorizedLocalPaths: authorizedPaths,
          protectedFilePatterns: policy?.protectedFilePatterns,
        });
        return resolved.path;
      },
      onBeforeWrite: async (targetPath) => {
        const snap = await capturePreEditSnapshot(rt.dataDir, targetPath).catch(() => null);
        if (targetPath === safeSource && snap?.sha256) {
          capturedPreSha = snap.sha256;
          wroteInPlace = true;
        }
      },
      onSaved: (savedPath) => {
        markAppWritten(rt, savedPath);
      },
    });
    if (res.ok && wroteInPlace && res.savedPath === safeSource && capturedPreSha && res.revision) {
      if (capturedPreSha !== res.revision) {
        const stack = pdfUndoStacks.get(safeSource) ?? [];
        stack.push({ preSha256: capturedPreSha, postSha256: res.revision });
        while (stack.length > MAX_UNDO_DEPTH) stack.shift();
        pdfUndoStacks.delete(safeSource);
        pdfUndoStacks.set(safeSource, stack);
        while (pdfUndoStacks.size > MAX_PDF_UNDO_FILES) {
          const oldest = pdfUndoStacks.keys().next().value;
          if (oldest === undefined) break;
          pdfUndoStacks.delete(oldest);
        }
      }
      return { ...res, canUndo: peekPdfCanUndo(safeSource, res.revision) };
    }
    const sourceRevision =
      res.savedPath === safeSource && res.revision
        ? res.revision
        : ((await computeFileRevisionSha256(safeSource)) ?? undefined);
    return { ...res, canUndo: peekPdfCanUndo(safeSource, sourceRevision) };
  });
}
