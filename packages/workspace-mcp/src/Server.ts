import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CanvasDraftRecord } from "@veloom/shared";
import { makeCanvasDraft, readActiveCanvas, writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import {
  documentReadSchema,
  documentToolDescription,
  guardDocumentEdit,
  readDocumentTool,
} from "@veloom/shared/DocumentReader.js";
import { generateMindMapJson, type MindMapGenerationInput } from "@veloom/shared/MindmapGenerator.js";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
  markdownToPptxSlides,
} from "@veloom/shared/OfficeDeliverables.js";
import { emptyAppendResult, officeEditPreview } from "@veloom/shared/OfficeEditPreview.js";
import {
  DOCX_EDIT_OP_NAMES,
  type DocxEditOp,
  PPTX_EDIT_OP_NAMES,
  type PptxEditOp,
  type XlsxEditOp,
} from "@veloom/shared/OfficeEditTypes.js";
import { editDocxInPlace, editPptxInPlace, editXlsxInPlace } from "@veloom/shared/OfficeInPlaceEditor.js";
import type { OfficeWrite } from "@veloom/shared/OfficeXmlHelpers.js";
import { createUniqueProjectFile, resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import {
  isBlockedSensitiveHostPath,
  isContainedPath,
  isProtectedSensitiveFile,
} from "@veloom/shared/SecurityRules.js";
import { resolveGeneratedDeliverableRelPath } from "@veloom/shared/SpaceInbox.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import { z } from "zod";
import {
  parseEnabledHostToolCaps,
  registerHostWorkspaceTools,
  registerLoomWorkspaceTools,
} from "./HostToolsRegistration.js";
import { OFFICE_EDIT_DRAFT_SCHEMA_FIELDS, runWorkspaceOfficeEdit } from "./OfficeEditDraftHelper.js";
import { notifyOfficeFileWritten, requestOfficeWriteApproval } from "./OfficeWriteApproval.js";
import {
  guardWorkspaceDocumentResultAsync,
  guardWorkspaceTextOutputAsync,
  unmaskWorkspaceInputAsync,
} from "./PrivacyOutputGuard.js";

const stateFile = process.env.VELOOM_MCP_STATE_FILE;
const draftsDir = process.env.VELOOM_DRAFTS_DIR;
const canvasFile = process.env.VELOOM_CANVAS_STATE_FILE;
const projectRoot = process.env.VELOOM_PROJECT_ROOT;
const workspaceName = process.env.VELOOM_WORKSPACE_NAME || "Veloom";
const rawPhase = process.env.VELOOM_LOOM_PHASE;
const dataDir = process.env.VELOOM_DATA_DIR || null;
const authorizedPathsFile = process.env.VELOOM_AUTHORIZED_PATHS_FILE || "";
const approvalEndpoint = process.env.VELOOM_OFFICE_APPROVAL_SOCKET;
const trustedExternalReadDirs: string[] = (() => {
  try {
    const parsed = process.env.VELOOM_TRUSTED_EXTERNAL_DIRS
      ? JSON.parse(process.env.VELOOM_TRUSTED_EXTERNAL_DIRS)
      : null;
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : [];
  } catch {
    return [];
  }
})();
const liveGrantSchema = z.object({
  turnId: z.string().optional(),
  documentScratchDir: z.string().min(1).optional(),
  privacyShield: z.boolean().optional(),
  blockRawCloudImages: z.boolean().optional(),
  planMode: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  paths: z.array(z.string().min(1)),
  scopes: z
    .record(
      z.string(),
      z.object({
        revision: z.string().min(1),
        sourceId: z.string().min(1).optional(),
        imageRevisions: z.record(z.string(), z.string().min(1)).optional(),
        allowedNodeIds: z.array(z.string().min(1)).nonempty().optional(),
      })
    )
    .optional(),
});
let currentTurn: string | undefined;
const writtenAttachments = new Map<string, { initial: string; written: OfficeWrite }>();
async function readRawAuthorizedChatPaths() {
  // A live grant supersedes the old process snapshot. Missing or malformed state is a revocation.
  if (authorizedPathsFile) {
    try {
      const grants = liveGrantSchema.parse(JSON.parse(await readFile(authorizedPathsFile, "utf8")));
      if (currentTurn !== grants.turnId) {
        writtenAttachments.clear();
        currentTurn = grants.turnId;
      }
      return grants;
    } catch {
      throw new Error("本轮附件授权已失效，请重新选择");
    }
  }
  return liveGrantSchema.parse({ paths: JSON.parse(process.env.VELOOM_AUTHORIZED_CHAT_PATHS || "[]") });
}
async function readLiveAuthorizedChatPaths() {
  const grants = await readRawAuthorizedChatPaths();
  for (const [target, update] of writtenAttachments) {
    const scope = grants.scopes?.[target];
    if (scope && JSON.stringify(scope) === update.initial) Object.assign(scope, update.written);
  }
  return grants;
}
const DEFAULT_MCP_PROTECTED_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa",
  "id_ed25519",
  "credentials.json",
];
const protectedPatterns: string[] = (() => {
  try {
    const parsed = process.env.VELOOM_PROTECTED_FILE_PATTERNS
      ? JSON.parse(process.env.VELOOM_PROTECTED_FILE_PATTERNS)
      : null;
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string")
      ? parsed
      : DEFAULT_MCP_PROTECTED_PATTERNS;
  } catch {
    return DEFAULT_MCP_PROTECTED_PATTERNS;
  }
})();

