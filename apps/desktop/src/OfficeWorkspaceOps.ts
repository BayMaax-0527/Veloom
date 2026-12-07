import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
  markdownToPptxSlides,
  type DocxGenerationInput,
  type PptxGenerationInput,
  type XlsxGenerationInput,
} from "../../../packages/shared/src/OfficeDeliverables.js";
import {
  BUILTIN_OFFICE_TEMPLATES,
  type OfficeTemplateItem,
} from "../../../packages/shared/src/OfficeTemplates.js";
import {
  createTextFile,
  isExistingFile,
  resolveProjectPath,
} from "../../../packages/shared/src/ProjectFiles.js";

export type OfficeDeliverableFormat = "docx" | "xlsx" | "pptx";

export interface GenerateOfficeRequest {
  projectRoot: string;
  format: OfficeDeliverableFormat;
  relativePath: string;
  title?: string;
  markdown?: string;
  docx?: DocxGenerationInput;
  xlsx?: XlsxGenerationInput;
  pptx?: PptxGenerationInput;
}

function ensureExtension(relPath: string, format: OfficeDeliverableFormat): string {
  const clean = relPath.trim().replace(/^\/+/, "");
  const expected = `.${format}`;
  if (!clean) return `deliverable-${Date.now()}${expected}`;
  return extname(clean).toLowerCase() === expected ? clean : `${clean}${expected}`;
}

export async function writeOfficeDeliverableToProject(
  req: GenerateOfficeRequest
): Promise<{ path: string; relativePath: string; bytes: number }> {
  const normalizedRel = ensureExtension(req.relativePath, req.format);
  const absPath = await resolveProjectPath(req.projectRoot, normalizedRel, true);
  await mkdir(dirname(absPath), { recursive: true });

  const fallbackTitle = req.title?.trim() || basename(normalizedRel, extname(normalizedRel));
  let buf: Buffer;
  if (req.format === "docx") {
    buf = await generateDocxBuffer(
      req.docx ?? {
        title: fallbackTitle,
        markdown: req.markdown ?? "",
        includeCover: true,
      }
    );
  } else if (req.format === "xlsx") {
    if (!req.xlsx || !Array.isArray(req.xlsx.sheets) || req.xlsx.sheets.length === 0) {
      throw new Error("生成 Excel (.xlsx) 需要提供至少一个工作表 (sheets)");
    }
    buf = await generateXlsxBuffer(req.xlsx);
  } else {
    buf = await generatePptxBuffer(
      req.pptx ?? markdownToPptxSlides(req.markdown ?? "", fallbackTitle)
    );
  }

  await writeFile(absPath, buf);
  return {
    path: absPath,
    relativePath: relative(req.projectRoot, absPath),
    bytes: buf.byteLength,
  };
}

function parseTemplateFrontmatter(raw: string, fallbackName: string): {
  name: string;
  category: string;
  description: string;
  defaultFormat: OfficeTemplateItem["defaultFormat"];
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) {
    return {
      name: fallbackName,
      category: "自定义模板",
      description: "空间自定义办公模板",
      defaultFormat: "markdown",
      body: raw,
    };
  }
  const head = match[1];
  const body = raw.slice(match[0].length);
  const pick = (key: string) => {
    const m = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(head);
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  };
  const fmt = pick("defaultFormat");
  const defaultFormat: OfficeTemplateItem["defaultFormat"] =
    fmt === "docx" || fmt === "xlsx" || fmt === "pptx" ? fmt : "markdown";
  return {
    name: pick("name") || fallbackName,
    category: pick("category") || "自定义模板",
    description: pick("description") || "空间自定义办公模板",
    defaultFormat,
    body: body.trimStart(),
  };
}

