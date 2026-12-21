import { execFile } from "node:child_process";
import { existsSync, type Dirent } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { makeCanvasDraft, readActiveCanvas, writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import {
  resolveAuthorizedReadTarget,
  documentIdentity,
  type DocumentScope,
} from "@veloom/shared/DocumentReader.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import {
  createTextFile,
  isMissingFile,
  readEditableText,
  resolveProjectPath,
  saveEditableText,
} from "@veloom/shared/ProjectFiles.js";
import type {
  FileEntry,
  PluginManifest,
  McpServerConfig,
  PermissionPolicy,
  RuntimeEnvConfig,
  ScheduledTaskRecord,
  SkillInfo,
} from "@veloom/shared/Types.js";
import { readExternalReference } from "./ScheduledContext.js";
import { allowsScheduledTool } from "./TaskPermissions.js";
import { callExternalTool, type ToolPermission } from "./ExternalToolPermissions.js";
import { writeOfficeDeliverableToProject } from "./OfficeWorkspaceOps.js";
import { evaluateShellCommandPolicy, isProtectedSensitiveFile } from "./SecurityRules.js";
import { readSkillInstructions } from "./SkillContext.js";
import { SessionMcpBridgeAdapter } from "./SessionMcpPool.js";
import { EXTRA_WORKSPACE_TOOLS, executeExtraWorkspaceTool } from "./WorkspaceToolsExtra.js";

import { bindChartWorkspace } from "./ChartWorkspace.js";
import { managedCliBinDirs } from "./ManagedConnectorCli.js";
const execFileAsync = promisify(execFile);

