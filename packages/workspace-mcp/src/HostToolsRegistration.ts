import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  loomiSettingsToolDescriptor,
  loomiSettingsToolInputSchema,
  loomSearchInputSchema,
  loomSearchToolDescriptor,
  loomTools,
  presentToolDescriptor,
  presentToolWireSchema,
  serializeLoomSearchInputToCanonicalQuery,
} from "@veloom/shared/LoomTools.js";
import { personalSkillToolInput, personalSkillUpdateHint } from "@veloom/shared/PersonalSkillSchemas.js";
import { SKILL_SHARD_NAME } from "@veloom/shared/PersonalSkillShards.js";
import { z } from "zod";
import {
  type HOST_WORKSPACE_TOOL_NAMES,
  type HostWorkspaceToolResult,
  invokeDesktopWorkspaceTool,
  queryDesktopLoom,
} from "./OfficeWriteApproval.js";

export interface RegisterLoomWorkspaceToolsOptions {
  server: McpServer;
  approvalEndpoint: string;
  loomMode: "read" | "chat";
  assertNoBranchRestriction: () => Promise<void>;
}

export interface RegisterHostWorkspaceToolsOptions {
  server: McpServer;
  approvalEndpoint: string;
  enabledCaps: ReadonlySet<string>;
  assertNoBranchRestriction: () => Promise<void>;
}

function formatHostToolResult(res: HostWorkspaceToolResult): CallToolResult {
  const content: CallToolResult["content"] = [{ type: "text", text: res.outputText }];
  for (const image of res.images ?? []) {
    const label =
      image.label ?? [image.sourceId, image.page && "page " + image.page].filter(Boolean).join(" ");
    if (label) content.push({ type: "text", text: label });
    content.push({ type: "image", mimeType: image.mimeType, data: image.dataBase64 });
  }
  return { content, ...(res.isError ? { isError: true } : {}) };
}

export function parseEnabledHostToolCaps(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw?.trim()) return out;
  for (const token of raw.split(",")) {
    const trimmed = token.trim().toLowerCase();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

export function registerLoomWorkspaceTools(options: RegisterLoomWorkspaceToolsOptions): void {
  const { server, approvalEndpoint, loomMode, assertNoBranchRestriction } = options;

  server.registerTool(
    "veloom_loom_search",
    {
      title: "Search Authorized Loom Memory and Deliverables",
      description: loomSearchToolDescriptor.description,
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: loomSearchInputSchema.shape,
    },
    async (input) => {
      await assertNoBranchRestriction();
      const canonicalQuery = serializeLoomSearchInputToCanonicalQuery(input);
      if (canonicalQuery.length > 500) {
        return formatHostToolResult({
          isError: true,
          outputText: "查询条件序列化后超出 500 字符上限，请精简检索条件",
        });
      }
      return {
        content: [
          {
            type: "text" as const,
            text: await queryDesktopLoom(approvalEndpoint, "veloom_loom_search", canonicalQuery),
          },
        ],
      };
    }
  );

  for (const t of loomTools) {
    if (t.name === "veloom_loom_search") continue;
    if (loomMode === "read" && t.name === "veloom_loom_watch") continue;
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: { query: z.string().max(500).default("") } },
      async ({ query }) => {
        await assertNoBranchRestriction();
        return {
          content: [{ type: "text" as const, text: await queryDesktopLoom(approvalEndpoint, t.name, query) }],
        };
      }
    );
  }
}

