import { lstat, mkdir } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { guardDocumentEdit } from "@veloom/shared/DocumentReader.js";
import { generateMindMapJson, type MindMapGenerationInput } from "@veloom/shared/MindmapGenerator.js";
import { emptyAppendResult, officeEditPreview } from "@veloom/shared/OfficeEditPreview.js";
import { editPptxInPlace, type PptxEditOp } from "@veloom/shared/OfficeInPlaceEditor.js";
import { createUniqueProjectFile, resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { resolveGeneratedDeliverableRelPath } from "@veloom/shared/SpaceInbox.js";
import { stageOfficeEditDraft } from "./OfficeDraftStaging.js";
import { type DocxEditOp, editDocxInPlace, editXlsxInPlace, type XlsxEditOp } from "./OfficeInPlaceEditor.js";
import { isProtectedSensitiveFile } from "./SecurityRules.js";
import type { ExtraWorkspaceToolContext } from "./WorkspaceToolsExtra.js";

export const OFFICE_EXTRA_WORKSPACE_TOOLS: ApiToolDefinition[] = [
  {
    name: "veloom_edit_pptx",
    kind: "edit",
    description:
      "Edit an existing PowerPoint (.pptx) presentation in place inside the current project while preserving slide masters, themes, images, and untouched slides.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative or absolute path to an existing .pptx file inside the project",
        },
        mode: {
          type: "string",
          enum: ["propose", "apply"],
          description:
            "Default 'propose' stages a non-destructive red/green diff draft for user review; 'apply' overwrites in place.",
        },
        rationale: { type: "string", description: "Short summary of why this edit is proposed" },
        ops: {
          type: "array",
          description:
            "Ordered operations: replace_text, update_slide, add_slide, delete_slide, update_shape_text, update_notes, move_slide, duplicate_slide, update_table_cell, replace_image",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: [
                  "replace_text",
                  "update_slide",
                  "add_slide",
                  "delete_slide",
                  "update_shape_text",
                  "update_notes",
                  "move_slide",
                  "duplicate_slide",
                  "update_table_cell",
                  "replace_image",
                ],
              },
              find: { type: "string" },
              replace: { type: "string" },
              replaceAll: { type: "boolean" },
              includeNotes: { type: "boolean" },
              slideNumbers: { type: "array", items: { type: "number" } },
              slideNumber: { type: "number" },
              afterSlide: { type: "number" },
              afterSlideNumber: { type: "number" },
              title: { type: "string" },
              subtitle: { type: "string" },
              bullets: { type: "array", items: { type: "string" } },
              notes: { type: "string" },
              matchText: {
                type: "string",
                description: "Existing shape text to match (for update_shape_text)",
              },
              newText: {
                type: "string",
                description: "Replacement shape text (for update_shape_text)",
              },
              occurrence: {
                type: "integer",
                description: "0-based occurrence index when multiple shapes match (for update_shape_text)",
              },
              fromSlide: {
                type: "number",
                description: "1-based source slide number (for move_slide)",
              },
              toSlide: {
                type: "number",
                description: "1-based destination slide number (for move_slide)",
              },
              tableIndex: { type: "integer", description: "0-based table index (for update_table_cell)" },
              rowIndex: { type: "integer", description: "0-based row index (for update_table_cell)" },
              colIndex: { type: "integer", description: "0-based column index (for update_table_cell)" },
              text: { type: "string", description: "New cell text (for update_table_cell)" },
              imageIndex: { type: "integer", description: "0-based image index (for replace_image)" },
              dataBase64: { type: "string", description: "Base64 encoded image data (for replace_image)" },
              mimeType: {
                type: "string",
                enum: ["image/png", "image/jpeg", "image/webp"],
                description: "Image MIME type (for replace_image)",
              },
            },
            required: ["op"],
          },
        },
      },
      required: ["path", "ops"],
    },
  },
  {
    name: "veloom_generate_mindmap",
    kind: "edit",
    description:
      "Generate an interactive Veloom MindMap (.vmap) file inside the current project from a root topic, hierarchical branches/nodes, or a Markdown bullet outline.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Output relative path inside the project (default under 待整理文件/, e.g. 待整理文件/产品路线图.vmap)",
        },
        title: { type: "string", description: "Root topic title" },
        rootNote: { type: "string", description: "Optional note on the root node" },
        markdown: {
          type: "string",
          description: "Optional Markdown heading/bullet outline converted into MindMap nodes",
        },
        branches: {
          type: "array",
          description: "Optional nested tree branches [{ label, note?, url?, filePath?, children? }]",
          items: { type: "object" },
        },
        nodes: {
          type: "array",
          description: "Optional flat nodes [{ id, parentId, label, note? }]",
          items: { type: "object" },
        },
        links: { type: "array", items: { type: "object" } },
        frames: { type: "array", items: { type: "object" } },
      },
      required: ["path", "title"],
    },
  },
];

export async function executeOfficeExtraWorkspaceTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ExtraWorkspaceToolContext
): Promise<ApiToolExecResult | null> {
  if (name === "veloom_edit_xlsx" || name === "veloom_edit_docx") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const ops = Array.isArray(args.ops) ? args.ops : [];
    if (!rawPath || ops.length === 0) {
      return { outputText: "请提供有效的文件路径 path 与非空的 ops 操作列表", isError: true };
    }
    const rawProt = isProtectedSensitiveFile(rawPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (rawProt.protected) {
      return { outputText: `拒绝修改受保护敏感文件（命中规则「${rawProt.matchedRule}」）`, isError: true };
    }
    const targetPath = await resolveProjectPath(ctx.projectRoot, rawPath);
    const resolvedProt = isProtectedSensitiveFile(targetPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (resolvedProt.protected) {
      return {
        outputText: `拒绝修改受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`,
        isError: true,
      };
    }
    const label = relative(ctx.projectRoot, targetPath);
    const grant = ctx.documentScopes?.get(targetPath);
    const recheck = await guardDocumentEdit(ctx.projectRoot, rawPath, targetPath, grant, ctx.signal);
    const empty = name === "veloom_edit_xlsx" && emptyAppendResult(ops);
    if (empty) return { isError: true, outputText: JSON.stringify({ ...empty, relativePath: label }) };
    const requestedMode =
      args.mode === "apply" || args.mode === "propose" ? args.mode : (ctx.defaultOfficeDraftMode ?? "apply");
    if (requestedMode === "propose") {
      if (!ctx.draftsDir)
        return { isError: true, outputText: "当前目录未关联工作台，无法暂存修订。原文件未修改。" };
      return stageOfficeEditDraft({
        tool: name,
        rawPath,
        ops,
        rationale: typeof args.rationale === "string" ? args.rationale : undefined,
        projectRoot: ctx.projectRoot,
        draftsDir: ctx.draftsDir,
        dataDir: ctx.dataDir,
        documentScopes: ctx.documentScopes,
        permissionPolicy: ctx.permissionPolicy,
        signal: ctx.signal,
        onDraftProposed: ctx.onDraftProposed,
      });
    }
    const formatLabel = name === "veloom_edit_xlsx" ? "Excel (" + extname(label) + ")" : "Word (.docx)";
    if (
      !(await ctx.permit({
        kind: "edit",
        title: `原地修改 ${formatLabel}：${label}`,
        summary: [label, await officeEditPreview(targetPath, ops)].filter(Boolean).join("\n"),
        file: { path: targetPath, create: false },
        permKey: `office_edit::${label}`,
        onceOnly: true,
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();
    await ctx.onBeforeWrite?.(targetPath);
    const res =
      name === "veloom_edit_xlsx"
        ? await editXlsxInPlace(targetPath, ops as XlsxEditOp[], recheck)
        : await editDocxInPlace(targetPath, ops as DocxEditOp[], recheck);
    if (!res.written && res.ok && "changedSheets" in res && !res.appliedOps)
      return {
        outputText: JSON.stringify({ ok: true, changed: false, relativePath: label, summary: res.summary }),
      };
    if (!res.written)
      return {
        isError: true,
        outputText: JSON.stringify({ ...res, ok: false, relativePath: label, changed: false }),
      };
    if (grant && ctx.documentScopes?.get(targetPath) === grant) Object.assign(grant, res.written);
    ctx.onWrite(targetPath);
    return {
      outputText: JSON.stringify({ ...res, relativePath: label }, null, 2),
      locations: [{ path: targetPath }],
    };
  }

  if (name === "veloom_edit_pptx") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const ops = Array.isArray(args.ops) ? args.ops : [];
    if (!rawPath || ops.length === 0) {
      return { outputText: "请提供有效的 .pptx 文件路径 path 与非空的 ops 操作列表", isError: true };
    }
    const rawProt = isProtectedSensitiveFile(rawPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (rawProt.protected) {
      return { outputText: `拒绝修改受保护敏感文件（命中规则「${rawProt.matchedRule}」）`, isError: true };
    }
    const targetPath = await resolveProjectPath(ctx.projectRoot, rawPath);
    const resolvedProt = isProtectedSensitiveFile(targetPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (resolvedProt.protected) {
      return {
        outputText: `拒绝修改受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`,
        isError: true,
      };
    }
    const label = relative(ctx.projectRoot, targetPath);
    const grant = ctx.documentScopes?.get(targetPath);
    const recheck = await guardDocumentEdit(ctx.projectRoot, rawPath, targetPath, grant, ctx.signal);
    const requestedMode =
      args.mode === "apply" || args.mode === "propose" ? args.mode : (ctx.defaultOfficeDraftMode ?? "apply");
    if (requestedMode === "propose") {
      if (!ctx.draftsDir)
        return { isError: true, outputText: "当前目录未关联工作台，无法暂存修订。原文件未修改。" };
      return stageOfficeEditDraft({
        tool: "veloom_edit_pptx",
        rawPath,
        ops,
        rationale: typeof args.rationale === "string" ? args.rationale : undefined,
        projectRoot: ctx.projectRoot,
        draftsDir: ctx.draftsDir,
        dataDir: ctx.dataDir,
        documentScopes: ctx.documentScopes,
        permissionPolicy: ctx.permissionPolicy,
        signal: ctx.signal,
        onDraftProposed: ctx.onDraftProposed,
      });
    }
    if (
      !(await ctx.permit({
        kind: "edit",
        title: `原地修改 PowerPoint (.pptx)：${label}`,
        summary: [label, await officeEditPreview(targetPath, ops)].filter(Boolean).join("\n"),
        file: { path: targetPath, create: false },
        permKey: `office_edit::${label}`,
        onceOnly: true,
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();
    await ctx.onBeforeWrite?.(targetPath);
    const res = await editPptxInPlace(targetPath, ops as PptxEditOp[], recheck);
    if (!res.written)
      return {
        isError: true,
        outputText: JSON.stringify({ ...res, ok: false, relativePath: label, changed: false }),
      };
    if (grant && ctx.documentScopes?.get(targetPath) === grant) Object.assign(grant, res.written);
    ctx.onWrite(targetPath);
    return {
      outputText: JSON.stringify({ ...res, relativePath: label }, null, 2),
      locations: [{ path: targetPath }],
    };
  }

  if (name === "veloom_generate_mindmap") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (!title) {
      return { outputText: "请提供中心主题 title", isError: true };
    }
    const normalized = resolveGeneratedDeliverableRelPath(rawPath, title, "思维导图", ".vmap");
    const rawProt = isProtectedSensitiveFile(normalized, ctx.permissionPolicy?.protectedFilePatterns);
    if (rawProt.protected) {
      return { outputText: `拒绝写入受保护敏感文件（命中规则「${rawProt.matchedRule}」）`, isError: true };
    }
    const targetPath = await resolveProjectPath(ctx.projectRoot, normalized, true);
    const resolvedProt = isProtectedSensitiveFile(targetPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (resolvedProt.protected) {
      return {
        outputText: `拒绝写入受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`,
        isError: true,
      };
    }
    const label = relative(ctx.projectRoot, targetPath);
    if (
      !(await ctx.permit({
        kind: "edit",
        title: `生成思维导图 (.vmap)：${label}`,
        summary: `${label}\n主题：${title}`,
        file: { path: targetPath, create: true },
        permKey: JSON.stringify(["office_generate", ctx.projectRoot, "vmap", label]),
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();
    const generated = generateMindMapJson({
      title,
      rootNote: typeof args.rootNote === "string" ? args.rootNote : undefined,
      markdown: typeof args.markdown === "string" ? args.markdown : undefined,
      branches: Array.isArray(args.branches)
        ? (args.branches as MindMapGenerationInput["branches"])
        : undefined,
      nodes: Array.isArray(args.nodes) ? (args.nodes as MindMapGenerationInput["nodes"]) : undefined,
      links: Array.isArray(args.links) ? (args.links as MindMapGenerationInput["links"]) : undefined,
      frames: Array.isArray(args.frames) ? (args.frames as MindMapGenerationInput["frames"]) : undefined,
    });
    const buf = Buffer.from(generated.json, "utf8");
    const safeTarget = await resolveProjectPath(ctx.projectRoot, targetPath, true);
    await mkdir(dirname(safeTarget), { recursive: true });
    const ext = extname(safeTarget);
    const stem = basename(safeTarget, ext);
    const dir = dirname(safeTarget);
    let uniqueTarget = safeTarget;
    for (let sequence = 1; ; sequence += 1) {
      const candidateName = sequence === 1 ? basename(safeTarget) : `${stem}-${sequence}${ext}`;
      const candidate = await resolveProjectPath(ctx.projectRoot, join(dir, candidateName), true);
      const exists = await lstat(candidate)
        .then(() => true)
        .catch((err) => (err as NodeJS.ErrnoException)?.code !== "ENOENT");
      if (!exists) {
        uniqueTarget = candidate;
        break;
      }
    }
    await ctx.onBeforeWrite?.(uniqueTarget);
    const savedPath = await createUniqueProjectFile(ctx.projectRoot, uniqueTarget, buf);
    const savedRel = relative(ctx.projectRoot, savedPath);
    ctx.onWrite(savedPath);
    return {
      outputText: JSON.stringify(
        { ok: true, format: "vmap", path: savedPath, relativePath: savedRel, bytes: buf.byteLength },
        null,
        2
      ),
      locations: [{ path: savedPath }],
    };
  }

  return null;
}
