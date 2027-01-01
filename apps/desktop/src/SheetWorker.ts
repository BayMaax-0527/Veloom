import { parentPort, workerData } from "node:worker_threads";
import { generateXlsxBuffer } from "@veloom/shared/OfficeDeliverables.js";
import type { FileJob } from "./FileJob.js";
import { readPdfPagesFromBytes } from "./PdfPageTextExtractor.js";
import { previewSpreadsheetBytes, spreadsheetCellsFromBytes } from "./Spreadsheet.js";

const job: FileJob = workerData.job;
if (job.type === "sheet") {
  const view = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
  parentPort!.postMessage(await previewSpreadsheetBytes(view, job.ext, job.target));
} else if (job.type === "cells") {
  const view = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
  parentPort!.postMessage(await spreadsheetCellsFromBytes(view, job.ext, job.limit));
} else if (job.type === "pdfPages") {
  parentPort!.postMessage(await readPdfPagesFromBytes(job.bytes, job.maxPages));
} else if (job.type === "generate") {
  const bytes = Uint8Array.from(await generateXlsxBuffer(job.input));
  parentPort!.postMessage(bytes, [bytes.buffer]);
}