export function registerHostWorkspaceTools(options: RegisterHostWorkspaceToolsOptions): void {
  const { server, approvalEndpoint, enabledCaps, assertNoBranchRestriction } = options;

  const forward =
    (name: (typeof HOST_WORKSPACE_TOOL_NAMES)[number]) =>
    async (input: Record<string, unknown>, extra: { signal: AbortSignal }) => {
      await assertNoBranchRestriction();
      return formatHostToolResult(
        await invokeDesktopWorkspaceTool(approvalEndpoint, name, input, { signal: extra.signal })
      );
    };

  if (enabledCaps.has("project_glob")) {
    server.registerTool(
      "glob_project_files",
      {
        title: "Find Project Files",
        description:
          "Find files within the current project, including nested folders. Use **/* to list all files or patterns such as *.xlsx. Results are project-relative and exclude protected and ignored files.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          pattern: z.string().default("**/*"),
          subdir: z.string().optional(),
          maxResults: z.number().optional(),
          includeHidden: z.boolean().optional(),
        },
      },
      forward("glob_project_files")
    );
  }

  if (enabledCaps.has("skill")) {
    server.registerTool(
      "veloom_read_skill",
      {
        title: "Read Enabled Veloom Skill Instructions",
        description:
          "Read the selected parameter reference table or an enabled Veloom skill by name. Omit shard for the main document and index, or request one named shard from the index.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          name: z
            .string()
            .min(1)
            .describe(
              "Name of the selected reference table or enabled skill (e.g. veloom-intelligent-ui, veloom-charts)"
            ),
          shard: z.string().regex(SKILL_SHARD_NAME).optional().describe("Shard ID without .md"),
        },
      },
      async (input, extra) => {
        const res = await invokeDesktopWorkspaceTool(approvalEndpoint, "veloom_read_skill", input, {
          signal: extra.signal,
        });
        return formatHostToolResult(res);
      }
    );
  }

  if (enabledCaps.has("skill_save")) {
    server.registerTool(
      "veloom_save_personal_skill",
      {
        title: "Review and Save a Parameter Reference Table or Personal Skill",
        description: [
          "The replication method is built in. For /replicate create one work item (kind=replication) with core logic in referenceMarkdown and adjustable baselines in parametersMarkdown. For /replay update only the requested part. Remove credentials and local home paths.",
          "Use rehearse={} for an independent clean run before review on /replicate.",
          "For create provide name, description and both Markdown fields (up to 64 KiB for logic and 48 KiB for parameters). For user-requested ordinary personal skills use stepsMarkdown instead. Each shard can contain up to 48 KiB. The 24 shards include parametersMarkdown, leaving 23 additional shards for a new reference.",
          personalSkillUpdateHint,
          "Keep each call under 512 KiB including JSON. Use stageOnly=true for intermediate batches. Omit it on the final call for one editable review of the whole draft.",
        ].join(" "),
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: personalSkillToolInput.shape,
      },
      forward("veloom_save_personal_skill")
    );
  }

  const taskScope = enabledCaps.has("loomi_present")
    ? "Only during an active /replicate or /replay task. "
    : "";
  if (enabledCaps.has("python")) {
    server.registerTool(
      "veloom_run_python",
      {
        title: "Run Portable Python",
        description:
          taskScope +
          "Run Python in Veloom's isolated offline environment with DuckDB, openpyxl, xlrd, pandas, python-docx and python-pptx. Provide inline code or a scriptPath. Use os.environ['VELOOM_SCRATCH_DIR'] for task intermediates across calls. Save deliverables in the workspace. If a jobId is returned, wait with veloom_job_output. Package installation requires separate approval.",
        annotations: { readOnlyHint: false, destructiveHint: true },
        inputSchema: {
          action: z.enum(["run", "install_packages"]).optional().describe("Defaults to run"),
          code: z.string().optional().describe("Inline Python 3 script"),
          scriptPath: z.string().optional().describe("Existing script relative to the project root"),
          args: z.array(z.string()).optional().describe("Arguments passed to the script"),
          packages: z.array(z.string()).optional().describe("PyPI package names for install_packages"),
          label: z.string().optional().describe("Short job label"),
          timeoutMs: z
            .number()
            .optional()
            .describe("Execution timeout in milliseconds (default 60000, max 300000)"),
        },
      },
      forward("veloom_run_python")
    );
  }

  if (enabledCaps.has("jobs")) {
    server.registerTool(
      "veloom_job_list",
      {
        title: "List Session Jobs",
        description: taskScope + "List this session's background jobs, their IDs, statuses and output sizes.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {},
      },
      forward("veloom_job_list")
    );
  }
  if (enabledCaps.has("jobs") || enabledCaps.has("job_output")) {
    server.registerTool(
      "veloom_job_output",
      {
        title: "Read Session Job Output",
        description:
          taskScope +
          "Read output from a background job in this session. Omit offset to continue from the previous read. Use wait=true for new output or completion before consuming generated files.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          jobId: z.string().min(1),
          offset: z.number().int().nonnegative().optional().describe("Zero-based byte offset"),
          maxBytes: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum bytes to return (default 32768)"),
          wait: z.boolean().optional(),
          timeoutSec: z.number().optional().describe("Wait timeout in seconds (1..60, default 15)"),
        },
      },
      forward("veloom_job_output")
    );
  }
  if (enabledCaps.has("jobs")) {
    server.registerTool(
      "veloom_job_kill",
      {
        title: "Stop a Session Job",
        description:
          taskScope + "Stop a running background job and its process group in the current session.",
        annotations: { readOnlyHint: false, destructiveHint: true },
        inputSchema: { jobId: z.string().min(1) },
      },
      forward("veloom_job_kill")
    );
  }

  if (enabledCaps.has("pdf_read")) {
    server.registerTool(
      "veloom_read_pdf",
      {
        title: "Read PDF Text, Bookmarks, Forms & OCR Fallback",
        description:
          "Read a local PDF file natively via Veloom host (zero Python dependency): returns page count, metadata, outline bookmarks, AcroForm interactive form fields, existing review annotations, and structured per-page text with automatic scanned-PDF OCR fallback.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          path: z
            .string()
            .min(1)
            .describe("Path to the PDF file (relative to project root or authorized local path)."),
          startPage: z
            .number()
            .int()
            .optional()
            .describe("Optional 1-based first page to extract (default 1)."),
          endPage: z
            .number()
            .int()
            .optional()
            .describe("Optional 1-based last page to extract (default up to 20 pages from startPage)."),
          includeFields: z
            .boolean()
            .optional()
            .describe("Whether to inspect and return AcroForm fields (default true)."),
          includeOutline: z
            .boolean()
            .optional()
            .describe("Whether to inspect and return PDF outline bookmarks (default true)."),
        },
      },
      async (input, extra) => {
        await assertNoBranchRestriction();
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_read_pdf",
          input as Record<string, unknown>,
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
    );
  }

  if (enabledCaps.has("pdf_edit")) {
    server.registerTool(
      "veloom_edit_pdf",
      {
        title: "Edit or Generate PDF Natively",
        description:
          "Edit or generate a PDF natively via Veloom host using pdf-lib (zero Python dependency). Defaults to saving a new file; overwriting an existing file requires user confirmation and moves the previous file to system Trash. Actions: merge, split, extract_pages, reorder_rotate_delete, watermark_header_footer, fill_form, annotate.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          action: z
            .enum([
              "merge",
              "split",
              "extract_pages",
              "reorder_rotate_delete",
              "watermark_header_footer",
              "fill_form",
              "annotate",
            ])
            .describe("PDF operation to perform."),
          path: z.string().optional().describe("Source PDF path (required for all actions except merge)."),
          paths: z
            .array(z.string())
            .optional()
            .describe("Ordered list of source PDF paths (required for action='merge')."),
          outputPath: z
            .string()
            .optional()
            .describe("Optional target PDF path inside the project (defaults to a new sibling filename)."),
          expectedRevision: z
            .string()
            .optional()
            .describe(
              "Optional SHA-256 revision returned by veloom_read_pdf for optimistic concurrency checking."
            ),
          pages: z
            .union([z.string(), z.array(z.number()), z.number()])
            .optional()
            .describe(
              "1-based pages for split/extract_pages (string like '1-3,5' or array of page numbers)."
            ),
          order: z
            .array(z.number().int())
            .optional()
            .describe("1-based new page order for reorder_rotate_delete."),
          deletePages: z
            .array(z.number().int())
            .optional()
            .describe("1-based page numbers to delete for reorder_rotate_delete."),
          rotations: z
            .record(z.string(), z.number())
            .optional()
            .describe("Map of 1-based page number string to clockwise degrees (90, 180, 270)."),
          watermark: z.string().optional().describe("Diagonal watermark text for watermark_header_footer."),
          header: z.string().optional().describe("Top header text for watermark_header_footer."),
          footer: z.string().optional().describe("Bottom footer text for watermark_header_footer."),
          pageNumbers: z
            .boolean()
            .optional()
            .describe("Append 'page / total' numbering in footer for watermark_header_footer."),
          opacity: z.number().optional().describe("Watermark opacity between 0.05 and 0.8 (default 0.22)."),
          fields: z
            .record(z.string(), z.unknown())
            .optional()
            .describe("Map of AcroForm field name to value (string, boolean, or string[]) for fill_form."),
          flatten: z
            .boolean()
            .optional()
            .describe("Whether to flatten AcroForm fields after fill_form (default false)."),
          annotations: z
            .array(
              z.object({
                page: z.number().int().describe("1-based page number."),
                kind: z.enum(["highlight", "underline", "strikeout", "note"]).optional(),
                color: z.enum(["yellow", "green", "red", "blue"]).optional(),
                quote: z.string().optional(),
                note: z.string().optional(),
                rect: z.array(z.number()).optional(),
                author: z.string().optional(),
              })
            )
            .optional()
            .describe("Annotations to add for action='annotate'."),
        },
      },
      async (input, extra) => {
        await assertNoBranchRestriction();
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_edit_pdf",
          input as Record<string, unknown>,
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
    );
  }

  if (enabledCaps.has("present_files")) {
    server.registerTool(
      "veloom_present_files",
      {
        title: "Present Deliverable Files as Cards",
        description:
          "Declare 1 to 8 finalized regular files inside the project workspace (reports, Office docs, PDFs, charts, mindmaps, scripts) as interactive user deliverable cards in the Veloom chat UI.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          files: z
            .array(
              z.object({
                path: z
                  .string()
                  .min(1)
                  .describe("Relative or absolute path to an existing regular file inside the project"),
                description: z.string().optional().describe("Brief description of the deliverable"),
              })
            )
            .min(1)
            .max(8)
            .describe("Finalized project files to present to the user (1..8 items)"),
        },
      },
      async (input, extra) => {
        await assertNoBranchRestriction();
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_present_files",
          input as Record<string, unknown>,
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
    );
  }

  if (enabledCaps.has("document_render")) {
    server.registerTool(
      "veloom_document_render",
      {
        title: "Render Document Pages and Spreadsheet Views",
        description:
          "Inspect actual PNG snapshots of authorized Office documents and PDFs, including current task drafts. For /replicate or /replay, Word and PowerPoint default to the first three pages and larger requests are batched. Select a worksheet, range or chart for Excel.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          path: z.string().describe("Workspace path, current draft or authorized reference file"),
          pages: z
            .union([z.array(z.number()), z.string(), z.number()])
            .optional()
            .describe("1-based pages, e.g. [1, 5] or '1-5'"),
          dpi: z.number().optional().describe("Image resolution in dots per inch"),
          sheet: z.string().optional().describe("Worksheet name"),
          range: z.string().optional().describe("A1 cell range such as B2:G18"),
          chart: z.union([z.string(), z.number()]).optional().describe("Chart name or number"),
        },
      },
      forward("veloom_document_render")
    );
  }

  if (enabledCaps.has("ask_user")) {
    server.registerTool(
      "veloom_ask_user",
      {
        title: "Ask the User",
        description:
          taskScope +
          "Ask for a decision, combining related unresolved questions into one request. Use blocking only if no further work is possible. A skipped question is not approval.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          question: z.string().describe("Self-contained question or set of questions"),
          header: z.string().optional(),
          options: z.array(z.object({ label: z.string(), description: z.string().optional() })).optional(),
          multiSelect: z.boolean().optional(),
          allowCustom: z.boolean().optional(),
          mode: z.enum(["blocking", "timed"]).optional(),
          timeoutSec: z.number().optional().describe("Timed wait in seconds (default 120), -1 for blocking"),
        },
      },
      forward("veloom_ask_user")
    );
  }

  if (enabledCaps.has("goal")) {
    server.registerTool(
      "veloom_get_goal",
      {
        title: "Inspect Current Session Goal",
        description:
          taskScope +
          "Inspect the current session's continuous goal state, including objective, status, activation, revision, roundCount/maxRounds, and progress summary.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {},
      },
      forward("veloom_get_goal")
    );

    server.registerTool(
      "veloom_update_goal",
      {
        title: "Update Current Session Goal",
        description:
          taskScope +
          "Update the current session's continuous goal using compare-and-swap expectedRevision. Use waiting_user to stop immediately for a user answer; resume with active only when the reply resolves the question. Marking status='blocked' requires two consecutive blocked checks before pausing execution.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          expectedRevision: z.number().describe("Current goal revision for CAS safety"),
          resumeRunId: z
            .string()
            .optional()
            .describe(
              "Select the offered waiting run only for a continuation. Use with expectedRevision alone, before file work."
            ),
          status: z.enum(["active", "paused", "waiting_user", "blocked", "complete"]).optional(),
          objective: z.string().optional(),
          progressSummary: z.string().optional().describe("Concise summary of verified progress so far"),
          blockedReason: z.string().optional().describe("Reason when reporting a blocker"),
        },
      },
      forward("veloom_update_goal")
    );
  }

  if (enabledCaps.has("loomi_present")) {
    server.registerTool(
      "veloom_present",
      {
        title: "Stage Loomi Deliverable and State Updates",
        description: presentToolDescriptor.description,
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: presentToolWireSchema.shape,
      },
      async (input, extra) => {
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_present",
          input as Record<string, unknown>,
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
    );
  }

  if (enabledCaps.has("loomi_settings")) {
    server.registerTool(
      "veloom_loomi_settings",
      {
        title: "Inspect or Update Loomi Settings",
        description: loomiSettingsToolDescriptor.description,
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: loomiSettingsToolInputSchema.shape,
      },
      async (input, extra) => {
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_loomi_settings",
          input as Record<string, unknown>,
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
    );
  }
}