function assertNotProtectedMcpTarget(targetPath: string): void {
  const abs = projectRoot && !isAbsolute(targetPath) ? resolve(projectRoot, targetPath) : targetPath;
  const rRoot = projectRoot ? resolve(projectRoot) : "";
  const rData = dataDir ? resolve(dataDir) : "";
  const allowed = rRoot && rData && rRoot !== rData && isContainedPath(rRoot, rData) ? [rRoot] : [];
  const host = isBlockedSensitiveHostPath({
    realTargetPath: abs,
    dataDir,
    allowedDataSubdirs: allowed,
    protectedFilePatterns: protectedPatterns,
  });
  if (host.blocked) throw new Error(`拒绝访问或修改受保护敏感文件（${host.reason}）`);
  const check = isProtectedSensitiveFile(targetPath, protectedPatterns);
  if (check.protected) {
    throw new Error(`拒绝访问或修改受保护敏感文件（命中规则「${check.matchedRule}」）`);
  }
}

const server = new McpServer({ name: "veloom-workspace", version: "0.3.0" });

async function activeCanvas() {
  const canvas = await readActiveCanvas(canvasFile);
  if (canvas && projectRoot) {
    try {
      await resolveProjectPath(projectRoot, canvas.filePath);
    } catch {
      // Active canvas may point to a deleted or renamed file — return null so explicit filePath calls succeed
      return null;
    }
  }
  return canvas;
}

async function publishDraft(draft: CanvasDraftRecord) {
  if (draftsDir) await writeCanvasDraft(draftsDir, draft);
  if (stateFile) await writeStateJson(stateFile, draft);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          ok: true,
          draft: { draftId: draft.draftId, kind: draft.kind, status: draft.status },
        }),
      },
    ],
  };
}

