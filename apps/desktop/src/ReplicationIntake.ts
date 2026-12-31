import { readFile } from "node:fs/promises";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_ARCHIVE_BYTES,
  readBoundedZipText,
} from "@veloom/shared/SafeOfficeZip.js";
import type { PromptAttachment } from "@veloom/shared/Types.js";

// This is only a role suggestion. Unsupported or oversized packages still go
// through the normal attachment and Python paths without any format conversion.
export async function readReplicationStructure(
  path: string,
  size: number
): Promise<PromptAttachment["replicationStructure"]> {
  if (size > MAX_OFFICE_ARCHIVE_BYTES) return null;
  try {
    const zip = await loadBoundedOfficeZip(await readFile(path));
    const reportObjects =
      zip.file(
        /^(?:xl|word|ppt)\/(?:(?:drawings\/)?charts\/chart(?:Ex)?\d+|pivotTables\/pivotTable\d+)\.xml$/i
      ).length > 0;
    const sheets = zip.file(/^xl\/worksheets\/[^/]+\.xml$/i);
    const multipleSheets = sheets.length > 1;
    let linkedSheets = false;
    let summaryFormulas = false;
    if (sheets.length) {
      const tracker = { totalUncompressedBytes: 0 };
      for (const sheet of sheets) {
        // Read small summary parts. A large detail sheet need not be inflated
        // during a drag just to infer the most likely reference workbook.
        const xml = await readBoundedZipText(sheet, tracker, 1024 * 1024).catch(() => "");
        if (
          /<(?:\w+:)?f(?:\s[^>]*)?>\s*(?:SUM(?:IFS?)?|SUBTOTAL|AGGREGATE|COUNT(?:IFS?)?|AVERAGE(?:IFS?)?)\s*\([^<]*:/iu.test(
            xml
          )
        )
          summaryFormulas = true;
        if (multipleSheets && /<(?:\w+:)?f(?:\s[^>]*)?>[^<]*!/u.test(xml)) {
          linkedSheets = true;
          break;
        }
      }
    }
    return { linkedSheets, reportObjects, multipleSheets, ...(summaryFormulas ? { summaryFormulas } : {}) };
  } catch {
    return null;
  }
}
