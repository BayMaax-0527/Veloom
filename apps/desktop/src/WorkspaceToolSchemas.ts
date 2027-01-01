import type { ApiToolDefinition } from "@veloom/acp-gateway";
import { EXTRA_WORKSPACE_TOOLS } from "./WorkspaceToolsExtra.js";

export const BASE_WORKSPACE_TOOLS: readonly ApiToolDefinition[] = [
  {
    name: "list_project_files",
    kind: "search",
    description: "List files in the current local Veloom project workspace (or a subdirectory).",
    inputSchema: {
      type: "object",
      properties: {
        subdir: { type: "string", description: "Optional relative subdirectory path" },
      },
    },
  },
  {
    name: "read_project_file",
    kind: "read",
    description:
      "Read UTF-8 text content of a file inside the current project directory or a user-attached local file. Prefer startLine/endLine for large files to receive 1-based line-numbered slices.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative project path or absolute path of a user-attached local file",
        },
        startLine: {
          type: "number",
          description: "Optional 1-based start line (inclusive). Enables line-numbered slicing.",
        },
        endLine: {
          type: "number",
          description: "Optional 1-based end line (inclusive). Defaults to up to 400 lines / 32000 chars.",
        },
        lineNumbers: {
          type: "boolean",
          description: "When true, prefix each returned line with its 1-based line number.",
        },
        includeRevision: {
          type: "boolean",
          description: "When true, append the current file SHA-256 revision tag for conflict-checked edits.",
        },
        offset: {
          type: "number",
          description: "Optional 0-based character offset for reading subsequent sections of long files",
        },
        maxChars: {
          type: "number",
          description: "Choose the range length in characters (defaults to 32000 when omitted)",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "write_project_file",
    kind: "edit",
    description:
      "Create or overwrite a UTF-8 text file inside the current project directory (requires user confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path inside the project" },
        content: { type: "string", description: "Full UTF-8 file content to write" },
        expectedRevision: {
          type: "string",
          description:
            "Optional expected SHA-256 revision from a prior read to prevent clobbering concurrent edits",
        },
      },
      required: ["path", "content"],
    },
  },
  ...EXTRA_WORKSPACE_TOOLS.map((tool) =>
    tool.name === "edit_project_file" &&
    tool.inputSchema &&
    typeof tool.inputSchema === "object" &&
    "properties" in tool.inputSchema
      ? {
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            properties: {
              ...(tool.inputSchema.properties as Record<string, unknown>),
              expectedRevision: {
                type: "string",
                description:
                  "Optional expected SHA-256 revision from a prior read to prevent clobbering concurrent edits",
              },
            },
          },
        }
      : tool
  ),
  {
    name: "veloom_generate_docx",
    kind: "edit",
    description:
      "Generate a formatted Word (.docx) deliverable inside the current project with cover page, optional table of contents, headings, tables, and callout boxes. Pass either structured `sections` or rich `markdown`.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Output relative path inside the project (default under 待整理文件/, e.g. 待整理文件/Q2-方案.docx)",
        },
        title: { type: "string", description: "Document title" },
        subtitle: { type: "string", description: "Optional subtitle" },
        author: { type: "string", description: "Optional author or team name" },
        includeCover: { type: "boolean", description: "Include a cover header block (default true)" },
        includeToc: { type: "boolean", description: "Include a table of contents (default false)" },
        markdown: {
          type: "string",
          description: "Markdown body (including ```veloom-chart blocks) to convert into Word sections",
        },
        sections: {
          type: "array",
          description: "Optional structured sections array (overrides markdown when provided)",
          items: {
            type: "object",
            properties: {
              heading: { type: "string" },
              level: { type: "number" },
              paragraphs: { type: "array", items: { type: "string" } },
              bullets: { type: "array", items: { type: "string" } },
              callout: { type: "string" },
              chart: { type: "object", description: "Optional Airy Modern chart block (2x PNG)" },
              table: {
                type: "object",
                properties: {
                  headers: { type: "array", items: { type: "string" } },
                  rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                },
              },
            },
          },
        },
      },
      required: ["path", "title"],
    },
  },
  {
    name: "veloom_generate_xlsx",
    kind: "edit",
    description:
      "Generate a multi-sheet Excel (.xlsx) workbook inside the current project with styled headers, freeze panes, auto-filters, and real Excel formulas (cells starting with '=' or { formula }).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Output relative path inside the project (default under 待整理文件/, e.g. 待整理文件/预算对比.xlsx)",
        },
        title: { type: "string", description: "Optional workbook title" },
        creator: { type: "string", description: "Optional author/creator name" },
        sheets: {
          type: "array",
          description: "Workbook sheets (at least one)",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Sheet tab name" },
              headers: { type: "array", items: { type: "string" } },
              rows: {
                type: "array",
                description:
                  "Use JSON numbers for amounts and quantities, strings for text and exact identifiers such as 001. Never stringify numbers used for calculations.",
                items: {
                  type: "array",
                  items: {
                    anyOf: [
                      { type: "number" },
                      { type: "string" },
                      { type: "boolean" },
                      { type: "null" },
                      {
                        type: "object",
                        properties: {
                          formula: { type: "string" },
                          result: { anyOf: [{ type: "number" }, { type: "string" }] },
                        },
                        required: ["formula"],
                      },
                    ],
                  },
                },
              },
              freezeHeader: { type: "boolean" },
              autoFilter: { type: "boolean" },
            },
            required: ["name", "rows"],
          },
        },
      },
      required: ["path", "sheets"],
    },
  },
  {
    name: "veloom_generate_pptx",
    kind: "edit",
    description:
      "Generate a 16:9 widescreen PowerPoint (.pptx) presentation deck inside the current project with title, bullets, two_column, table, chart, or summary layouts, 2x Retina charts, and optional speaker notes.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Output relative path inside the project (default under 待整理文件/, e.g. 待整理文件/周汇报.pptx)",
        },
        title: { type: "string", description: "Deck title" },
        subtitle: { type: "string", description: "Optional deck subtitle" },
        author: { type: "string", description: "Optional author name" },
        markdown: {
          type: "string",
          description:
            "Optional Markdown outline (including ```veloom-chart blocks) converted automatically into slides if slides array is omitted",
        },
        slides: {
          type: "array",
          description: "Structured slides array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              subtitle: { type: "string" },
              layout: {
                type: "string",
                enum: ["title", "bullets", "two_column", "table", "chart", "summary"],
              },
              bullets: { type: "array", items: { type: "string" } },
              leftBullets: { type: "array", items: { type: "string" } },
              rightBullets: { type: "array", items: { type: "string" } },
              chart: { type: "object", description: "Optional Airy Modern chart block (2x PNG)" },
              table: {
                type: "object",
                properties: {
                  headers: { type: "array", items: { type: "string" } },
                  rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                },
              },
              notes: { type: "string" },
            },
            required: ["title"],
          },
        },
      },
      required: ["path", "title"],
    },
  },
  {
    name: "veloom_run_command",
    kind: "execute",
    timeoutMs: 0,
    description:
      "Run a shell command inside the current project workspace directory (e.g. git, npm, ls, grep, python3). Supports optional `background: true` to start a tracked background job or foreground timeout auto-detach. Requires explicit user permission in interactive chats.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command line to execute inside the project directory",
        },
        cwd: { type: "string", description: "Optional relative subdirectory inside the project" },
        background: {
          type: "boolean",
          description: "Run immediately as a tracked background job and return its jobId (default false)",
        },
        timeoutSec: {
          type: "number",
          description: "Foreground timeout in seconds (1..300, default 30)",
        },
        autoDetachOnTimeout: {
          type: "boolean",
          description:
            "If foreground command exceeds timeoutSec, automatically detach it into a background job instead of killing it (default true)",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "veloom_get_canvas_selection",
    kind: "read",
    description:
      "Inspect the file, mindmap node, spreadsheet range, or document anchor currently opened by the user in Veloom's right workbench.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "veloom_propose_edit",
    kind: "edit",
    description:
      "Submit a non-destructive edit draft for the user's open document so the user can review the inline diff and accept or reject.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Relative file path or target ID" },
        filePath: { type: "string", description: "Absolute or relative file path" },
        originalText: { type: "string", description: "Original text snippet to replace" },
        replacement: { type: "string", description: "Proposed replacement text" },
        rationale: { type: "string", description: "Brief explanation of the change" },
      },
      required: ["targetId", "replacement"],
    },
  },
  {
    name: "veloom_propose_mindmap_edit",
    kind: "edit",
    description:
      "Submit structured node/note/link/frame edit operations for the user's open MindMap (.vmap) so the user can selectively review and apply each change.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional .vmap path (defaults to active canvas)" },
        rationale: { type: "string", description: "Short summary of the MindMap update" },
        ops: {
          type: "array",
          description: "List of MindMap ops: add_node, update_node, delete_node, add_link, add_frame",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: ["add_node", "update_node", "delete_node", "add_link", "add_frame"],
              },
              parentId: { type: "string" },
              nodeId: { type: "string" },
              id: { type: "string" },
              label: { type: "string" },
              note: { type: "string" },
              url: { type: "string" },
              filePath: { type: "string" },
              from: { type: "string" },
              to: { type: "string" },
              name: { type: "string" },
              ids: { type: "array", items: { type: "string" } },
            },
            required: ["op"],
          },
        },
      },
      required: ["ops"],
    },
  },
];
