/**
 * Read-only UI focus tool (`veloom_open_workbench_view`) shared by Direct API and ACP.
 *
 * Gives models an official, safe, side-effect-free way to open a workspace file preview
 * or focus the right-pane Changes Review tab (Pending Drafts / Git Changes) so they never
 * resort to shell scripts or GUI automation to display results to the user.
 */
import { stat } from "node:fs/promises";
import { relative, sep } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import { z } from "zod";
import type { MainRuntime } from "./MainRuntime.js";
import { sendEvent } from "./MainRuntimeWorkspace.js";
import { evaluateVeloomHardDeny } from "./VeloomHardDenyGuard.js";

export const OPEN_WORKBENCH_VIEW_TOOL_NAME = "veloom_open_workbench_view";

export const openWorkbenchViewSchema = z.object({
  view: z
    .enum(["file", "changes_drafts", "changes_git"])
    .describe(
      "Target view in Veloom's right workbench pane: 'file' opens a project file preview/editor tab; 'changes_drafts' opens Changes Review -> Pending Drafts (for unconfirmed AI text/mindmap/Office diffs); 'changes_git' opens Changes Review -> Git Changes."
    ),
  path: z
    .string()
    .optional()
    .describe(
      "Project-relative or absolute path to an existing file inside the current project (required for view='file'. Changes views do not filter by path)."
    ),
  draftId: z
    .string()
    .max(128)
    .optional()
    .describe("Optional pending draftId to highlight in Changes Review -> Pending Drafts."),
  anchor: z
    .string()
    .max(256)
    .optional()
    .describe("Optional anchor inside the file, e.g. 'sheet=预算&cell=G2', 'block=86', 'slide=3', 'L42'."),
});

export const OPEN_WORKBENCH_VIEW_TOOL_DEFINITION: ApiToolDefinition = {
  name: OPEN_WORKBENCH_VIEW_TOOL_NAME,
  kind: "read",
  concurrencySafe: true,
  description:
    "Open or focus Veloom's right workbench pane on an existing project file preview/editor tab or on the Changes Review tab (Pending Drafts / Git Changes). Purely read-only UI navigation; never writes files or auto-accepts drafts.",
  inputSchema: z.toJSONSchema(openWorkbenchViewSchema, { target: "draft-7" }),
};

export interface ExecuteOpenWorkbenchViewContext {
  rt: Pick<MainRuntime, "dataDir" | "mainWindow" | "workbenchHub" | "db" | "loomiPopup">;
  sessionId: string;
  projectRoot: string;
  permissionPolicy?: Pick<PermissionPolicy, "protectedFilePatterns"> | null;
}

export async function executeOpenWorkbenchViewTool(
  args: Record<string, unknown>,
  ctx: ExecuteOpenWorkbenchViewContext
): Promise<ApiToolExecResult> {
  const parsed = openWorkbenchViewSchema.safeParse(args);
  if (!parsed.success) {
    return {
      isError: true,
      outputText: `参数无效：${parsed.error.issues.map((i) => i.message).join("；")}`,
    };
  }
  const { view, path: rawPath, draftId, anchor } = parsed.data;
  let resolvedAbsPath: string | undefined;
  let relativePath: string | undefined;

  if (view === "file" && (!rawPath || !rawPath.trim())) {
    return {
      isError: true,
      outputText: "view='file' 时必须提供项目内已有文件的 path。",
    };
  }

  if (rawPath && rawPath.trim()) {
    const hardDeny = evaluateVeloomHardDeny({
      kind: "read",
      changedPaths: [rawPath.trim()],
      projectRoot: ctx.projectRoot,
      dataDir: ctx.rt.dataDir,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
    });
    if (hardDeny.deny) {
      return { isError: true, outputText: hardDeny.reason };
    }
    try {
      resolvedAbsPath = await resolveProjectPath(ctx.projectRoot, rawPath.trim(), false);
      const info = await stat(resolvedAbsPath);
      if (!info.isFile()) {
        return { isError: true, outputText: `目标路径不是文件：${rawPath}` };
      }
      relativePath = relative(ctx.projectRoot, resolvedAbsPath).replaceAll(sep, "/");
    } catch (err) {
      return {
        isError: true,
        outputText: err instanceof Error ? err.message : `文件不在当前项目内或不存在：${rawPath}`,
      };
    }
  }

  sendEvent(ctx.rt as MainRuntime, {
    type: "workbench_focus",
    sessionId: ctx.sessionId,
    projectRoot: ctx.projectRoot,
    view,
    ...(resolvedAbsPath ? { path: resolvedAbsPath, relativePath } : {}),
    ...(draftId?.trim() ? { draftId: draftId.trim() } : {}),
    ...(anchor?.trim() ? { anchor: anchor.trim() } : {}),
  });

  return {
    outputText: JSON.stringify({
      ok: true,
      focused: view,
      ...(relativePath ? { path: relativePath } : {}),
      ...(draftId?.trim() ? { draftId: draftId.trim() } : {}),
      ...(anchor?.trim() ? { anchor: anchor.trim() } : {}),
    }),
  };
}
