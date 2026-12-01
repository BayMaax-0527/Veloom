import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ensureLoomInitialized,
  readLoomFile,
  readLoomOverview,
  searchLoomNotes,
  updateLoomSummary,
  upsertLoomNote,
} from "../../context-loom/src/loom.js";

const stateFile = process.env.VELOOM_MCP_STATE_FILE || "";
const draftsFile = process.env.VELOOM_DRAFTS_FILE || "";
const canvasFile = process.env.VELOOM_CANVAS_STATE_FILE || "";
const workspaceName = process.env.VELOOM_WORKSPACE_NAME || "Veloom";
const loomDir = process.env.VELOOM_LOOM_DIR || "";

interface CanvasSnapshot {
  activeCanvas?: {
    filePath?: string;
    targetId?: string;
    title?: string;
    kind?: string;
    selectedText?: string;
    lineRange?: [number, number];
    mindmapNodeId?: string;
    mindmapNodePath?: string[];
    sheetRange?: string;
  } | null;
}

async function readActiveCanvas(): Promise<CanvasSnapshot | null> {
  if (!canvasFile) return null;
  try {
    const raw = await readFile(canvasFile, "utf8");
    return JSON.parse(raw) as CanvasSnapshot;
  } catch {
    return null;
  }
}

const server = new McpServer({
  name: "veloom-workspace",
  version: "0.3.0",
});

server.registerTool(
  "veloom_get_canvas_selection",
  {
    title: "Get Active Veloom Canvas Selection",
    description:
      "Read the currently opened document, mindmap, spreadsheet, or office file and the user's active anchor selection inside the Veloom desktop canvas.",
    inputSchema: {},
  },
  async () => {
    const snapshot = await readActiveCanvas();
    if (snapshot && snapshot.activeCanvas) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ workspace: workspaceName, ...snapshot }, null, 2),
          },
        ],
      };
    }

    const payload = {
      workspace: workspaceName,
      activeCanvas: {
        kind: "markdown",
        targetId: "doc-welcome-001",
        title: "Veloom 产品简介",
        anchor: {
          type: "paragraph",
          lineRange: [3, 3],
          selectedText: "Veloom 是一个用来聊天和看文档的软件。",
        },
      },
    };
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    };
  }
);

