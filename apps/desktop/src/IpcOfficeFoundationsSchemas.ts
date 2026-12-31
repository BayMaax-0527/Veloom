import { surfaceCreateCalendarEvent, surfaceSendMail } from "@veloom/shared/surface/SurfaceStorage.js";
import { z } from "zod";

export const MAX_EXPORT_TABLE_COLUMNS = 100;
export const MAX_EXPORT_TABLE_ROWS = 5_000;
export const MAX_EXPORT_TABLE_CELL_CHARS = 32_000;
export const MAX_EXPORT_TABLE_TOTAL_CELLS = 50_000;
export const MAX_EXPORT_TABLE_TOTAL_CHARS = 12_000_000;
export const MAX_EXPORT_TABLE_TITLE_CHARS = 256;
export const MAX_EXPORT_PROJECT_ROOT_CHARS = 4_096;

const exportTableCellSchema = z.string().max(MAX_EXPORT_TABLE_CELL_CHARS);

export const exportMarkdownTableXlsxInputSchema = z
  .strictObject({
    headers: z.array(exportTableCellSchema).min(1).max(MAX_EXPORT_TABLE_COLUMNS),
    rows: z.array(z.array(exportTableCellSchema).max(MAX_EXPORT_TABLE_COLUMNS)).max(MAX_EXPORT_TABLE_ROWS),
    title: z.string().max(MAX_EXPORT_TABLE_TITLE_CHARS).optional(),
    projectRoot: z.string().max(MAX_EXPORT_PROJECT_ROOT_CHARS).nullish(),
    saveToSpace: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    let totalCells = val.headers.length;
    let totalChars = 0;
    for (const h of val.headers) totalChars += h.length;
    for (const row of val.rows) {
      totalCells += row.length;
      if (totalCells > MAX_EXPORT_TABLE_TOTAL_CELLS) {
        ctx.addIssue({
          code: "custom",
          message: `Table cell count exceeds limit (${MAX_EXPORT_TABLE_TOTAL_CELLS})`,
          path: ["rows"],
        });
        return;
      }
      for (const cell of row) {
        totalChars += cell.length;
        if (totalChars > MAX_EXPORT_TABLE_TOTAL_CHARS) {
          ctx.addIssue({
            code: "custom",
            message: `Table content size exceeds limit (${MAX_EXPORT_TABLE_TOTAL_CHARS} chars)`,
            path: ["rows"],
          });
          return;
        }
      }
    }
  });

const nonEmptyPathArg = z.string().min(1).max(MAX_EXPORT_PROJECT_ROOT_CHARS);

export const documentCompareRequestSchema = z.strictObject({
  projectRoot: nonEmptyPathArg,
  basePath: nonEmptyPathArg,
  targetPath: nonEmptyPathArg,
  sheetAlignMode: z.enum(["coordinate", "first_column_key"]).optional(),
});

export const mergeFilesToPdfInputSchema = z.strictObject({
  projectRoot: nonEmptyPathArg,
  filePaths: z.array(nonEmptyPathArg).min(2).max(64),
  outputFileName: z.string().max(256).optional(),
  targetDir: nonEmptyPathArg.nullish(),
});

export const packCleanZipInputSchema = z.strictObject({
  projectRoot: nonEmptyPathArg,
  paths: z.array(nonEmptyPathArg).min(1).max(200),
  outputFileName: z.string().max(256).optional(),
  targetDir: nonEmptyPathArg.nullish(),
});

export const OFFICE_FOUNDATIONS_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:files:exportMarkdownTableXlsx": z.tuple([exportMarkdownTableXlsxInputSchema]),
  "veloom:chat:revokeTempAttachmentPaths": z.tuple([z.array(nonEmptyPathArg).max(32)]),
  "veloom:files:inspectZipEntries": z.tuple([nonEmptyPathArg, nonEmptyPathArg]),
  "veloom:files:extractZipToSubfolder": z.tuple([nonEmptyPathArg, nonEmptyPathArg]),
  "veloom:surface:sendMail": z.tuple([surfaceSendMail]),
  "veloom:surface:createCalendarEvent": z.tuple([surfaceCreateCalendarEvent]),
  "veloom:files:compareDocuments": z.tuple([documentCompareRequestSchema]),
  "veloom:files:mergeFilesToPdf": z.tuple([mergeFilesToPdfInputSchema]),
  "veloom:files:packCleanZip": z.tuple([packCleanZipInputSchema]),
};
