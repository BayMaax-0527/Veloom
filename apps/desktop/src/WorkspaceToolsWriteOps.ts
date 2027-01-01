import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import { makeCanvasDraft, readActiveCanvas, writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import {
  createTextFile,
  isMissingFile,
  readEditableText,
  saveEditableText,
} from "@veloom/shared/ProjectFiles.js";
import {
  canonicalizeHostPath,
  isBlockedSensitiveHostPath,
  isContainedPath,
} from "@veloom/shared/SensitivePathRules.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";

export function computeAllowedDataSubdirs(projectRoot: string, dataDir?: string | null): string[] {
  if (!dataDir) return [];
  const realRoot = canonicalizeHostPath(projectRoot);
  const realData = canonicalizeHostPath(dataDir);
  return realRoot !== realData && isContainedPath(realRoot, realData) ? [realRoot] : [];
}

export function checkBlockedProjectTarget(params: {
  targetPath: string;
  projectRoot: string;
  dataDir?: string | null;
  protectedFilePatterns?: string[];
}): { blocked: boolean; reason?: string } {
  const absTarget = isAbsolute(params.targetPath)
    ? params.targetPath
    : resolve(params.projectRoot, params.targetPath);
  return isBlockedSensitiveHostPath({
    realTargetPath: absTarget,
    dataDir: params.dataDir,
    allowedDataSubdirs: computeAllowedDataSubdirs(params.projectRoot, params.dataDir),
    protectedFilePatterns: params.protectedFilePatterns,
  });
}

export function isPrunedSensitiveDir(dirPath: string, projectRoot: string, dataDir?: string | null): boolean {
  const target = canonicalizeHostPath(dirPath);
  const home = homedir();
  const sensitiveDirs = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".config", "gh"),
    join(home, "Library", "Keychains"),
  ];
  for (const dir of sensitiveDirs) {
    if (isContainedPath(target, canonicalizeHostPath(dir))) return true;
  }
  if (dataDir) {
    const realData = canonicalizeHostPath(dataDir);
    const realRoot = canonicalizeHostPath(projectRoot);
    const allowed = computeAllowedDataSubdirs(projectRoot, dataDir);
    if (
      isContainedPath(target, realData) &&
      !isContainedPath(realRoot, target) &&
      !allowed.some((sub) => isContainedPath(target, sub))
    ) {
      return true;
    }
  }
  return false;
}

export async function executeWriteProjectFileTool(params: {
  args: Record<string, unknown>;
  projectRoot: string;
  dataDir?: string | null;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  resolveProjectTarget: (path: string, allowMissing?: boolean) => Promise<string>;
  permit: (request: ToolPermission, active?: AbortSignal) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onBeforeWrite?: (path: string) => Promise<void>;
  onWrite: (path: string) => void;
}): Promise<ApiToolExecResult> {
  const {
    args,
    projectRoot,
    dataDir,
    permissionPolicy,
    signal,
    resolveProjectTarget,
    permit,
    denied,
    onBeforeWrite,
    onWrite,
  } = params;
  const rawP = typeof args.path === "string" ? args.path.trim() : "";
  if (!rawP || typeof args.content !== "string") {
    return { outputText: "请提供文件路径和完整文本", isError: true };
  }
  const prot = checkBlockedProjectTarget({
    targetPath: rawP,
    projectRoot,
    dataDir,
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
  });
  if (prot.blocked) {
    return { outputText: `拒绝写入受保护敏感文件（${prot.reason}）`, isError: true };
  }
  const path = await resolveProjectTarget(rawP, true);
  const resolvedCheck = checkBlockedProjectTarget({
    targetPath: path,
    projectRoot,
    dataDir,
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
  });
  if (resolvedCheck.blocked) {
    return {
      outputText: `拒绝写入受保护敏感文件（${resolvedCheck.reason}）`,
      isError: true,
    };
  }
  const previous = await readEditableText(path).catch((error: unknown) => {
    if (isMissingFile(error)) return null;
    throw error;
  });
  if (
    typeof args.expectedRevision === "string" &&
    args.expectedRevision.trim() &&
    (!previous || previous.revision !== args.expectedRevision.trim())
  ) {
    return {
      outputText: "File changed on disk since last read (expectedRevision mismatch).",
      isError: true,
    };
  }
  const label = relative(projectRoot, path);
  if (
    !(await permit({
      kind: "edit",
      title: t("rt.perm.writeFileTitle", { label }),
      summary: t("rt.perm.writeFileSummary", { label }),
      file: { path, create: !previous },
      permKey: `edit::${label}`,
    }))
  ) {
    return denied();
  }
  signal?.throwIfAborted();
  await onBeforeWrite?.(path);
  if (previous) {
    await saveEditableText(projectRoot, path, args.content, previous.revision);
  } else {
    await resolveProjectTarget(path, true);
    await mkdir(dirname(path), { recursive: true });
    await resolveProjectTarget(path, true);
    await createTextFile(path, args.content);
  }
  onWrite(path);
  return {
    outputText: JSON.stringify({ ok: true, path, bytes: Buffer.byteLength(args.content) }),
    locations: [{ path }],
    diffs: [
      {
        path,
        oldText: previous ? safeSliceUtf16(previous.content, 0, 3000) : null,
        newText: safeSliceUtf16(args.content, 0, 3000),
      },
    ],
  };
}