if (projectRoot && (!rawPhase || rawPhase === "chat_read")) {
  server.registerTool(
    "veloom_read_document",
    {
      title: "Read document text, images or spreadsheet totals",
      description: documentToolDescription,
      inputSchema: documentReadSchema.shape,
    },
    async (args, extra) => {
      const rawBefore = JSON.stringify(await readRawAuthorizedChatPaths());
      const grant = await readLiveAuthorizedChatPaths();
      const res = await readDocumentTool(args, {
        projectRoot,
        authorizedLocalPaths: grant.paths,
        documentScratchDir: grant.documentScratchDir,
        documentScopes: new Map(Object.entries(grant.scopes ?? {})),
        trustedExternalReadDirs,
        protectedFilePatterns: protectedPatterns,
        dataDir,
        signal: extra.signal,
      });
      if (rawBefore !== JSON.stringify(await readRawAuthorizedChatPaths()))
        throw new Error("本轮附件授权已变化");
      return guardWorkspaceDocumentResultAsync(res, grant, approvalEndpoint, extra.signal);
    }
  );
}

async function assertNoBranchRestriction() {
  const grant = await readLiveAuthorizedChatPaths();
  if (Object.values(grant.scopes ?? {}).some((scope) => (scope.allowedNodeIds?.length ?? 0) > 0)) {
    throw new Error("当前仅授权查看指定导图分支，请通过 veloom_read_document 读取授权分支内容");
  }
}

if (canvasFile) {
  server.registerTool(
    "veloom_get_canvas_selection",
    {
      title: "Get Active Veloom Canvas Selection",
      description: "Read the current selection in this Veloom project's open canvas.",
      inputSchema: {},
    },
    async (_args, extra) => {
      await assertNoBranchRestriction();
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const text = JSON.stringify({ workspace: workspaceName, activeCanvas: await activeCanvas() });
      const guarded = await guardWorkspaceTextOutputAsync(text, grant, approvalEndpoint, extra.signal);
      return { content: [{ type: "text", text: guarded }] };
    }
  );
}

if (projectRoot && (draftsDir || stateFile)) {
  server.registerTool(
    "veloom_propose_edit",
    {
      title: "Propose Canvas Edit Draft",
      description: "Submit a non-destructive project file draft for the user to review.",
      inputSchema: {
        targetId: z
          .string()
          .describe("Canvas target ID or relative file path from veloom_get_canvas_selection"),
        replacement: z.string().describe("Proposed replacement text for the selected anchor"),
        filePath: z.string().optional().describe("Project file path (defaults to active canvas file)"),
        originalText: z
          .string()
          .optional()
          .describe("Original text to replace (defaults to currently selected text)"),
        rationale: z.string().optional().describe("Short explanation of the improvement"),
      },
    },
    async (rawInput, extra) => {
      await assertNoBranchRestriction();
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      if (grant?.planMode || grant?.readOnly) {
        throw new Error("计划模式或只读访问策略下禁止提交修订草稿，请先退出计划模式或切换写权限。");
      }
      const { targetId, replacement, filePath, originalText, rationale } = await unmaskWorkspaceInputAsync(
        "veloom_propose_edit",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      if (filePath) assertNotProtectedMcpTarget(filePath);
      if (targetId) assertNotProtectedMcpTarget(targetId);
      const draft = await makeCanvasDraft({
        projectRoot,
        canvas: await activeCanvas(),
        targetId,
        filePath,
        originalText,
        replacement,
        rationale: rationale ?? "",
        kind: "text",
      });
      assertNotProtectedMcpTarget(draft.filePath);
      return publishDraft(draft);
    }
  );
}

const mindMapOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add_node"),
    parentId: z.string().describe("Existing parent node ID (e.g. 'root' or selected mindmapNodeId)"),
    label: z.string().describe("Node text label"),
    note: z.string().optional().describe("Optional detailed note"),
    id: z.string().optional().describe("Optional temporary node ID so subsequent ops can attach child nodes"),
    url: z.string().optional(),
    filePath: z.string().optional(),
  }),
  z.object({
    op: z.literal("update_node"),
    nodeId: z.string().describe("Existing node ID to update"),
    label: z.string().optional(),
    note: z.string().optional(),
    url: z.string().optional(),
    filePath: z.string().optional(),
  }),
  z.object({
    op: z.literal("delete_node"),
    nodeId: z.string().describe("Non-root node ID to remove"),
  }),
  z.object({
    op: z.literal("add_link"),
    from: z.string(),
    to: z.string(),
    label: z.string().optional(),
  }),
  z.object({
    op: z.literal("add_frame"),
    name: z.string(),
    ids: z.array(z.string()).min(2),
  }),
]);

