import { basename, extname, relative } from "node:path";
import { makeCanvasDraft, readActiveCanvas, writeCanvasDraft } from "../../shared/src/CanvasState.js";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
  markdownToPptxSlides,
} from "../../shared/src/OfficeDeliverables.js";
import {
  editDocxInPlace,
  editXlsxInPlace,
  type DocxEditOp,
  type XlsxEditOp,
} from "../../../apps/desktop/src/OfficeInPlaceEditor.js";
import { requestOfficeWriteApproval } from "./OfficeWriteApproval.js";
import { writeStateJson } from "../../shared/src/StateFiles.js";
import { createUniqueProjectFile, resolveProjectPath } from "../../shared/src/ProjectFiles.js";
import type { CanvasDraftRecord } from "../../shared/src/Types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  readLoomFile,
  readLoomOverview,
  searchLoomNotes,
  updateLoomSummary,
  upsertLoomNote,
} from "../../context-loom/src/Loom.js";
import { LoomKernel } from "../../context-loom/src/Kernel.js";
import {
  executeLoomPrimitive,
  getAllowedToolsForPhase,
  LOOM_TOOL_SPECS,
} from "../../context-loom/src/PhaseTools.js";
import type { LoomPhase } from "../../shared/src/LoomTypes.js";

const stateFile = process.env.VELOOM_MCP_STATE_FILE;
const draftsDir = process.env.VELOOM_DRAFTS_DIR;
const canvasFile = process.env.VELOOM_CANVAS_STATE_FILE;
const projectRoot = process.env.VELOOM_PROJECT_ROOT;
const workspaceName = process.env.VELOOM_WORKSPACE_NAME || "Veloom";
const loomDir = process.env.VELOOM_LOOM_DIR;
const loomWrites = process.env.VELOOM_LOOM_WRITES === "1";
const loomDataRoot = process.env.VELOOM_LOOM_DATA_ROOT;
const loomProjectId = process.env.VELOOM_PROJECT_ID;
const rawPhase = process.env.VELOOM_LOOM_PHASE;
const loomPhase: LoomPhase =
  rawPhase === "distill" || rawPhase === "reason" || rawPhase === "consolidate" ? rawPhase : "chat_read";
const loomExplicitWrites = process.env.VELOOM_LOOM_EXPLICIT_WRITES === "1";
const loomIsolationKey = process.env.VELOOM_LOOM_ISOLATION_KEY || undefined;
const loomCycleRunId = process.env.VELOOM_LOOM_CYCLE_ID || undefined;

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
  return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, draft: { draftId: draft.draftId, kind: draft.kind, status: draft.status } }) }] };
}

if (canvasFile) {
  server.registerTool(
    "veloom_get_canvas_selection",
    {
      title: "Get Active Veloom Canvas Selection",
      description: "Read the current selection in this Veloom project's open canvas.",
      inputSchema: {},
    },
    async () => ({
      content: [{ type: "text", text: JSON.stringify({ workspace: workspaceName, activeCanvas: await activeCanvas() }) }],
    })
  );
}

if (projectRoot && (draftsDir || stateFile)) {
  server.registerTool(
    "veloom_propose_edit",
    {
      title: "Propose Canvas Edit Draft",
      description: "Submit a non-destructive project file draft for the user to review.",
      inputSchema: {
        targetId: z.string().describe("Canvas target ID or relative file path from veloom_get_canvas_selection"),
        replacement: z.string().describe("Proposed replacement text for the selected anchor"),
        filePath: z.string().optional().describe("Project file path (defaults to active canvas file)"),
        originalText: z.string().optional().describe("Original text to replace (defaults to currently selected text)"),
        rationale: z.string().optional().describe("Short explanation of the improvement"),
      },
    },
    async ({ targetId, replacement, filePath, originalText, rationale }) =>
      publishDraft(await makeCanvasDraft({
        projectRoot, canvas: await activeCanvas(), targetId, filePath, originalText, replacement,
        rationale: rationale ?? "", kind: "text",
      }))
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
    async ({ filePath, rationale, ops }) =>
      publishDraft(await makeCanvasDraft({
        projectRoot, canvas: await activeCanvas(), filePath, kind: "mindmap",
        replacement: JSON.stringify({ ops }, null, 2),
        rationale: rationale ?? `建议对思维导图执行 ${ops.length} 项结构调整`,
      }))
  );
}