import { loomTools, type LoomToolCall } from "@veloom/shared/LoomTools";
interface WorkspaceToolsInput {
  sessionKey?: string;
  loom?: LoomToolCall;
  mcpFetch?: typeof fetch;
  mcpSignal?: AbortSignal;
  projectRoot: string;
  projectName: string;
  documentScopes?: ReadonlyMap<string, DocumentScope>;
  authorizedLocalPaths?: ReadonlySet<string>;
  dataDir?: string | null;
  canvasFile?: string;
  draftsDir: string;
  listMcpServers: () => Promise<McpServerConfig[] | { servers: McpServerConfig[]; managedComputerUse: true }>;
  cliPlugins?: PluginManifest[];
  permissionPolicy?: PermissionPolicy;
  runtimeEnv?: RuntimeEnvConfig;
  authorize?: (permission: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
  confirmExternal?: (permission: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
  proxyEnabled?: boolean;
  skills?: SkillInfo[];
  task?: ScheduledTaskRecord;
  signal?: AbortSignal;
  onDraft: () => Promise<void>;
  onWrite: (path: string) => void;
}

export async function buildApiWorkspaceToolset(input: WorkspaceToolsInput) {
  const { projectRoot, projectName, canvasFile, task, signal } = input;
  await resolveProjectPath(projectRoot, projectRoot);
  const workspace = {
    root: projectRoot,
    writable: !task || task.permissions.projectWrites,
    dataDir: input.dataDir,
    protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
    onWrite: input.onWrite,
  };
  const mcpBridge = new SessionMcpBridgeAdapter({
    sessionKey: input.sessionKey,
    fetchImpl: input.mcpFetch,
    scheduled: Boolean(task),
  });
  const connectorSignal =
    input.mcpSignal && signal ? AbortSignal.any([input.mcpSignal, signal]) : (input.mcpSignal ?? signal);
  const closeConnectors = () => {
    void mcpBridge.dispose();
  };
  connectorSignal?.addEventListener("abort", closeConnectors, { once: true });
  let managedComputerUse = false;
  let mcpTools: ApiToolDefinition[] = [];
  let mcpWarnings: string[] = [];
  if (!task || (!task.dingtalk && task.permissions.externalMcp)) {
    try {
      const resultSet = await input.listMcpServers();
      const configs = Array.isArray(resultSet) ? resultSet : resultSet.servers;
      managedComputerUse = !Array.isArray(resultSet) && resultSet.managedComputerUse;
      connectorSignal?.throwIfAborted();
      const result = await mcpBridge.connectServers(
        bindChartWorkspace(configs, workspace),
        10_000,
        connectorSignal
      );
      connectorSignal?.throwIfAborted();
      mcpTools = result.tools;
      mcpWarnings = result.warnings;
    } catch (error) {
      await mcpBridge.dispose();
      if (connectorSignal?.aborted) throw error;
      mcpWarnings = [`加载外部 MCP 失败：${error instanceof Error ? error.message : String(error)}`];
    }
  }
  const tools: ApiToolDefinition[] = [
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
        "Read UTF-8 text content of a file inside the current project directory or a user-attached local file (supports optional character offset pagination).",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Relative project path or absolute path of a user-attached local file",
          },
          offset: {
            type: "number",
            description: "Optional 0-based character offset for reading subsequent sections of long files",
          },
          maxChars: {
            type: "number",
            description: "Choose the range length in characters or omit to read the remainder",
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
        },
        required: ["path", "content"],
      },
    },
    ...EXTRA_WORKSPACE_TOOLS,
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
            description: "Output relative path inside the project (e.g. reports/Q2-方案.docx)",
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
            description: "Output relative path inside the project (e.g. reports/预算对比.xlsx)",
          },
          creator: { type: "string", description: "Optional author name" },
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
            description: "Output relative path inside the project (e.g. slides/周汇报.pptx)",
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
      description:
        "Run a shell command inside the current project workspace directory (e.g. git, npm, ls, grep, python3). Requires explicit user permission in interactive chats.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Shell command line to execute inside the project directory",
          },
          cwd: { type: "string", description: "Optional relative subdirectory inside the project" },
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

  tools.push(...mcpTools);
  if (input.skills?.length)
    tools.push({
      name: "veloom_read_skill",
      kind: "read",
      description: "Read the instructions of an enabled skill by its catalog name.",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    });
  if (task?.externalPaths.length) {
    tools.push({
      name: "read_external_reference",
      kind: "read",
      description:
        "Read a selected external reference by its absolute file path, within this task's authorized selection.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    });
  }

  if (input.loom)
    for (const t of loomTools) {
      if (task && t.name === "veloom_loom_watch") continue;
      tools.push({
        ...t,
        kind: "search",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", maxLength: 500 } },
          required: t.name === "veloom_loom_work" ? [] : ["query"],
          additionalProperties: false,
        },
      });
    }
  const exposedTools = task
    ? tools.filter((tool) => allowsScheduledTool(task, tool.name, mcpBridge.hasTool(tool.name)))
    : tools;
  const allowedTools = new Map(exposedTools.map((tool) => [tool.name, tool]));
  const resolveProjectTarget = (path: string, allowMissing = false) =>
    resolveProjectPath(projectRoot, path, allowMissing);
  const permit = (request: ToolPermission) =>
    input.authorize ? input.authorize(request, signal) : Promise.resolve(Boolean(task));
  const denied = () => ({ outputText: "操作未获用户授权", isError: true });
  const clipped = (text: string) => (text.length > 24_000 ? `${text.slice(0, 24_000)}\n…（已截断）` : text);

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<ApiToolExecResult> => {
    const tool = allowedTools.get(name);
    if (!tool) return denied();
    try {
      signal?.throwIfAborted();
      if (
        input.documentScopes &&
        [...input.documentScopes.values()].some((s) => s.allowedNodeIds) &&
        (mcpBridge.hasTool(name) ||
          ![
            "veloom_read_document",
            "veloom_read_skill",
            "list_project_files",
            "read_project_file",
            "web_fetch",
            "veloom_generate_docx",
            "veloom_generate_pptx",
            "veloom_generate_xlsx",
            "veloom_generate_mindmap",
          ].includes(name))
      )
        return { outputText: "本轮仅授权导图选区，无法用其他工具绕过选区读取原件", isError: true };
      if (loomTools.some((t) => t.name === name)) {
        if (!input.loom || mcpBridge.hasTool(name) || (task && name === "veloom_loom_watch")) return denied();
        const query = typeof args.query === "string" ? args.query : "";
        if (
          !task &&
          name !== "veloom_loom_watch" &&
          !(await permit({
            title: "查询本项目的脉络",
            summary: query || projectName,
            kind: "read",
            permKey: JSON.stringify([name, projectRoot, query]),
            isReadOnly: true,
          }))
        )
          return denied();
        return { outputText: await input.loom(name, query) };
      }
      if (mcpBridge.hasTool(name)) {
        return await callExternalTool(mcpBridge, name, args, {
          scheduled: Boolean(task),
          managedComputerUse,
          workspace,
          authorize: task ? input.confirmExternal : input.authorize,
          signal: connectorSignal,
        });
      }
      const canvasRead = name === "veloom_get_canvas_selection";
      const canvas = canvasRead ? await readActiveCanvas(canvasFile) : null;
      if (!task && (tool.kind === "read" || tool.kind === "search")) {
        let source = projectRoot;
        if (canvas) source = await resolveProjectTarget(canvas.filePath);
        else if (name === "web_fetch") {
          source = typeof args.url === "string" && args.url.trim() ? args.url.trim() : "public web";
        } else if (name === "veloom_read_skill") {
          source =
            input.skills?.find((skill) => skill.name.toLowerCase() === String(args.name).toLowerCase())
              ?.path ?? projectRoot;
        }
        const approved = await permit({
          kind: tool.kind,
          title: name === "web_fetch" ? `读取网页内容` : `读取工作区 · ${name}`,
          summary: `来源：${source}\n${JSON.stringify(args, null, 2)}`,
          permKey: JSON.stringify(["read", projectRoot, source, name, args]),
          // Outbound network requests (`web_fetch`) are NOT local project reads and must not bypass confirmation via `autoApproveProjectReads`.
          isReadOnly: name !== "web_fetch",
          onceOnly: canvasRead || name === "web_fetch",
        });
        if (!approved) return denied();
        signal?.throwIfAborted();
      }
      const extraRes = await executeExtraWorkspaceTool(name, args, {
        projectRoot,
        authorizedLocalPaths: input.authorizedLocalPaths,
        documentScopes: input.documentScopes,
        dataDir: input.dataDir,
        permissionPolicy: input.permissionPolicy,
        proxyEnabled: input.proxyEnabled,
        fetchImpl: input.mcpFetch,
        signal,
        permit,
        denied,
        onWrite: input.onWrite,
      });
      if (extraRes) return extraRes;

      if (name === "veloom_read_skill") {
        return { outputText: await readSkillInstructions(input.skills ?? [], String(args.name ?? "")) };
      }
      if (name === "list_project_files") {
        const sub = await resolveProjectTarget(typeof args.subdir === "string" ? args.subdir : ".");
        const files = await walkProjectFiles(projectRoot, sub);
        return {
          outputText: JSON.stringify(
            files.slice(0, 160).map((file) => ({ path: file.relativePath, size: file.size }))
          ),
        };
      }

      if (name === "read_project_file") {
        let targetPath: string;
        try {
          targetPath = await resolveAuthorizedReadTarget({
            rawPath: String(args.path ?? ""),
            projectRoot,
            authorizedLocalPaths: input.authorizedLocalPaths,
            trustedExternalReadDirs: input.permissionPolicy?.trustedExternalReadDirs,
            protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
            dataDir: input.dataDir,
          });
        } catch (err) {
          return {
            outputText: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
        const bound = input.documentScopes?.get(targetPath);
        if (bound?.allowedNodeIds)
          return { outputText: "仅授权所选导图分支，请使用 veloom_read_document", isError: true };
        const rawContent = (await readEditableText(targetPath)).content;
        if (bound) {
          const current = await documentIdentity(targetPath, signal);
          if ((bound.sourceId && current.sourceId !== bound.sourceId) || current.revision !== bound.revision)
            return { outputText: "附件已变化，请重新选择", isError: true };
        }
        const startOffset = Math.max(0, Math.min(rawContent.length, Math.floor(Number(args.offset) || 0)));
        const limit = Math.max(1, Math.floor(Number(args.maxChars) || rawContent.length));
        const chunk = rawContent.slice(startOffset, startOffset + limit);
        const nextOffset = startOffset + chunk.length < rawContent.length ? startOffset + chunk.length : null;
        const outputText =
          nextOffset !== null
            ? `${chunk}\n…（已返回字符 ${startOffset}..${nextOffset} / 共 ${rawContent.length}；如需继续读取，请传入 offset: ${nextOffset}）`
            : chunk;
        return {
          outputText,
          locations: [{ path: targetPath }],
        };
      }

      if (name === "read_external_reference" && task) {
        return {
          outputText: clipped(await readExternalReference(task.externalPaths, String(args.path ?? ""))),
        };
      }

      if (name === "write_project_file") {
        if (typeof args.path !== "string" || !args.path.trim() || typeof args.content !== "string") {
          return { outputText: "请提供文件路径和完整文本", isError: true };
        }
        const protectedCheck = isProtectedSensitiveFile(
          args.path,
          input.permissionPolicy?.protectedFilePatterns
        );
        if (protectedCheck.protected) {
          return {
            outputText: `拒绝写入受保护敏感文件（命中规则「${protectedCheck.matchedRule}」；可在设置 → 权限与安全中调整）`,
            isError: true,
          };
        }
        const path = await resolveProjectTarget(args.path, true);
        const resolvedCheck = isProtectedSensitiveFile(path, input.permissionPolicy?.protectedFilePatterns);
        if (resolvedCheck.protected) {
          return {
            outputText: `拒绝写入受保护敏感文件（命中规则「${resolvedCheck.matchedRule}」）`,
            isError: true,
          };
        }
        const previous = await readEditableText(path).catch((error: unknown) => {
          if (isMissingFile(error)) return null;
          throw error;
        });
        const label = relative(projectRoot, path);
        if (
          !(await permit({
            kind: "edit",
            title: `写入文件：${label}`,
            summary: `AI 请求写入项目文件「${label}」`,
            permKey: `edit::${label}`,
          }))
        )
          return denied();
        signal?.throwIfAborted();
        if (previous) {
          await saveEditableText(projectRoot, path, args.content, previous.revision);
        } else {
          await resolveProjectTarget(path, true);
          await mkdir(dirname(path), { recursive: true });
          await resolveProjectTarget(path, true);
          await createTextFile(path, args.content);
        }
        input.onWrite(path);
        return {
          outputText: JSON.stringify({ ok: true, path, bytes: Buffer.byteLength(args.content) }),
          locations: [{ path }],
          diffs: [
            { path, oldText: previous?.content.slice(0, 3000) ?? null, newText: args.content.slice(0, 3000) },
          ],
        };
      }

      if (
        name === "veloom_generate_docx" ||
        name === "veloom_generate_xlsx" ||
        name === "veloom_generate_pptx"
      ) {
        const format =
          name === "veloom_generate_docx" ? "docx" : name === "veloom_generate_xlsx" ? "xlsx" : "pptx";
        const relPath = String(args.path ?? "").trim();
        if (!relPath) return { outputText: "请提供输出文件路径 path", isError: true };
        const rawProt = isProtectedSensitiveFile(relPath, input.permissionPolicy?.protectedFilePatterns);
        if (rawProt.protected) {
          return {
            outputText: `拒绝写入受保护敏感文件（命中规则「${rawProt.matchedRule}」）`,
            isError: true,
          };
        }
        const resolvedOfficeTarget = await resolveProjectTarget(relPath, true);
        const resolvedProt = isProtectedSensitiveFile(
          resolvedOfficeTarget,
          input.permissionPolicy?.protectedFilePatterns
        );
        if (resolvedProt.protected) {
          return {
            outputText: `拒绝写入受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`,
            isError: true,
          };
        }
        const normalizedRel = relative(projectRoot, resolvedOfficeTarget);
        const label =
          format === "docx" ? "Word (.docx)" : format === "xlsx" ? "Excel (.xlsx)" : "PowerPoint (.pptx)";
        if (
          !(await permit({
            kind: "edit",
            title: `生成 ${label} 办公文档`,
            summary: `${normalizedRel}${typeof args.title === "string" ? `\n标题：${args.title}` : ""}`,
            permKey: JSON.stringify(["office_generate", projectRoot, format, normalizedRel]),
          }))
        ) {
          return denied();
        }
        signal?.throwIfAborted();
        const saved = await writeOfficeDeliverableToProject({
          projectRoot,
          format,
          relativePath: normalizedRel,
          title: typeof args.title === "string" ? args.title : undefined,
          markdown: typeof args.markdown === "string" ? args.markdown : undefined,
          docx:
            format === "docx"
              ? {
                  title: String(args.title ?? "未命名文档"),
                  subtitle: typeof args.subtitle === "string" ? args.subtitle : undefined,
                  author: typeof args.author === "string" ? args.author : undefined,
                  includeCover: typeof args.includeCover === "boolean" ? args.includeCover : true,
                  includeToc: typeof args.includeToc === "boolean" ? args.includeToc : false,
                  markdown: typeof args.markdown === "string" ? args.markdown : undefined,
                  sections: Array.isArray(args.sections) ? (args.sections as never) : undefined,
                }
              : undefined,
          xlsx:
            format === "xlsx"
              ? {
                  title: typeof args.title === "string" ? args.title : undefined,
                  sheets: Array.isArray(args.sheets) ? (args.sheets as never) : [],
                }
              : undefined,
          pptx:
            format === "pptx" && Array.isArray(args.slides) && args.slides.length > 0
              ? {
                  title: String(args.title ?? "未命名演示文稿"),
                  subtitle: typeof args.subtitle === "string" ? args.subtitle : undefined,
                  author: typeof args.author === "string" ? args.author : undefined,
                  slides: args.slides as never,
                }
              : undefined,
        });
        input.onWrite(saved.path);
        return {
          outputText: JSON.stringify({ ok: true, format, ...saved }, null, 2),
          locations: [{ path: saved.path }],
        };
      }

      if (name === "veloom_run_command") {
        const command = String(args.command ?? "").trim();
        if (!command) return { outputText: "命令不能为空", isError: true };
        if (input.permissionPolicy) {
          const verdict = evaluateShellCommandPolicy(command, input.permissionPolicy);
          if (verdict.decision === "deny") {
            return {
              outputText: `Shell 命令被安全黑名单拦截（命中规则「${verdict.matchedRule ?? "deny"}」；可在设置 → 权限与安全中调整）`,
              isError: true,
            };
          }
        }
        const runCwd =
          typeof args.cwd === "string" && args.cwd.trim()
            ? await resolveProjectTarget(args.cwd.trim())
            : projectRoot;
        if (
          !(await permit({
            kind: "execute",
            title: `执行命令：${command.slice(0, 72)}`,
            summary: `AI 请求在「${relative(projectRoot, runCwd) || "."}」执行 Shell 命令：\n${command}`,
            permKey: `execute::${command}`,
          }))
        )
          return denied();
        signal?.throwIfAborted();
        connectorSignal?.throwIfAborted();
        await resolveProjectPath(projectRoot, runCwd);
        try {
          const pathSep = platformAdapter.pathDelimiter;
          const extraPath = (input.runtimeEnv?.extraPathDirs ?? []).filter(Boolean).join(pathSep);
          const mergedPath = [
            ...(input.dataDir ? managedCliBinDirs(input.dataDir, input.cliPlugins ?? []) : []),
            input.runtimeEnv?.customVars?.PATH ?? input.runtimeEnv?.customVars?.Path,
            extraPath,
            process.env.PATH ?? process.env.Path ?? "",
            ...platformAdapter.extraSystemBinDirs(),
          ]
            .filter(Boolean)
            .join(pathSep);
          let shellBin: string;
          let shellArgs: string[];
          if (platformAdapter.isWindows) {
            shellBin = process.env.COMSPEC || "cmd.exe";
            shellArgs = ["/d", "/s", "/c", command];
          } else if (existsSync("/bin/zsh")) {
            shellBin = "/bin/zsh";
            shellArgs = ["-c", command];
          } else if (existsSync("/bin/bash")) {
            shellBin = "/bin/bash";
            shellArgs = ["-c", command];
          } else {
            shellBin = "/bin/sh";
            shellArgs = ["-c", command];
          }
          const sanitizedEnv: NodeJS.ProcessEnv = {};
          for (const [k, v] of Object.entries(process.env)) {
            if (v === undefined) continue;
            if (/^(?:VELOOM_|ELECTRON_|NODE_OPTIONS$|CHROME_)/i.test(k)) continue;
            sanitizedEnv[k] = v;
          }
          const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
            cwd: runCwd,
            timeout: 30_000,
            signal,
            maxBuffer: 512 * 1024,
            env: {
              ...sanitizedEnv,
              ...(input.runtimeEnv?.customVars ?? {}),
              PATH: mergedPath,
            },
          });
          const merged = [stdout?.trim(), stderr?.trim() ? `[stderr]\n${stderr.trim()}` : ""]
            .filter(Boolean)
            .join("\n\n");
          const clipped =
            merged.length > 20_000
              ? `${merged.slice(0, 20_000)}\n…（输出已截断，共 ${merged.length} 字符）`
              : merged;
          return { outputText: clipped || "（命令执行成功，无输出）" };
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
          const combined = [
            `命令执行退出码：${e.code ?? "error"}`,
            e.stdout?.trim() ? `[stdout]\n${e.stdout.trim()}` : "",
            e.stderr?.trim() ? `[stderr]\n${e.stderr.trim()}` : "",
            !e.stdout && !e.stderr ? (e.message ?? String(err)) : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          return { outputText: combined.slice(0, 16_000), isError: true };
        }
      }

      if (canvasRead) {
        return { outputText: JSON.stringify({ workspace: projectName, activeCanvas: canvas }) };
      }

      if (name === "veloom_propose_edit" || name === "veloom_propose_mindmap_edit") {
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
          const prot = isProtectedSensitiveFile(candidateFile, input.permissionPolicy?.protectedFilePatterns);
          if (prot.protected) {
            return {
              outputText: `拒绝读取或提议修改受保护敏感文件（命中规则「${prot.matchedRule}」）`,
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
          isProtectedSensitiveFile(draft.filePath, input.permissionPolicy?.protectedFilePatterns).protected
        ) {
          return { outputText: "拒绝提议修改受保护敏感文件", isError: true };
        }
        await writeCanvasDraft(input.draftsDir, draft);
        await input.onDraft();
        return {
          outputText: JSON.stringify({
            ok: true,
            draft: { draftId: draft.draftId, kind: draft.kind, status: draft.status },
          }),
        };
      }

      return { outputText: `未知工具：${name}`, isError: true };
    } catch (error) {
      if (signal?.aborted) throw error;
      return {
        outputText: `工具执行失败：${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  };
  return {
    tools: exposedTools,
    executeTool,
    dispose: async () => {
      connectorSignal?.removeEventListener("abort", closeConnectors);
      await mcpBridge.dispose();
    },
    mcpWarnings,
  };
}

export async function walkProjectFiles(
  rootDir: string,
  dirPath = rootDir,
  depth = 0,
  acc: FileEntry[] = [],
  includeHidden = false
): Promise<FileEntry[]> {
  if (depth > 5 || acc.length >= 600) return acc;
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (acc.length >= 600) break;
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    if (!includeHidden && entry.name.startsWith(".")) continue;
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walkProjectFiles(rootDir, fullPath, depth + 1, acc, includeHidden);
    } else if (entry.isFile()) {
      let size = 0;
      let mtimeMs = 0;
      try {
        const info = await stat(fullPath);
        size = info.size;
        mtimeMs = info.mtimeMs;
      } catch {
        size = 0;
        mtimeMs = 0;
      }
      acc.push({
        name: entry.name,
        path: fullPath,
        relativePath: relative(rootDir, fullPath),
        isDirectory: false,
        size,
        ext: extname(entry.name).toLowerCase(),
        mtimeMs,
      });
    }
  }
  return acc;
}
