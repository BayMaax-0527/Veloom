import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { basename, delimiter, dirname, extname, join, relative } from "node:path";
import { promisify } from "node:util";
import { ExternalMcpBridge, type ApiToolDefinition, type ApiToolExecResult } from "../../../packages/acp-gateway/src/Index.js";
import { readLoomFile, readLoomOverview, searchLoomNotes, updateLoomSummary, upsertLoomNote } from "../../../packages/context-loom/src/Loom.js";
import { LoomKernel } from "../../../packages/context-loom/src/Kernel.js";
import { executeLoomPrimitive, getAllowedToolsForPhase, isToolAllowedInPhase, LOOM_TOOL_SPECS } from "../../../packages/context-loom/src/PhaseTools.js";
import { makeCanvasDraft, readActiveCanvas, writeCanvasDraft } from "../../../packages/shared/src/CanvasState.js";
import { createTextFile, isMissingFile, readEditableText, resolveProjectPath, saveEditableText } from "../../../packages/shared/src/ProjectFiles.js";
import type {
  FileEntry,
  LoomPhase,
  McpServerConfig,
  PermissionPolicy,
  RuntimeEnvConfig,
  ScheduledTaskRecord,
  SkillInfo,
} from "../../../packages/shared/src/Types.js";
import { readExternalReference } from "./ScheduledContext.js";
import { allowsScheduledTool } from "./TaskPermissions.js";
import { callExternalTool, type ToolPermission } from "./ExternalToolPermissions.js";
import { writeOfficeDeliverableToProject } from "./OfficeWorkspaceOps.js";
import {
  evaluateShellCommandPolicy,
  isProtectedSensitiveFile,
  resolveTrustedExternalPath,
} from "./SecurityRules.js";
import { readSkillInstructions } from "./SkillContext.js";
import { EXTRA_WORKSPACE_TOOLS, executeExtraWorkspaceTool } from "./WorkspaceToolsExtra.js";

const execFileAsync = promisify(execFile);

