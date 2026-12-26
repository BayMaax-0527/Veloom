import { runFileJob } from "./FileJob.js";
import { officeWorkerSemaphore } from "./LocalMediaLimiter.js";
import { basename, extname, relative } from "node:path";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
  needsStreamingWorkbook,
  markdownToPptxSlides,
  type DocxGenerationInput,
  type PptxGenerationInput,
  type XlsxGenerationInput,
} from "../../../packages/shared/src/OfficeDeliverables.js";
import { createUniqueProjectFile } from "../../../packages/shared/src/ProjectFiles.js";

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
    const input = req.xlsx;
    buf = needsStreamingWorkbook(input)
      ? Buffer.from(await officeWorkerSemaphore.run(() => runFileJob({ type: "generate", input })))
      : await generateXlsxBuffer(input);
  } else {
    buf = await generatePptxBuffer(req.pptx ?? markdownToPptxSlides(req.markdown ?? "", fallbackTitle));
  }

  const absPath = await createUniqueProjectFile(req.projectRoot, normalizedRel, buf);
  return {
    path: absPath,
    relativePath: relative(req.projectRoot, absPath),
    bytes: buf.byteLength,
  };
}
