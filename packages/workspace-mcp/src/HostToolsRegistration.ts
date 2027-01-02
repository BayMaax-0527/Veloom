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
import { DOCUMENT_CONVERT_TARGET_FORMATS } from "@veloom/shared/OfficeEditTypes.js";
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
          sheet: z.union([z.string(), z.number()]).optional().describe("Worksheet name or 1-based number"),
          range: z.string().optional().describe("A1 cell range such as B2:G18"),
          chart: z.union([z.string(), z.number()]).optional().describe("Chart name or number"),
        },
      },
      forward("veloom_document_render")
    );
  }

  if (enabledCaps.has("office_convert")) {
    server.registerTool(
      "veloom_document_convert",
      {
        title: "Convert Office Document Format",
        description:
          "Convert an Office document inside the project (pdf, docx, xlsx, pptx, html, txt, odt, ods, odp, csv) using LibreOffice when installed.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          path: z.string().describe("Source file path inside the project"),
          targetFormat: z.enum(DOCUMENT_CONVERT_TARGET_FORMATS).describe("Target format"),
          outputPath: z.string().optional().describe("Optional output path inside the project"),
        },
      },
      forward("veloom_document_convert")
    );

    server.registerTool(
      "veloom_document_recalculate",
      {
        title: "Recalculate Spreadsheet Formulas",
        description:
          "Recalculate formulas and refresh cached cell values in an Excel/ODS workbook inside the project.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          path: z.string().describe("Workbook path (.xlsx/.xls/.ods) inside the project"),
        },
      },
      forward("veloom_document_recalculate")
    );
  }

  if (enabledCaps.has("git_inspect")) {
    server.registerTool(
      "veloom_git_inspect",
      {
        title: "Inspect Project Git Status and Diff",
        description: "Read-only inspection of the current project's Git status, log, diff, show, or blame.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          action: z.enum(["status", "diff", "log"]).default("status"),
          path: z.string().optional(),
          staged: z.boolean().optional(),
          maxEntries: z.number().optional(),
        },
      },
      forward("veloom_git_inspect")
    );
  }

  if (enabledCaps.has("audio_transcribe")) {
    server.registerTool(
      "veloom_transcribe_audio",
      {
        title: "Transcribe Audio or Video File",
        description:
          "Transcribe an authorized local audio/video file inside the project into timestamped text.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          path: z.string().describe("Project-relative or authorized path to an audio/video file"),
          language: z.string().optional().describe("Optional BCP-47 language hint (e.g. zh, en, auto)"),
        },
      },
      forward("veloom_transcribe_audio")
    );
  }

  if (enabledCaps.has("workbench_focus")) {
    server.registerTool(
      "veloom_open_workbench_view",
      {
        title: "Open or Focus Right Workbench View",
        description:
          "Open or focus Veloom's right workbench pane on an existing project file preview/editor tab or on Changes Review (Pending Drafts / Git Changes). Purely read-only UI navigation; never writes files or auto-accepts drafts.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          view: z.enum(["file", "changes_drafts", "changes_git"]),
          path: z.string().optional().describe("Project file path (required for view='file')"),
          draftId: z.string().max(128).optional().describe("Optional draftId to highlight"),
          anchor: z
            .string()
            .max(256)
            .optional()
            .describe("Optional anchor (e.g. sheet=表&cell=G2, block=86)"),
        },
      },
      forward("veloom_open_workbench_view")
    );
  }

  if (enabledCaps.has("mail_calendar")) {
    server.registerTool(
      "veloom_mail_list_accounts",
      {
        title: "List Built-in Email Accounts",
        description:
          "List enabled Veloom built-in email accounts and read/send capabilities without exposing secrets.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {},
      },
      forward("veloom_mail_list_accounts")
    );
    server.registerTool(
      "veloom_mail_search",
      {
        title: "Search Built-in Email",
        description:
          "Read-only search over inbox or sent messages in an enabled Veloom email account (never marks read).",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          account: z.string().optional(),
          folder: z.enum(["inbox", "sent"]).optional(),
          query: z.string().optional(),
          sender: z.string().optional(),
          days: z.number().optional(),
          limit: z.number().optional(),
        },
      },
      forward("veloom_mail_search")
    );
    server.registerTool(
      "veloom_mail_read",
      {
        title: "Read Built-in Email Message",
        description:
          "Read-only fetch of a single email message body and headers by objectId (never marks read).",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          account: z.string().optional(),
          folder: z.enum(["inbox", "sent"]).optional(),
          objectId: z
            .string()
            .min(1)
            .describe(
              "Exact objectId from veloom_mail_search. Includes account and folder. For legacy UIDs specify both."
            ),
        },
      },
      forward("veloom_mail_read")
    );
    server.registerTool(
      "veloom_calendar_list_sources",
      {
        title: "List Built-in Calendar Sources",
        description: "List enabled Veloom built-in calendar sources and writable status.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {},
      },
      forward("veloom_calendar_list_sources")
    );
    server.registerTool(
      "veloom_calendar_list_events",
      {
        title: "List Built-in Calendar Events",
        description: "Read-only query of upcoming and recent events across enabled Veloom calendar sources.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          calendar: z.string().optional(),
          daysAhead: z.number().optional(),
          daysBack: z.number().optional(),
          query: z.string().optional(),
          limit: z.number().optional(),
        },
      },
      forward("veloom_calendar_list_events")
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

  if (enabledCaps.has("plan_exit")) {
    server.registerTool(
      "veloom_exit_plan_mode",
      {
        title: "Submit Plan for Approval and Exit Plan Mode",
        description:
          "Available only while plan mode is active. Submit your Markdown plan starting with a `#` heading for user review and wait for approval, revision feedback, or dismissal. Approval exits plan mode.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          plan: z.string().min(1).describe("Complete Markdown plan starting with a `#` heading"),
          summary: z.string().optional().describe("Optional one-line summary of the plan"),
        },
      },
      forward("veloom_exit_plan_mode")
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
      "veloom_create_goal",
      {
        title: "Create Current Session Continuous Goal",
        description:
          taskScope +
          "Create and arm a continuous multi-round goal for the current session when the user asks for autonomous multi-round execution toward an objective.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          objective: z.string().min(1).describe("Clear, verifiable goal objective"),
          maxRounds: z
            .number()
            .optional()
            .describe("Optional maximum autonomous continuation rounds (1..50, default 10)"),
        },
      },
      forward("veloom_create_goal")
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

  if (enabledCaps.has("todo")) {
    server.registerTool(
      "veloom_todo_write",
      {
        title: "Replace Current Session Todo Checklist",
        description:
          "Replace the current session todo checklist with the complete up-to-date array of items (pending, in_progress, completed, cancelled).",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          todos: z.array(
            z.object({
              id: z.string().optional(),
              content: z.string().min(1),
              status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
            })
          ),
        },
      },
      forward("veloom_todo_write")
    );
  }

  if (enabledCaps.has("browser")) {
    server.registerTool(
      "veloom_browser_navigate",
      {
        title: "Open URL in Built-in Right-Pane Browser",
        description:
          "Open an http:// or https:// URL in Veloom's built-in right-pane browser (defaults to a fresh tab on first use).",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          url: z.string().min(1).describe("Target http:// or https:// URL"),
          newTab: z.boolean().optional().describe("Force opening a fresh browser tab"),
        },
      },
      forward("veloom_browser_navigate")
    );
    server.registerTool(
      "veloom_browser_snapshot",
      {
        title: "Capture Built-in Browser Interactive Snapshot",
        description:
          "Capture a numbered interactive accessibility snapshot ([e1], [e2], ...) of the active right-pane browser tab.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          maxElements: z.number().optional().describe("Maximum interactive elements to return (default 120)"),
        },
      },
      forward("veloom_browser_snapshot")
    );
    server.registerTool(
      "veloom_browser_act",
      {
        title: "Act on Built-in Browser Element",
        description:
          "Perform a controlled DOM action ('click', 'fill', or 'select') on an element reference ([eN]) from veloom_browser_snapshot.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          action: z.enum(["click", "fill", "select"]),
          ref: z.string().min(1).describe("Element ref from snapshot, e.g. 'e12'"),
          value: z.string().optional().describe("Text to type or option value/label"),
          intent: z.string().optional().describe("Short description of the intended action"),
        },
      },
      forward("veloom_browser_act")
    );
    server.registerTool(
      "veloom_browser_scroll_wait",
      {
        title: "Scroll or Wait in Built-in Browser",
        description: "Scroll the active right-pane browser tab up/down and/or wait for text or milliseconds.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          direction: z.enum(["down", "up"]).optional(),
          amount: z.number().optional().describe("Scroll distance in pixels (default 600)"),
          waitForText: z.string().optional(),
          waitMs: z.number().optional().describe("Milliseconds to wait (max 10000)"),
        },
      },
      forward("veloom_browser_scroll_wait")
    );
    server.registerTool(
      "veloom_browser_extract",
      {
        title: "Extract Built-in Browser Content",
        description: "Extract readable 'text', HTML 'tables', or 'console' diagnostics from the active tab.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          mode: z.enum(["text", "tables", "console"]),
        },
      },
      forward("veloom_browser_extract")
    );
    server.registerTool(
      "veloom_browser_screenshot",
      {
        title: "Capture Built-in Browser Viewport Screenshot",
        description: "Capture a PNG screenshot of the visible viewport in the active right-pane browser tab.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {},
      },
      forward("veloom_browser_screenshot")
    );
    server.registerTool(
      "veloom_browser_request_human",
      {
        title: "Request Human Takeover in Built-in Browser",
        description:
          "Pause browser automation and invite the user to act directly in the right-pane browser (login, 2FA, CAPTCHA, or payment).",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          reason: z.string().min(1).describe("Clear explanation of what the user needs to complete"),
        },
      },
      forward("veloom_browser_request_human")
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
