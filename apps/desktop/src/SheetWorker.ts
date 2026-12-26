import { parentPort, workerData } from "node:worker_threads";
import type { FileJob } from "./FileJob.js";
import { generateXlsxBuffer } from "../../../packages/shared/src/OfficeDeliverables.js";
import { previewSpreadsheetBytes } from "./Spreadsheet.js";

const job: FileJob = workerData.job;
if (job.type === "sheet") {
  parentPort!.postMessage(await previewSpreadsheetBytes(Buffer.from(job.bytes), job.ext, job.target));
} else if (job.type === "generate") {
  const bytes = Uint8Array.from(await generateXlsxBuffer(job.input));
  parentPort!.postMessage(bytes, [bytes.buffer]);
}