if (projectRoot && (draftsDir || stateFile)) {
  server.registerTool(
    "veloom_propose_mindmap_edit",
    {
      title: "Propose Structured MindMap Edit Draft",
      description: "Submit structured changes to a project mind map for selective review.",
      inputSchema: {
        filePath: z.string().optional().describe("Project .vmap file path (defaults to active canvas)"),
        rationale: z.string().optional().describe("Short explanation of the proposed MindMap updates"),
        ops: z.array(mindMapOpSchema).min(1).describe("Ordered list of MindMap operations"),
      },
    },
    async (rawInput, extra) => {
      await assertNoBranchRestriction();
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      if (grant?.planMode || grant?.readOnly) {
        throw new Error("计划模式或只读访问策略下禁止提交思维导图修订草稿，请先退出计划模式或切换写权限。");
      }
      const { filePath, rationale, ops } = await unmaskWorkspaceInputAsync(
        "veloom_propose_mindmap_edit",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      if (filePath) assertNotProtectedMcpTarget(filePath);
      const draft = await makeCanvasDraft({
        projectRoot,
        canvas: await activeCanvas(),
        filePath,
        kind: "mindmap",
        replacement: JSON.stringify({ ops }, null, 2),
        rationale: rationale ?? `建议对思维导图执行 ${ops.length} 项结构调整`,
      });
      assertNotProtectedMcpTarget(draft.filePath);
      return publishDraft(draft);
    }
  );
}

const officeMode = process.env.VELOOM_OFFICE_WRITE_MODE;
const defaultOfficeDraftMode =
  process.env.VELOOM_OFFICE_DEFAULT_DRAFT_MODE === "apply" || officeMode === "task" ? "apply" : "propose";
const loomMode = process.env.VELOOM_LOOM_TOOLS;
if (approvalEndpoint && projectRoot && !rawPhase && (loomMode === "read" || loomMode === "chat")) {
  registerLoomWorkspaceTools({
    server,
    approvalEndpoint,
    loomMode,
    assertNoBranchRestriction,
  });
}
const hostToolCaps = parseEnabledHostToolCaps(process.env.VELOOM_HOST_TOOLS);
if (approvalEndpoint && projectRoot && !rawPhase && hostToolCaps.size > 0) {
  registerHostWorkspaceTools({
    server,
    approvalEndpoint,
    enabledCaps: hostToolCaps,
    assertNoBranchRestriction,
  });
}
function canOfferOfficeTools() {
  if (rawPhase && rawPhase !== "chat_read") return false;
  return (officeMode === "task" && !rawPhase) || (officeMode === "interactive" && Boolean(approvalEndpoint));
}

if (projectRoot && canOfferOfficeTools()) {
  const resolveUniqueOutputPath = async (requestedPath: string): Promise<string> => {
    const target = await resolveProjectPath(projectRoot, requestedPath, true);
    const ext = extname(target);
    const stem = basename(target, ext);
    const dir = dirname(target);
    for (let sequence = 1; ; sequence += 1) {
      const name = sequence === 1 ? basename(target) : `${stem}-${sequence}${ext}`;
      const candidate = await resolveProjectPath(projectRoot, join(dir, name), true);
      const exists = await lstat(candidate)
        .then(() => true)
        .catch((err) => (err as NodeJS.ErrnoException)?.code !== "ENOENT");
      if (!exists) return candidate;
    }
  };
  const approveEdit = async (path: string, ops: (XlsxEditOp | DocxEditOp | PptxEditOp)[]) => {
    await assertNoBranchRestriction();
    assertNotProtectedMcpTarget(path);
    const target = await resolveProjectPath(projectRoot, path);
    assertNotProtectedMcpTarget(target);
    assertNotProtectedMcpTarget(relative(projectRoot, target));
    const rawBefore = JSON.stringify(await readRawAuthorizedChatPaths());
    const grants = await readLiveAuthorizedChatPaths();
    // Task mode has no approval wait. Unversioned edits serialize on the existing
    // path lock and still re-verify path containment before reading/writing.
    const grant = grants.scopes?.[target];
    if (officeMode === "task" && !grant) {
      return {
        absPath: target,
        recheck: async () => {
          const currentTarget = await resolveProjectPath(projectRoot, path);
          if (currentTarget !== target) throw new Error("目标路径已变化，请重试");
          assertNotProtectedMcpTarget(currentTarget);
          assertNotProtectedMcpTarget(relative(projectRoot, currentTarget));
        },
      };
    }
    const verify = await guardDocumentEdit(projectRoot, path, target, grant);
    const initial = writtenAttachments.get(target)?.initial ?? JSON.stringify(grant);
    if (
      !canOfferOfficeTools() ||
      (officeMode === "interactive" &&
        !(await requestOfficeWriteApproval(approvalEndpoint!, target, await officeEditPreview(target, ops))))
    )
      throw new Error("未获准原地修改此 Office 文件");
    return {
      absPath: target,
      record: (written: OfficeWrite) => {
        if (grant && grants.turnId && currentTurn === grants.turnId)
          writtenAttachments.set(target, { initial, written });
      },
      recheck: async () => {
        if (rawBefore !== JSON.stringify(await readRawAuthorizedChatPaths()))
          throw new Error("本轮附件授权已变化，请重新选择");
        await verify();
      },
    };
  };
  const writeOfficeFile = async (
    relPath: string | undefined,
    ext: ".docx" | ".xlsx" | ".pptx" | ".vmap",
    generate: () => Promise<Buffer>,
    fallbackTitle?: string
  ) => {
    await assertNoBranchRestriction();
    const normalized = resolveGeneratedDeliverableRelPath(
      relPath,
      fallbackTitle,
      `deliverable-${Date.now()}`,
      ext
    );
    assertNotProtectedMcpTarget(normalized);
    const absPath = await resolveUniqueOutputPath(normalized);
    assertNotProtectedMcpTarget(absPath);
    if (
      !canOfferOfficeTools() ||
      (officeMode === "interactive" &&
        (!approvalEndpoint || !(await requestOfficeWriteApproval(approvalEndpoint, absPath))))
    ) {
      throw new Error("未获准写入此 Office 文件");
    }
    const buf = await generate();
    const path = await createUniqueProjectFile(projectRoot, absPath, buf);
    if (approvalEndpoint) await notifyOfficeFileWritten(approvalEndpoint, path);
    return {
      ok: true,
      path,
      relativePath: relative(projectRoot, path).replaceAll("\\", "/"),
      bytes: buf.byteLength,
    };
  };

  server.registerTool(
    "veloom_generate_docx",
    {
      title: "Generate Word (.docx) Deliverable",
      description:
        "Generate a formatted Word (.docx) document inside the current Veloom workspace from Markdown (including ```veloom-chart blocks) or structured sections (including sections[].chart).",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Relative output path inside project (default under 待整理文件/, e.g. 待整理文件/方案.docx)"
          ),
        title: z.string().describe("Document title"),
        subtitle: z.string().optional(),
        author: z.string().optional(),
        includeCover: z.boolean().optional(),
        includeToc: z.boolean().optional(),
        markdown: z.string().optional().describe("Markdown body to format into Word"),
        sections: z.array(z.any()).optional().describe("Optional structured sections overriding markdown"),
      },
    },
    async (rawInput, extra) => {
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const input = await unmaskWorkspaceInputAsync(
        "veloom_generate_docx",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      const res = await writeOfficeFile(
        input.path,
        ".docx",
        () =>
          generateDocxBuffer({
            title: input.title,
            subtitle: input.subtitle,
            author: input.author,
            includeCover: input.includeCover ?? true,
            includeToc: input.includeToc ?? false,
            markdown: input.markdown,
            sections: input.sections,
          }),
        input.title
      );
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  server.registerTool(
    "veloom_generate_xlsx",
    {
      title: "Generate Excel (.xlsx) Workbook",
      description:
        "Generate a multi-sheet Excel (.xlsx) workbook with styled headers, freeze panes, auto-filters, and live formulas.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Relative output path inside project (default under 待整理文件/, e.g. 待整理文件/对比表.xlsx)"
          ),
        title: z.string().optional(),
        creator: z.string().optional(),
        sheets: z
          .array(
            z.object({
              name: z.string(),
              headers: z.array(z.string()).optional(),
              rows: z
                .array(
                  z.array(
                    z.union([
                      z.number(),
                      z.string(),
                      z.boolean(),
                      z.null(),
                      z.object({ formula: z.string(), result: z.union([z.number(), z.string()]).optional() }),
                    ])
                  )
                )
                .describe(
                  "Use JSON numbers for amounts and quantities, strings for text and exact identifiers."
                ),
              freezeHeader: z.boolean().optional(),
              autoFilter: z.boolean().optional(),
            })
          )
          .min(1),
      },
    },
    async (rawInput, extra) => {
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const input = await unmaskWorkspaceInputAsync(
        "veloom_generate_xlsx",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      const res = await writeOfficeFile(
        input.path,
        ".xlsx",
        () => generateXlsxBuffer({ title: input.title || input.creator, sheets: input.sheets }),
        input.title || input.sheets[0]?.name
      );
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  server.registerTool(
    "veloom_generate_pptx",
    {
      title: "Generate PowerPoint (.pptx) Presentation",
      description:
        "Generate a 16:9 PowerPoint (.pptx) deck with structured layouts, 2x Retina Airy Modern charts (via ```veloom-chart in markdown or slides[].chart), and speaker notes inside the current Veloom workspace.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Relative output path inside project (default under 待整理文件/, e.g. 待整理文件/汇报.pptx)"
          ),
        title: z.string().describe("Presentation title"),
        subtitle: z.string().optional(),
        author: z.string().optional(),
        markdown: z
          .string()
          .optional()
          .describe("Optional Markdown outline converted automatically into slides"),
        slides: z.array(z.any()).optional().describe("Optional structured slides array"),
      },
    },
    async (rawInput, extra) => {
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const input = await unmaskWorkspaceInputAsync(
        "veloom_generate_pptx",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      const fallbackTitle =
        input.title || (input.path ? basename(input.path, extname(input.path)) : "演示文稿");
      const payload =
        Array.isArray(input.slides) && input.slides.length > 0
          ? { title: fallbackTitle, subtitle: input.subtitle, author: input.author, slides: input.slides }
          : markdownToPptxSlides(input.markdown ?? "", fallbackTitle);
      const res = await writeOfficeFile(
        input.path,
        ".pptx",
        () => generatePptxBuffer(payload),
        fallbackTitle
      );
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  server.registerTool(
    "veloom_edit_xlsx",
    {
      title: "Edit Existing Excel (.xlsx) In Place",
      description:
        "Edit an existing .xlsx workbook in place while preserving styles, formulas, and untouched sheets. " +
        "Use JSON numbers for quantities, booleans for flags, strings for text and IDs with leading zeroes, and null for blank cells. " +
        "Supported op types: set_cell { op:'set_cell', sheet?, cell, value }, append_rows { op:'append_rows', sheet?, rows }, " +
        "insert_rows { op:'insert_rows', sheet?, beforeRow, rows or count for blanks }, delete_rows { op:'delete_rows', sheet?, startRow, count }, " +
        "insert_cols { op:'insert_cols', sheet?, beforeCol, count? }, delete_cols { op:'delete_cols', sheet?, startCol, count? }, " +
        "rename_sheet { op:'rename_sheet', from, to }, delete_sheet { op:'delete_sheet', sheet }, add_sheet { op:'add_sheet', name, rows? }.",
      inputSchema: {
        path: z.string().describe("Relative path to an existing .xlsx file inside the project"),
        ...OFFICE_EDIT_DRAFT_SCHEMA_FIELDS,
        ops: z
          .array(
            z
              .object({
                op: z.enum([
                  "set_cell",
                  "append_rows",
                  "insert_rows",
                  "delete_rows",
                  "insert_cols",
                  "delete_cols",
                  "rename_sheet",
                  "delete_sheet",
                  "add_sheet",
                ]),
              })
              .passthrough()
          )
          .min(1)
          .describe("Ordered Excel edit operations"),
      },
    },
    async (rawInput, extra) => {
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const input = await unmaskWorkspaceInputAsync(
        "veloom_edit_xlsx",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      const empty = emptyAppendResult(input.ops);
      if (empty) return { isError: true, content: [{ type: "text", text: JSON.stringify(empty) }] };
      return runWorkspaceOfficeEdit({
        tool: "veloom_edit_xlsx",
        path: input.path,
        ops: input.ops as unknown as XlsxEditOp[],
        mode: input.mode ?? defaultOfficeDraftMode,
        rationale: input.rationale,
        approvalEndpoint,
        approveEdit,
        applyInPlace: (absPath, ops, recheck) => editXlsxInPlace(absPath, ops, recheck),
      });
    }
  );

  server.registerTool(
    "veloom_edit_docx",
    {
      title: "Edit Existing Word (.docx) In Place",
      description:
        "Edit an existing .docx document in place while preserving templates, styles, headers, and images. " +
        "Supported op types: replace_text { op:'replace_text', find, replace, replaceAll?, includeHeadersFooters? }, " +
        "append_paragraph { op:'append_paragraph', text, heading?, headingLevel? }, " +
        "replace_block_text { op:'replace_block_text', matchText, newText, occurrence?, headingLevel? }, " +
        "insert_paragraph_after { op:'insert_paragraph_after', afterMatchText?, occurrence?, afterTableIndex?, atStart?, text, headingLevel? }, " +
        "delete_paragraph { op:'delete_paragraph', matchText, occurrence? }, " +
        "update_table_cell { op:'update_table_cell', tableIndex, rowIndex, colIndex, text }, " +
        "insert_table_row { op:'insert_table_row', tableIndex, afterRowIndex?, beforeRowIndex?, cells? }, " +
        "delete_table_row { op:'delete_table_row', tableIndex, rowIndex }, " +
        "move_paragraph { op:'move_paragraph', matchText, occurrence?, direction }.",
      inputSchema: {
        path: z.string().describe("Relative path to an existing .docx file inside the project"),
        ...OFFICE_EDIT_DRAFT_SCHEMA_FIELDS,
        ops: z
          .array(
            z
              .object({
                op: z.enum(DOCX_EDIT_OP_NAMES),
              })
              .passthrough()
          )
          .min(1)
          .describe("Ordered Word edit operations"),
      },
    },
    async (rawInput, extra) => {
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const input = await unmaskWorkspaceInputAsync(
        "veloom_edit_docx",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      return runWorkspaceOfficeEdit({
        tool: "veloom_edit_docx",
        path: input.path,
        ops: input.ops as unknown as DocxEditOp[],
        mode: input.mode ?? defaultOfficeDraftMode,
        rationale: input.rationale,
        approvalEndpoint,
        approveEdit,
        applyInPlace: (absPath, ops, recheck) => editDocxInPlace(absPath, ops, recheck),
      });
    }
  );

  server.registerTool(
    "veloom_edit_pptx",
    {
      title: "Edit Existing PowerPoint (.pptx) In Place",
      description:
        "Edit an existing .pptx presentation in place while preserving slide masters, themes, images, and untouched slides. " +
        "Supported op types: replace_text { op:'replace_text', find, replace, slideNumber?, slideNumbers?, replaceAll?, includeNotes? }, " +
        "update_slide { op:'update_slide', slideNumber, title?, bullets?, notes? }, " +
        "add_slide { op:'add_slide', title, subtitle?, bullets?, notes?, afterSlide?, afterSlideNumber? }, " +
        "delete_slide { op:'delete_slide', slideNumber }, " +
        "update_shape_text { op:'update_shape_text', slideNumber, matchText, newText, occurrence? }, " +
        "update_notes { op:'update_notes', slideNumber, notes }, " +
        "move_slide { op:'move_slide', fromSlide, toSlide }, " +
        "duplicate_slide { op:'duplicate_slide', slideNumber }, " +
        "update_table_cell { op:'update_table_cell', slideNumber, tableIndex, rowIndex, colIndex, text }, " +
        "replace_image { op:'replace_image', slideNumber, imageIndex, dataBase64, mimeType }.",
      inputSchema: {
        path: z.string().describe("Relative path to an existing .pptx file inside the project"),
        ...OFFICE_EDIT_DRAFT_SCHEMA_FIELDS,
        ops: z
          .array(
            z
              .object({
                op: z.enum(PPTX_EDIT_OP_NAMES),
              })
              .passthrough()
          )
          .min(1)
          .describe("Ordered PowerPoint edit operations"),
      },
    },
    async (rawInput, extra) => {
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const input = await unmaskWorkspaceInputAsync(
        "veloom_edit_pptx",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      return runWorkspaceOfficeEdit({
        tool: "veloom_edit_pptx",
        path: input.path,
        ops: input.ops as unknown as PptxEditOp[],
        mode: input.mode ?? defaultOfficeDraftMode,
        rationale: input.rationale,
        approvalEndpoint,
        approveEdit,
        applyInPlace: (absPath, ops, recheck) => editPptxInPlace(absPath, ops, recheck),
      });
    }
  );

  server.registerTool(
    "veloom_generate_mindmap",
    {
      title: "Generate Interactive MindMap (.vmap)",
      description:
        "Generate a structured Veloom MindMap (.vmap) inside the current workspace from a root topic, hierarchical branches/nodes, or Markdown bullet outline.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Relative output path inside project (default under 待整理文件/, e.g. 待整理文件/架构梳理.vmap)"
          ),
        title: z.string().describe("Root topic title"),
        rootNote: z.string().optional(),
        markdown: z.string().optional().describe("Optional Markdown outline converted into mindmap branches"),
        branches: z
          .array(z.unknown())
          .optional()
          .describe("Optional nested tree branches [{ label, note?, children? }]"),
        nodes: z
          .array(z.unknown())
          .optional()
          .describe("Optional flat nodes [{ id, parentId, label, note? }]"),
        links: z.array(z.unknown()).optional(),
        frames: z.array(z.unknown()).optional(),
      },
    },
    async (rawInput, extra) => {
      const grant = await readLiveAuthorizedChatPaths().catch(() => undefined);
      const input = await unmaskWorkspaceInputAsync(
        "veloom_generate_mindmap",
        rawInput,
        approvalEndpoint,
        grant,
        extra.signal
      );
      const generated = generateMindMapJson(input as MindMapGenerationInput);
      const res = await writeOfficeFile(
        input.path,
        ".vmap",
        async () => Buffer.from(generated.json, "utf8"),
        input.title
      );
      return { content: [{ type: "text", text: JSON.stringify({ ...res, format: "vmap" }, null, 2) }] };
    }
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