export async function executeProposeCanvasEditTool(params: {
  name: "veloom_propose_edit" | "veloom_propose_mindmap_edit";
  args: Record<string, unknown>;
  projectRoot: string;
  dataDir?: string | null;
  canvasFile?: string;
  draftsDir: string;
  permissionPolicy?: PermissionPolicy;
  access?: TaskAccess;
  current?: () => boolean;
  denied: () => ApiToolExecResult;
  onDraft: () => Promise<void>;
}): Promise<ApiToolExecResult> {
  const {
    name,
    args,
    projectRoot,
    dataDir,
    canvasFile,
    draftsDir,
    permissionPolicy,
    access,
    current,
    denied,
    onDraft,
  } = params;
  if (!draftsDir) return { isError: true, outputText: "当前工作区未挂载待审修订。" };
  const mindmap = name === "veloom_propose_mindmap_edit";
  if (mindmap && (!Array.isArray(args.ops) || args.ops.length === 0)) {
    return { outputText: "请提供要调整的节点操作", isError: true };
  }
  if (!mindmap && typeof args.replacement !== "string") {
    return { outputText: "请提供修订文本", isError: true };
  }
  const active = await readActiveCanvas(canvasFile);
  const candidateFile =
    typeof args.filePath === "string" && args.filePath.trim()
      ? args.filePath.trim()
      : typeof args.targetId === "string" && args.targetId.trim()
        ? args.targetId.trim()
        : (active?.filePath ?? "");
  if (candidateFile) {
    const prot = checkBlockedProjectTarget({
      targetPath: candidateFile,
      projectRoot,
      dataDir,
      protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
    });
    if (prot.blocked) {
      return {
        outputText: `拒绝读取或提议修改受保护敏感文件（${prot.reason}）`,
        isError: true,
      };
    }
  }
  const draft = await makeCanvasDraft({
    projectRoot,
    canvas: active,
    filePath: typeof args.filePath === "string" ? args.filePath : undefined,
    targetId: typeof args.targetId === "string" ? args.targetId : undefined,
    originalText: typeof args.originalText === "string" ? args.originalText : undefined,
    replacement: mindmap ? JSON.stringify({ ops: args.ops }, null, 2) : String(args.replacement),
    rationale: typeof args.rationale === "string" ? args.rationale : "",
    kind: mindmap ? "mindmap" : "text",
  });
  if (
    checkBlockedProjectTarget({
      targetPath: draft.filePath,
      projectRoot,
      dataDir,
      protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
    }).blocked
  ) {
    return { outputText: "拒绝提议修改受保护敏感文件", isError: true };
  }
  // The local proposal cannot change the original or reveal the selection.
  if (access?.readOnly || current?.() === false) return denied();
  await writeCanvasDraft(draftsDir, draft);
  await onDraft();
  return {
    outputText: JSON.stringify({
      ok: true,
      draft: { draftId: draft.draftId, kind: draft.kind, status: draft.status },
    }),
  };
}
