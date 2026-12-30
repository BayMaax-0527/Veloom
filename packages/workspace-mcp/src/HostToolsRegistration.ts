import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  loomSearchInputSchema,
  loomSearchToolDescriptor,
  loomiSettingsToolDescriptor,
  loomiSettingsToolInputSchema,
  loomTools,
  presentToolDescriptor,
  presentToolWireSchema,
  serializeLoomSearchInputToCanonicalQuery,
} from "@veloom/shared/LoomTools.js";
import { z } from "zod";
import { invokeDesktopWorkspaceTool, queryDesktopLoom } from "./OfficeWriteApproval.js";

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

function formatHostToolResult(res: { outputText: string; isError?: boolean }) {
  return {
    content: [{ type: "text" as const, text: res.outputText }],
    ...(res.isError ? { isError: true } : {}),
  };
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

  if (enabledCaps.has("skill")) {
    server.registerTool(
      "veloom_read_skill",
      {
        title: "Read Enabled Veloom Skill Instructions",
        description:
          "Read the full SKILL.md rules of an enabled Veloom skill by its catalog name from <veloom_active_skills> (works cleanly across sandbox boundaries without needing direct filesystem access outside the workspace).",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {
          name: z
            .string()
            .min(1)
            .describe("Catalog name of the enabled skill (e.g. veloom-intelligent-ui, veloom-charts)"),
        },
      },
      async ({ name }, extra) => {
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_read_skill",
          { name },
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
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

  if (enabledCaps.has("goal")) {
    server.registerTool(
      "veloom_get_goal",
      {
        title: "Inspect Current Session Goal",
        description:
          "Inspect the current session's continuous goal state, including objective, status, activation, revision, roundCount/maxRounds, and progress summary.",
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: {},
      },
      async (_input, extra) => {
        await assertNoBranchRestriction();
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_get_goal",
          {},
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
    );

    server.registerTool(
      "veloom_update_goal",
      {
        title: "Update Current Session Goal",
        description:
          "Update the current session's continuous goal using compare-and-swap expectedRevision. Note: marking status='blocked' requires two consecutive blocked checks before pausing execution.",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: {
          expectedRevision: z.number().describe("Current goal revision for CAS safety"),
          status: z.enum(["active", "paused", "blocked", "complete"]).optional(),
          objective: z.string().optional(),
          progressSummary: z.string().optional().describe("Concise summary of verified progress so far"),
          blockedReason: z.string().optional().describe("Reason when reporting a blocker"),
        },
      },
      async (input, extra) => {
        await assertNoBranchRestriction();
        const res = await invokeDesktopWorkspaceTool(
          approvalEndpoint,
          "veloom_update_goal",
          input as Record<string, unknown>,
          { signal: extra.signal }
        );
        return formatHostToolResult(res);
      }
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