const officeMode = process.env.VELOOM_OFFICE_WRITE_MODE;
const approvalEndpoint = process.env.VELOOM_OFFICE_APPROVAL_SOCKET;
function canOfferOfficeTools() {
  if (rawPhase && rawPhase !== "chat_read") return false;
  return (officeMode === "task" && !rawPhase) || (officeMode === "interactive" && Boolean(approvalEndpoint));
}

if (projectRoot && canOfferOfficeTools()) {
  const writeOfficeFile = async (relPath: string, ext: ".docx" | ".xlsx" | ".pptx", generate: () => Promise<Buffer>) => {
    const normalized = extname(relPath).toLowerCase() === ext ? relPath : `${relPath}${ext}`;
    const absPath = await resolveProjectPath(projectRoot, normalized, true);
    if (!canOfferOfficeTools() ||
        (officeMode === "interactive" && !(await requestOfficeWriteApproval(approvalEndpoint!, absPath)))) {
      throw new Error("未获准写入此 Office 文件");
    }
    const buf = await generate();
    const path = await createUniqueProjectFile(projectRoot, absPath, buf);
    return { ok: true, path, relativePath: relative(projectRoot, path), bytes: buf.byteLength };
  };

  server.registerTool(
    "veloom_generate_docx",
    {
      title: "Generate Word (.docx) Deliverable",
      description: "Generate a formatted Word (.docx) document inside the current Veloom workspace from Markdown or structured sections.",
      inputSchema: {
        path: z.string().describe("Relative output path inside project (e.g. reports/方案.docx)"),
        title: z.string().describe("Document title"),
        subtitle: z.string().optional(),
        author: z.string().optional(),
        includeCover: z.boolean().optional(),
        includeToc: z.boolean().optional(),
        markdown: z.string().optional().describe("Markdown body to format into Word"),
        sections: z.array(z.any()).optional().describe("Optional structured sections overriding markdown"),
      },
    },
    async (input) => {
      const res = await writeOfficeFile(input.path, ".docx", () => generateDocxBuffer({
        title: input.title,
        subtitle: input.subtitle,
        author: input.author,
        includeCover: input.includeCover ?? true,
        includeToc: input.includeToc ?? false,
        markdown: input.markdown,
        sections: input.sections,
      }));
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  server.registerTool(
    "veloom_generate_xlsx",
    {
      title: "Generate Excel (.xlsx) Workbook",
      description: "Generate a multi-sheet Excel (.xlsx) workbook with styled headers, freeze panes, auto-filters, and live formulas.",
      inputSchema: {
        path: z.string().describe("Relative output path inside project (e.g. reports/对比表.xlsx)"),
        title: z.string().optional(),
        creator: z.string().optional(),
        sheets: z
          .array(
            z.object({
              name: z.string(),
              headers: z.array(z.string()).optional(),
              rows: z.array(z.array(z.any())),
              freezeHeader: z.boolean().optional(),
              autoFilter: z.boolean().optional(),
            })
          )
          .min(1),
      },
    },
    async (input) => {
      const res = await writeOfficeFile(input.path, ".xlsx", () =>
        generateXlsxBuffer({ title: input.title || input.creator, sheets: input.sheets })
      );
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  server.registerTool(
    "veloom_generate_pptx",
    {
      title: "Generate PowerPoint (.pptx) Presentation",
      description: "Generate a 16:9 PowerPoint (.pptx) deck with structured layouts and speaker notes inside the current Veloom workspace.",
      inputSchema: {
        path: z.string().describe("Relative output path inside project (e.g. slides/汇报.pptx)"),
        title: z.string().describe("Presentation title"),
        subtitle: z.string().optional(),
        author: z.string().optional(),
        markdown: z.string().optional().describe("Optional Markdown outline converted automatically into slides"),
        slides: z.array(z.any()).optional().describe("Optional structured slides array"),
      },
    },
    async (input) => {
      const fallbackTitle = input.title || basename(input.path, extname(input.path));
      const payload =
        Array.isArray(input.slides) && input.slides.length > 0
          ? { title: fallbackTitle, subtitle: input.subtitle, author: input.author, slides: input.slides }
          : markdownToPptxSlides(input.markdown ?? "", fallbackTitle);
      const res = await writeOfficeFile(input.path, ".pptx", () => generatePptxBuffer(payload));
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  server.registerTool(
    "veloom_edit_xlsx",
    {
      title: "Edit Existing Excel (.xlsx) In Place",
      description:
        "Edit an existing .xlsx workbook in place while preserving styles, formulas, and untouched sheets. " +
        "Supported op types: set_cell { op:'set_cell', sheet?, cell, value }, append_rows { op:'append_rows', sheet?, rows }, " +
        "insert_rows { op:'insert_rows', sheet?, beforeRow, rows }, delete_rows { op:'delete_rows', sheet?, startRow, count }, " +
        "rename_sheet { op:'rename_sheet', from, to }, add_sheet { op:'add_sheet', name, rows? }.",
      inputSchema: {
        path: z.string().describe("Relative path to an existing .xlsx file inside the project"),
        ops: z
          .array(
            z
              .object({
                op: z.enum(["set_cell", "append_rows", "insert_rows", "delete_rows", "rename_sheet", "add_sheet"]),
              })
              .passthrough()
          )
          .min(1)
          .describe("Ordered Excel edit operations"),
      },
    },
    async (input) => {
      const absPath = await resolveProjectPath(projectRoot, input.path, false);
      if (
        !canOfferOfficeTools() ||
        (officeMode === "interactive" && !(await requestOfficeWriteApproval(approvalEndpoint!, absPath)))
      ) {
        throw new Error("未获准原地修改此 Excel 文件");
      }
      const res = await editXlsxInPlace(absPath, input.ops as unknown as XlsxEditOp[]);
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  server.registerTool(
    "veloom_edit_docx",
    {
      title: "Edit Existing Word (.docx) In Place",
      description:
        "Edit an existing .docx document in place while preserving templates, styles, headers, and images. " +
        "Supported op types: replace_text { op:'replace_text', find, replace, replaceAll? }, " +
        "append_paragraph { op:'append_paragraph', text, heading? }.",
      inputSchema: {
        path: z.string().describe("Relative path to an existing .docx file inside the project"),
        ops: z
          .array(
            z
              .object({
                op: z.enum(["replace_text", "append_paragraph"]),
              })
              .passthrough()
          )
          .min(1)
          .describe("Ordered Word edit operations"),
      },
    },
    async (input) => {
      const absPath = await resolveProjectPath(projectRoot, input.path, false);
      if (
        !canOfferOfficeTools() ||
        (officeMode === "interactive" && !(await requestOfficeWriteApproval(approvalEndpoint!, absPath)))
      ) {
        throw new Error("未获准原地修改此 Word 文件");
      }
      const res = await editDocxInPlace(absPath, input.ops as unknown as DocxEditOp[]);
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );
}

let activeLoomKernel: LoomKernel | null = null;
// M7 Single-Space CoALA Phase-Scoped Loom Primitives (100% same contract as Direct API)
if (loomDataRoot && loomProjectId) {
  let explicitAllowedSet: Set<string> | null = null;
  if (process.env.VELOOM_LOOM_ALLOWED_TOOLS !== undefined) {
    try {
      const parsed = JSON.parse(process.env.VELOOM_LOOM_ALLOWED_TOOLS);
      if (Array.isArray(parsed)) {
        explicitAllowedSet = new Set(parsed.filter((item): item is string => typeof item === "string"));
      }
    } catch {
      explicitAllowedSet = new Set();
    }
  }
  const baseTools = getAllowedToolsForPhase(loomPhase, { allowExplicitChatWrites: loomExplicitWrites });
  const allowedTools = explicitAllowedSet ? baseTools.filter((t) => explicitAllowedSet!.has(t)) : baseTools;
  if (allowedTools.length > 0) {
    const kernel = new LoomKernel({ dataRoot: loomDataRoot, projectId: loomProjectId });
    activeLoomKernel = kernel;
    for (const toolName of allowedTools) {
      const spec = LOOM_TOOL_SPECS[toolName];
      server.registerTool(
        spec.name,
        {
          title: spec.title,
          description: spec.description,
          inputSchema: spec.zodShape,
        },
        async (input) => {
          const result = executeLoomPrimitive(kernel, spec.name, (input ?? {}) as Record<string, unknown>, {
            phase: loomPhase,
            allowExplicitChatWrites: loomExplicitWrites,
            forcedIsolationKey: loomIsolationKey,
            cycleRunId: loomCycleRunId,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        }
      );
    }
  }
} else if (loomDir) {
  // Legacy L3/L2/L1 bridge retained temporarily for backward-compatible regression suites until M7-5 UI cutover
  server.registerTool(
    "veloom_loom_read_summary",
    {
      title: "Read 脉络 L3 Summary & L2 Index",
      description:
        "Read the user's 脉络 (Context Loom) L3 high-level summary (SUMMARY.md) and L2 note index (INDEX.md) to understand preferences, active priorities, and locate relevant topic notes.",
      inputSchema: {},
    },
    async () => {
      const overview = await readLoomOverview(loomDir);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                dir: overview.dir,
                summary: overview.summary.content,
                summaryRevision: overview.summary.revision,
                index: overview.index.content,
                notesCount: overview.notes.length,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "veloom_loom_search",
    {
      title: "Search 脉络 L1 Topic Notes",
      description:
        "Search the user's 脉络 (Context Loom) L1 topic notes (notes/*.md) by keyword to locate 1-3 specific notes relevant to the current task.",
      inputSchema: {
        query: z.string().describe("Keywords or topic to search across notes"),
        limit: z.number().int().min(1).max(15).optional().describe("Max hits to return (default 6)"),
      },
    },
    async ({ query, limit }) => {
      const hits = await searchLoomNotes(loomDir, query, limit ?? 6);
      return {
        content: [{ type: "text", text: JSON.stringify({ query, hits }, null, 2) }],
      };
    }
  );

  server.registerTool(
    "veloom_loom_read_note",
    {
      title: "Read a 脉络 L1 Topic Note",
      description: "Read a 脉络 L1 note and its revision before replacing the full Markdown (e.g. notes/work-preferences.md).",
      inputSchema: {
        relativePath: z.string().describe("Relative path such as notes/work-preferences.md or note slug"),
      },
    },
    async ({ relativePath }) => {
      const target = relativePath.startsWith("notes/")
        ? relativePath
        : `notes/${relativePath.replace(/\.md$/i, "")}.md`;
      const result = await readLoomFile(loomDir, target);
      return {
        content: [{ type: "text", text: JSON.stringify({ content: result.content, revision: result.revision }) }],
      };
    }
  );

  if (loomWrites) {
    server.registerTool(
      "veloom_loom_upsert_note",
      {
        title: "Add facts to a 脉络 L1 Topic Note",
        description:
          "Append new facts to an existing topic by default; existing text and tags are preserved. Use create for a new title, or replace with the revision returned by veloom_loom_read_note for a full rewrite. INDEX.md is refreshed automatically.",
        inputSchema: {
          title: z.string().describe("Clear topic title"),
          slug: z.string().optional().describe("Optional stable filename slug without .md"),
          tags: z.array(z.string()).optional().describe("Topic tags"),
          summary: z.string().optional().describe("Concise one-line summary for INDEX.md"),
          content: z.string().describe("New Markdown facts for append, or the complete Markdown for replace"),
          mode: z.enum(["append", "create", "replace"]).optional(),
          expectedRevision: z.string().optional().describe("Revision returned by read_note; required for replace"),
        },
      },
      async (input) => {
        const note = await upsertLoomNote(loomDir, input);
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, note }, null, 2) }],
        };
      }
    );

    server.registerTool(
      "veloom_loom_update_summary",
      {
        title: "Update 脉络 L3 Summary",
        description:
          "Update the user's L3 SUMMARY.md (keep concise within 1-2 pages: core priorities, principles, decision preferences, communication style).",
        inputSchema: {
          content: z.string().describe("Full updated Markdown content for SUMMARY.md"),
          expectedRevision: z.string().describe("summaryRevision returned by veloom_loom_read_summary"),
        },
      },
      async ({ content, expectedRevision }) => {
        const path = await updateLoomSummary(loomDir, content, expectedRevision);
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, path }, null, 2) }],
        };
      }
    );
  }
}

const cleanupKernel = () => {
  if (!activeLoomKernel) return;
  const k = activeLoomKernel;
  activeLoomKernel = null;
  try {
    k.close();
  } catch {
    // ignore close error on shutdown
  }
};
process.stdin.once("end", cleanupKernel);
process.once("SIGTERM", () => {
  cleanupKernel();
  process.exit(0);
});
process.once("SIGINT", () => {
  cleanupKernel();
  process.exit(0);
});

const transport = new StdioServerTransport();
await server.connect(transport);