interface WorkspaceToolsInput {
  mcpFetch?: typeof fetch;
  mcpSignal?: AbortSignal;
  projectRoot: string;
  projectName: string;
  canvasFile?: string;
  draftsDir: string;
  loomDir?: string;
  loomKernel?: {
    dataRoot: string;
    projectId: string;
    phase: LoomPhase;
    allowExplicitChatWrites?: boolean;
    forcedIsolationKey?: string;
    cycleRunId?: string;
  };
  listMcpServers: () => Promise<McpServerConfig[]>;
  permissionPolicy?: PermissionPolicy;
  runtimeEnv?: RuntimeEnvConfig;
  authorize?: (permission: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
  confirmExternal?: (permission: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
  skills?: SkillInfo[];
  task?: ScheduledTaskRecord;
  signal?: AbortSignal;
  onDraft: () => Promise<void>;
  onWrite: (path: string) => void;
}

export async function buildApiWorkspaceToolset(input: WorkspaceToolsInput) {
  const { projectRoot, projectName, loomDir, canvasFile, task, signal } = input;
  await resolveProjectPath(projectRoot, projectRoot);
  const mcpBridge = new ExternalMcpBridge(input.mcpFetch);
  const connectorSignal = input.mcpSignal && signal ? AbortSignal.any([input.mcpSignal, signal]) : input.mcpSignal ?? signal;
  const closeConnectors = () => { void mcpBridge.dispose(); };
  connectorSignal?.addEventListener("abort", closeConnectors, { once: true });
  let mcpTools: ApiToolDefinition[] = [];
  let mcpWarnings: string[] = [];
  if (!task || (!task.dingtalk && task.permissions.externalMcp)) {
    try {
      const configs = await input.listMcpServers();
      connectorSignal?.throwIfAborted();
      const result = await mcpBridge.connectServers(configs, 10_000, connectorSignal);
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
      description: "Read UTF-8 text content of a file inside the current project directory.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative or absolute path inside the project" },
        },
        required: ["path"],
      },
    },
    {
      name: "write_project_file",
      kind: "edit",
      description: "Create or overwrite a UTF-8 text file inside the current project directory (requires user confirmation).",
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
          path: { type: "string", description: "Output relative path inside the project (e.g. reports/Q2-方案.docx)" },
          title: { type: "string", description: "Document title" },
          subtitle: { type: "string", description: "Optional subtitle" },
          author: { type: "string", description: "Optional author or team name" },
          includeCover: { type: "boolean", description: "Include a cover header block (default true)" },
          includeToc: { type: "boolean", description: "Include a table of contents (default false)" },
          markdown: { type: "string", description: "Markdown body to convert into formatted Word sections" },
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
          path: { type: "string", description: "Output relative path inside the project (e.g. reports/预算对比.xlsx)" },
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
                  items: { type: "array", items: { type: "string" } },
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
        "Generate a 16:9 widescreen PowerPoint (.pptx) presentation deck inside the current project with title, bullets, two_column, table, or summary layouts and optional speaker notes.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Output relative path inside the project (e.g. slides/周汇报.pptx)" },
          title: { type: "string", description: "Deck title" },
          subtitle: { type: "string", description: "Optional deck subtitle" },
          author: { type: "string", description: "Optional author name" },
          markdown: { type: "string", description: "Optional Markdown outline to convert automatically into slides if slides array is omitted" },
          slides: {
            type: "array",
            description: "Structured slides array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                subtitle: { type: "string" },
                layout: { type: "string", enum: ["title", "bullets", "two_column", "table", "summary"] },
                bullets: { type: "array", items: { type: "string" } },
                leftBullets: { type: "array", items: { type: "string" } },
                rightBullets: { type: "array", items: { type: "string" } },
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
          command: { type: "string", description: "Shell command line to execute inside the project directory" },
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
  if (input.skills?.length) tools.push({
    name: "veloom_read_skill", kind: "read", description: "Read the instructions of an enabled skill by its catalog name.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  });
  if (task?.externalPaths.length) {
    tools.push({
      name: "read_external_reference",
      kind: "read",
      description: "Read a selected external reference by its absolute file path, within this task's authorized selection.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    });
  }

  let activeLoomKernel: LoomKernel | null = null;
  if (input.loomKernel) {
    try {
      activeLoomKernel = new LoomKernel({ dataRoot: input.loomKernel.dataRoot, projectId: input.loomKernel.projectId });
    } catch (err) {
      connectorSignal?.removeEventListener("abort", closeConnectors);
      await mcpBridge.dispose().catch(() => {});
      throw err;
    }
  }

  if (activeLoomKernel && input.loomKernel) {
    const allowedLoomTools = getAllowedToolsForPhase(input.loomKernel.phase, {
      allowExplicitChatWrites: input.loomKernel.allowExplicitChatWrites,
    });
    for (const toolName of allowedLoomTools) {
      const spec = LOOM_TOOL_SPECS[toolName];
      const isRead = toolName === "loom_list_clusters" || toolName === "loom_search_docs" ||
        toolName === "loom_read_doc" || toolName === "loom_list_doc_links" || toolName === "loom_traverse_inferences" ||
        toolName === "loom_get_user_context" || toolName === "loom_read_evidence" || toolName === "loom_sense_delta";
      tools.push({
        name: spec.name,
        kind: isRead ? (toolName === "loom_search_docs" ? "search" : "read") : "edit",
        description: spec.description,
        inputSchema: spec.jsonSchema,
      });
    }
  } else if (loomDir) {
    tools.push(
      {
        name: "veloom_loom_read_summary",
        kind: "read",
        description: "Read the user's active 脉络 (Context Loom) L3 SUMMARY.md and L2 INDEX.md.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "veloom_loom_search",
        kind: "search",
        description: "Search the user's active 脉络 L1 topic notes by keyword.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords to search" },
          },
          required: ["query"],
        },
      },
      {
        name: "veloom_loom_read_note",
        kind: "read",
        description: "Read a specific L1 topic note from 脉络 (e.g. notes/work-preferences.md).",
        inputSchema: {
          type: "object",
          properties: {
            relativePath: { type: "string", description: "Relative path or slug of the note" },
          },
          required: ["relativePath"],
        },
      },
      {
        name: "veloom_loom_upsert_note",
        kind: "edit",
        description: "Append new facts to a topic note by default. To replace its full body, first read the note and pass its revision. Create mode requires a new slug.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            slug: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            summary: { type: "string" },
            content: { type: "string" },
            mode: { type: "string", enum: ["append", "replace", "create"] },
            expectedRevision: { type: "string" },
          },
          required: ["title", "content"],
        },
      },
      {
        name: "veloom_loom_update_summary",
        kind: "edit",
        description: "Update the L3 SUMMARY.md of the active 脉络.",
        inputSchema: {
          type: "object",
          properties: { content: { type: "string" }, expectedRevision: { type: "string", description: "summaryRevision from veloom_loom_read_summary" } },
          required: ["content", "expectedRevision"],
        },
      }
    );
  }