export async function listProjectOfficeTemplates(projectRoot: string): Promise<OfficeTemplateItem[]> {
  const safeRoot = await resolveProjectPath(projectRoot, projectRoot);
  const tplDir = join(safeRoot, ".veloom", "templates");
  const custom: OfficeTemplateItem[] = [];
  try {
    const entries = await readdir(tplDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:md|markdown|txt)$/i.test(entry.name)) continue;
      const fullPath = join(tplDir, entry.name);
      try {
        const info = await stat(fullPath);
        if (info.size > 512 * 1024) continue;
        const raw = await readFile(fullPath, "utf8");
        const stem = entry.name.replace(/\.(?:md|markdown|txt)$/i, "");
        const parsed = parseTemplateFrontmatter(raw, stem);
        custom.push({
          id: `custom:${entry.name}`,
          name: parsed.name,
          category: parsed.category,
          description: parsed.description,
          builtin: false,
          defaultFormat: parsed.defaultFormat,
          relativePath: relative(safeRoot, fullPath),
          content: parsed.body,
        });
      } catch {
        // skip unreadable template
      }
    }
  } catch {
    // .veloom/templates may not exist yet
  }
  return [...custom, ...BUILTIN_OFFICE_TEMPLATES];
}

export async function saveProjectOfficeTemplate(params: {
  projectRoot: string;
  name: string;
  content: string;
  description?: string;
  category?: string;
  defaultFormat?: OfficeTemplateItem["defaultFormat"];
}): Promise<OfficeTemplateItem> {
  const cleanName = params.name.trim();
  if (!cleanName) throw new Error("模板名称不能为空");
  const safeRoot = await resolveProjectPath(params.projectRoot, params.projectRoot);
  const tplDir = join(safeRoot, ".veloom", "templates");
  await mkdir(tplDir, { recursive: true });
  const slug = cleanName.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || `template-${Date.now()}`;
  const fileName = `${slug}.md`;
  const target = await resolveProjectPath(safeRoot, join(".veloom", "templates", fileName), true);
  const category = params.category?.trim() || "自定义模板";
  const description = params.description?.trim() || `${cleanName}（空间自定义模板）`;
  const defaultFormat = params.defaultFormat ?? "markdown";
  const fileText = [
    "---",
    `name: ${JSON.stringify(cleanName)}`,
    `category: ${JSON.stringify(category)}`,
    `description: ${JSON.stringify(description)}`,
    `defaultFormat: ${defaultFormat}`,
    "---",
    "",
    params.content.trimStart(),
  ].join("\n");
  await writeFile(target, fileText, "utf8");
  return {
    id: `custom:${fileName}`,
    name: cleanName,
    category,
    description,
    builtin: false,
    defaultFormat,
    relativePath: relative(safeRoot, target),
    content: params.content.trimStart(),
  };
}

export async function createFileFromOfficeTemplate(params: {
  projectRoot: string;
  templateId: string;
  targetDir?: string | null;
  fileName?: string;
}): Promise<{ path: string; relativePath: string }> {
  const templates = await listProjectOfficeTemplates(params.projectRoot);
  const tpl = templates.find((t) => t.id === params.templateId);
  if (!tpl) throw new Error("未找到指定办公模板");
  const safeRoot = await resolveProjectPath(params.projectRoot, params.projectRoot);
  const baseDir = params.targetDir
    ? await resolveProjectPath(safeRoot, params.targetDir)
    : safeRoot;
  const rawName = (params.fileName?.trim() || tpl.name).replace(/[\\/:*?"<>|]+/g, "_");
  const stem = rawName.replace(/\.md$/i, "");
  let dest = join(baseDir, `${stem}.md`);
  let seq = 2;
  while (await stat(dest).then(() => true).catch(() => false)) {
    dest = join(baseDir, `${stem}-${seq++}.md`);
  }
  const safeDest = await resolveProjectPath(safeRoot, dest, true);
  try {
    await createTextFile(safeDest, tpl.content);
  } catch (err) {
    if (isExistingFile(err)) throw new Error("目标文档已存在");
    throw err;
  }
  return {
    path: safeDest,
    relativePath: relative(safeRoot, safeDest),
  };
}