server.registerTool(
  "veloom_propose_edit",
  {
    title: "Propose Canvas Edit Draft",
    description:
      "Submit a non-destructive edit draft for the user's selected anchor or file in Veloom so the user can review the line diff and accept or reject.",
    inputSchema: {
      targetId: z.string().describe("Canvas target ID or relative file path from veloom_get_canvas_selection"),
      replacement: z.string().describe("Proposed replacement text for the selected anchor"),
      filePath: z.string().optional().describe("Absolute path of the file being edited (defaults to active canvas file)"),
      originalText: z.string().optional().describe("Original text to replace (defaults to currently selected text)"),
      rationale: z.string().optional().describe("Short explanation of the improvement"),
    },
  },
  async ({ targetId, replacement, filePath, originalText, rationale }) => {
    const snapshot = await readActiveCanvas();
    const active = snapshot?.activeCanvas;
    const resolvedFilePath = filePath || active?.filePath || "";
    const resolvedOriginal = originalText ?? active?.selectedText ?? "";

    const draft = {
      draftId: `draft-${Date.now()}`,
      targetId,
      filePath: resolvedFilePath,
      originalText: resolvedOriginal,
      replacement,
      rationale: rationale ?? "",
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    if (stateFile) {
      await mkdir(dirname(stateFile), { recursive: true });
      await writeFile(stateFile, JSON.stringify(draft, null, 2), "utf8");
    }

    if (draftsFile) {
      let existing: Array<Record<string, unknown>> = [];
      try {
        existing = JSON.parse(await readFile(draftsFile, "utf8")) as Array<Record<string, unknown>>;
        if (!Array.isArray(existing)) existing = [];
      } catch {
        existing = [];
      }
      existing.unshift(draft);
      await mkdir(dirname(draftsFile), { recursive: true });
      await writeFile(draftsFile, JSON.stringify(existing.slice(0, 50), null, 2), "utf8");
    }

    return {
      content: [{ type: "text", text: JSON.stringify({ ok: true, draft }, null, 2) }],
    };
  }
);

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

server.registerTool(
  "veloom_propose_mindmap_edit",
  {
    title: "Propose Structured MindMap Edit Draft",
    description:
      "Submit structured node/note/link/frame edit operations for the user's open MindMap (.mindmap.json) so the user can review and selectively merge each change in the canvas.",
    inputSchema: {
      filePath: z.string().optional().describe("Absolute path of the .mindmap.json file (defaults to active canvas)"),
      rationale: z.string().optional().describe("Short explanation of the proposed MindMap updates"),
      ops: z.array(mindMapOpSchema).min(1).describe("Ordered list of MindMap operations"),
    },
  },
  async ({ filePath, rationale, ops }) => {
    const snapshot = await readActiveCanvas();
    const active = snapshot?.activeCanvas;
    const resolvedFilePath = filePath || active?.filePath || "";

    const draft = {
      draftId: `draft-mm-${Date.now()}`,
      targetId: active?.targetId || resolvedFilePath || "mindmap",
      filePath: resolvedFilePath,
      kind: "mindmap",
      originalText: "",
      replacement: JSON.stringify({ ops }, null, 2),
      rationale: rationale ?? `建议对思维导图执行 ${ops.length} 项结构调整`,
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    if (stateFile) {
      await mkdir(dirname(stateFile), { recursive: true });
      await writeFile(stateFile, JSON.stringify(draft, null, 2), "utf8");
    }

    if (draftsFile) {
      let existing: Array<Record<string, unknown>> = [];
      try {
        existing = JSON.parse(await readFile(draftsFile, "utf8")) as Array<Record<string, unknown>>;
        if (!Array.isArray(existing)) existing = [];
      } catch {
        existing = [];
      }
      existing.unshift(draft);
      await mkdir(dirname(draftsFile), { recursive: true });
      await writeFile(draftsFile, JSON.stringify(existing.slice(0, 50), null, 2), "utf8");
    }

    return {
      content: [{ type: "text", text: JSON.stringify({ ok: true, draft }, null, 2) }],
    };
  }
);

// Optional Bundled Plugin Bridge: 「脉络」 (Context Loom)
// Only registered when the user has enabled the 脉络 plugin (VELOOM_LOOM_DIR is provided).
if (loomDir) {
  server.registerTool(
    "veloom_loom_read_summary",
    {
      title: "Read 脉络 L3 Summary & L2 Index",
      description:
        "Read the user's 脉络 (Context Loom) L3 high-level summary (SUMMARY.md) and L2 note index (INDEX.md) to understand preferences, active priorities, and locate relevant topic notes.",
      inputSchema: {},
    },
    async () => {
      await ensureLoomInitialized(loomDir);
      const overview = await readLoomOverview(loomDir);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                dir: overview.dir,
                summary: overview.summary.content,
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
      await ensureLoomInitialized(loomDir);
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
      description: "Read the full Markdown content of a specific L1 note inside 脉络 (e.g. notes/work-preferences.md).",
      inputSchema: {
        relativePath: z.string().describe("Relative path such as notes/work-preferences.md or note slug"),
      },
    },
    async ({ relativePath }) => {
      await ensureLoomInitialized(loomDir);
      const target = relativePath.startsWith("notes/")
        ? relativePath
        : `notes/${relativePath.replace(/\.md$/i, "")}.md`;
      const result = await readLoomFile(loomDir, target);
      return {
        content: [{ type: "text", text: result.content }],
      };
    }
  );

  server.registerTool(
    "veloom_loom_upsert_note",
    {
      title: "Create or Merge-Update a 脉络 L1 Topic Note",
      description:
        "Create or merge-update an L1 topic note under notes/<slug>.md in 脉络 and automatically refresh INDEX.md. Prefer merging into existing topic notes instead of creating fragmented duplicates.",
      inputSchema: {
        title: z.string().describe("Clear topic title"),
        slug: z.string().optional().describe("Optional stable filename slug without .md"),
        tags: z.array(z.string()).optional().describe("Topic tags"),
        summary: z.string().optional().describe("Concise one-line summary for INDEX.md"),
        content: z.string().describe("Full Markdown body of the merged topic note"),
      },
    },
    async ({ title, slug, tags, summary, content }) => {
      const note = await upsertLoomNote(loomDir, { title, slug, tags, summary, content });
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
      },
    },
    async ({ content }) => {
      const path = await updateLoomSummary(loomDir, content);
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, path }, null, 2) }],
      };
    }
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