  const exposedTools = task ? tools.filter((tool) => allowsScheduledTool(task, tool.name, mcpBridge.hasTool(tool.name))) : tools;
  const allowedTools = new Map(exposedTools.map((tool) => [tool.name, tool]));
  const resolveProjectTarget = (path: string, allowMissing = false) => resolveProjectPath(projectRoot, path, allowMissing);
  const permit = (request: ToolPermission) => input.authorize ? input.authorize(request, signal) : Promise.resolve(Boolean(task));
  const denied = () => ({ outputText: "操作未获用户授权", isError: true });
  const clipped = (text: string) => text.length > 24_000 ? `${text.slice(0, 24_000)}\n…（已截断）` : text;

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<ApiToolExecResult> => {
    const tool = allowedTools.get(name);
    if (!tool) return denied();
    try {
      signal?.throwIfAborted();
      if (mcpBridge.hasTool(name)) {
        return await callExternalTool(mcpBridge, name, args, {
          scheduled: Boolean(task), authorize: task ? input.confirmExternal : input.authorize, signal: connectorSignal,
        });
      }
      const canvasRead = name === "veloom_get_canvas_selection";
      const canvas = canvasRead ? await readActiveCanvas(canvasFile) : null;
      if (!task && (tool.kind === "read" || tool.kind === "search")) {
        let source = projectRoot;
        if (name.startsWith("loom_") && activeLoomKernel) source = activeLoomKernel.paths.spaceDir;
        else if (name.startsWith("veloom_loom_") && loomDir) source = loomDir;
        else if (canvas) source = await resolveProjectTarget(canvas.filePath);
        else if (name === "web_fetch") {
          source = typeof args.url === "string" && args.url.trim() ? args.url.trim() : "public web";
        } else if (name === "veloom_read_skill") {
          source = input.skills?.find((skill) => skill.name.toLowerCase() === String(args.name).toLowerCase())?.path ?? projectRoot;
        }
        const approved = await permit({
          kind: tool.kind, title: name === "web_fetch" ? `读取网页内容` : `读取工作区 · ${name}`,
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
        permissionPolicy: input.permissionPolicy,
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
        return { outputText: JSON.stringify(files.slice(0, 160).map((file) => ({ path: file.relativePath, size: file.size }))) };
      }

      if (name === "read_project_file") {
        const rawPath = String(args.path ?? "");
        const protectedCheck = isProtectedSensitiveFile(rawPath, input.permissionPolicy?.protectedFilePatterns);
        if (protectedCheck.protected) {
          return {
            outputText: `拒绝读取敏感文件（命中保护规则「${protectedCheck.matchedRule}」；可在设置 → 权限与安全中调整）`,
            isError: true,
          };
        }
        let targetPath: string;
        try {
          targetPath = await resolveProjectTarget(rawPath);
        } catch (err) {
          const trustedRealPath = await resolveTrustedExternalPath(
            rawPath,
            input.permissionPolicy?.trustedExternalReadDirs,
            projectRoot
          );
          if (!trustedRealPath) throw err;
          targetPath = trustedRealPath;
        }
        const resolvedCheck = isProtectedSensitiveFile(targetPath, input.permissionPolicy?.protectedFilePatterns);
        if (resolvedCheck.protected) {
          return {
            outputText: `拒绝读取敏感文件（命中保护规则「${resolvedCheck.matchedRule}」）`,
            isError: true,
          };
        }
        return { outputText: clipped((await readEditableText(targetPath)).content), locations: [{ path: targetPath }] };
      }

      if (name === "read_external_reference" && task) {
        return { outputText: clipped(await readExternalReference(task.externalPaths, String(args.path ?? ""))) };
      }

      if (name === "write_project_file") {
        if (typeof args.path !== "string" || !args.path.trim() || typeof args.content !== "string") {
          return { outputText: "请提供文件路径和完整文本", isError: true };
        }
        const protectedCheck = isProtectedSensitiveFile(args.path, input.permissionPolicy?.protectedFilePatterns);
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
        if (!await permit({
          kind: "edit", title: `写入文件：${label}`,
          summary: `AI 请求写入项目文件「${label}」`,
          permKey: `edit::${label}`,
        })) return denied();
        signal?.throwIfAborted();
        if (previous) {
          await saveEditableText(projectRoot, path, args.content, previous.revision);
        } else {
          await mkdir(dirname(path), { recursive: true });
          await resolveProjectTarget(path, true);
          await createTextFile(path, args.content);
        }
        input.onWrite(path);
        return {
          outputText: JSON.stringify({ ok: true, path, bytes: Buffer.byteLength(args.content) }),
          locations: [{ path }],
          diffs: [{ path, oldText: previous?.content.slice(0, 3000) ?? null, newText: args.content.slice(0, 3000) }],
        };
      }

      if (name === "veloom_generate_docx" || name === "veloom_generate_xlsx" || name === "veloom_generate_pptx") {
        const format = name === "veloom_generate_docx" ? "docx" : name === "veloom_generate_xlsx" ? "xlsx" : "pptx";
        const relPath = String(args.path ?? "");
        if (!relPath.trim()) return { outputText: "请提供输出文件路径 path", isError: true };
        const label = format === "docx" ? "Word (.docx)" : format === "xlsx" ? "Excel (.xlsx)" : "PowerPoint (.pptx)";
        if (
          !(await permit({
            kind: "edit",
            title: `生成 ${label} 办公文档`,
            summary: `${relPath}${typeof args.title === "string" ? `\n标题：${args.title}` : ""}`,
            permKey: JSON.stringify(["office_generate", projectRoot, format]),
          }))
        ) {
          return denied();
        }
        signal?.throwIfAborted();
        const saved = await writeOfficeDeliverableToProject({
          projectRoot,
          format,
          relativePath: relPath,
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
        return { outputText: JSON.stringify({ ok: true, format, ...saved }, null, 2) };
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
          typeof args.cwd === "string" && args.cwd.trim() ? await resolveProjectTarget(args.cwd.trim()) : projectRoot;
        if (!await permit({
          kind: "execute",
          title: `执行命令：${command.slice(0, 72)}`,
          summary: `AI 请求在「${relative(projectRoot, runCwd) || "."}」执行 Shell 命令：\n${command}`,
          permKey: `execute::${command}`,
        })) return denied();
        signal?.throwIfAborted();
        await resolveProjectPath(projectRoot, runCwd);
        try {
          const extraPath = (input.runtimeEnv?.extraPathDirs ?? []).filter(Boolean).join(delimiter);
          const posixDefaults = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"];
          const mergedPath = [extraPath, process.env.PATH ?? process.env.Path ?? "", ...posixDefaults]
            .filter(Boolean)
            .join(delimiter);
          let shellBin: string;
          let shellArgs: string[];
          if (process.platform === "win32") {
            shellBin = process.env.COMSPEC || "cmd.exe";
            shellArgs = ["/d", "/s", "/c", command];
          } else if (existsSync("/bin/zsh")) {
            shellBin = "/bin/zsh";
            shellArgs = ["-lc", command];
          } else if (existsSync("/bin/bash")) {
            shellBin = "/bin/bash";
            shellArgs = ["-lc", command];
          } else {
            shellBin = "/bin/sh";
            shellArgs = ["-c", command];
          }
          const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
            cwd: runCwd,
            timeout: 30_000,
            signal,
            maxBuffer: 512 * 1024,
            env: {
              ...process.env,
              ...(input.runtimeEnv?.customVars ?? {}),
              PATH: mergedPath,
            },
          });
          const merged = [stdout?.trim(), stderr?.trim() ? `[stderr]\n${stderr.trim()}` : ""]
            .filter(Boolean)
            .join("\n\n");
          const clipped =
            merged.length > 20_000 ? `${merged.slice(0, 20_000)}\n…（输出已截断，共 ${merged.length} 字符）` : merged;
          return { outputText: clipped || "（命令执行成功，无输出）" };
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
          const combined = [
            `命令执行退出码：${e.code ?? "error"}`,
            e.stdout?.trim() ? `[stdout]\n${e.stdout.trim()}` : "",
            e.stderr?.trim() ? `[stderr]\n${e.stderr.trim()}` : "",
            !e.stdout && !e.stderr ? e.message ?? String(err) : "",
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
        const draft = await makeCanvasDraft({
          projectRoot, canvas: await readActiveCanvas(canvasFile),
          filePath: typeof args.filePath === "string" ? args.filePath : undefined,
          targetId: typeof args.targetId === "string" ? args.targetId : undefined,
          originalText: typeof args.originalText === "string" ? args.originalText : undefined,
          replacement: mindmap ? JSON.stringify({ ops: args.ops }, null, 2) : String(args.replacement),
          rationale: typeof args.rationale === "string" ? args.rationale : "",
          kind: mindmap ? "mindmap" : "text",
        });
        await writeCanvasDraft(input.draftsDir, draft);
        await input.onDraft();
        return { outputText: JSON.stringify({ ok: true, draft: { draftId: draft.draftId, kind: draft.kind, status: draft.status } }) };
      }

      if (activeLoomKernel && input.loomKernel && name.startsWith("loom_")) {
        if (!isToolAllowedInPhase(input.loomKernel.phase, name, { allowExplicitChatWrites: input.loomKernel.allowExplicitChatWrites })) {
          return { outputText: `当前 CoALA 阶段（${input.loomKernel.phase}）禁止调用 ${name}`, isError: true };
        }
        const result = executeLoomPrimitive(activeLoomKernel, name, args, {
          phase: input.loomKernel.phase,
          allowExplicitChatWrites: input.loomKernel.allowExplicitChatWrites,
          forcedIsolationKey: input.loomKernel.forcedIsolationKey,
          cycleRunId: input.loomKernel.cycleRunId,
        });
        return { outputText: JSON.stringify(result, null, 2) };
      }

      if (loomDir && name === "veloom_loom_read_summary") {
        const overview = await readLoomOverview(loomDir);
        return {
          outputText: JSON.stringify(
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
        };
      }

      if (loomDir && name === "veloom_loom_search") {
        const hits = await searchLoomNotes(loomDir, String(args.query ?? ""), 6);
        return { outputText: JSON.stringify({ hits }, null, 2) };
      }

      if (loomDir && name === "veloom_loom_read_note") {
        const rel = String(args.relativePath ?? "");
        const target = rel.startsWith("notes/") ? rel : `notes/${rel.replace(/\.md$/i, "")}.md`;
        const res = await readLoomFile(loomDir, target);
        return { outputText: JSON.stringify(res) };
      }

      if (loomDir && name === "veloom_loom_upsert_note") {
        if (!await permit({ kind: "edit", title: "写入脉络笔记", summary: `${loomDir}\n${String(args.title ?? "")}`,
          permKey: JSON.stringify(["loom", loomDir, "upsert_note"]) })) return denied();
        signal?.throwIfAborted();
        const mode = args.mode ?? "append";
        if (mode !== "append" && mode !== "create" && mode !== "replace") throw new Error("无效的专题写入方式");
        const note = await upsertLoomNote(loomDir, {
          mode,
          expectedRevision: typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
          title: String(args.title ?? "未命名笔记"),
          slug: typeof args.slug === "string" ? args.slug : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
          summary: typeof args.summary === "string" ? args.summary : undefined,
          content: String(args.content ?? ""),
        });
        return { outputText: JSON.stringify({ ok: true, note: { relativePath: note.relativePath } }) };
      }

      if (loomDir && name === "veloom_loom_update_summary") {
        if (!await permit({ kind: "edit", title: "更新脉络总纲", summary: join(loomDir, "SUMMARY.md"),
          permKey: JSON.stringify(["loom", loomDir, "update_summary"]) })) return denied();
        signal?.throwIfAborted();
        const savedPath = await updateLoomSummary(loomDir, String(args.content ?? ""), String(args.expectedRevision ?? ""));
        return { outputText: JSON.stringify({ ok: true, path: savedPath }, null, 2) };
      }

      return { outputText: `未知工具：${name}`, isError: true };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { outputText: `工具执行失败：${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  };
  return { tools: exposedTools, executeTool, dispose: async () => {
    connectorSignal?.removeEventListener("abort", closeConnectors);
    activeLoomKernel?.close();
    await mcpBridge.dispose();
  }, mcpWarnings };
}

export async function walkProjectFiles(
  rootDir: string,
  dirPath = rootDir,
  depth = 0,
  acc: FileEntry[] = [],
  includeHidden = false
): Promise<FileEntry[]> {
  if (depth > 5 || acc.length >= 600) return acc;
  let entries;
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

