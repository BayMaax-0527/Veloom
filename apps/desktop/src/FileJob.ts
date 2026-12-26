import { Worker } from "node:worker_threads";
import type {
  BackupConversationScope,
  SpreadsheetSearchLocation,
  SpreadsheetPreviewData,
} from "@veloom/shared/Types.js";
import type { XlsxGenerationInput } from "../../../packages/shared/src/OfficeDeliverables.js";
import type { readBackupDatabases } from "./BackupDatabase.js";

export type FileJob =
  | { type: "export"; root: string; conversationScope?: BackupConversationScope }
  | { type: "validate"; bytes: Uint8Array }
  | { type: "sheet"; ext: string; bytes: Uint8Array; target?: SpreadsheetSearchLocation }
  | { type: "generate"; input: XlsxGenerationInput };

interface Results {
  export: Uint8Array | undefined;
  validate: ReturnType<typeof readBackupDatabases>;
  sheet: SpreadsheetPreviewData;
  generate: Uint8Array;
}

// Each CPU-heavy operation has an isolated heap which is returned on exit.
// No worker owns a live write transaction or the user's credentials.
export function runFileJob<J extends FileJob>(job: J): Promise<Results[J["type"]]> {
  return new Promise((resolve, reject) => {
    const source = import.meta.url.endsWith(".ts");
    const entry = job.type === "generate" || job.type === "sheet" ? "SheetWorker" : "BackupWorker";
    const worker = new Worker(
      new URL(source ? "./WorkerSource.mjs" : "./" + entry + ".js", import.meta.url),
      {
        name: entry,
        execArgv: [],
        env: {},
        workerData: { entry, job },
      }
    );
    let result: Results[J["type"]] | undefined;
    let completed = false;
    worker.once("message", (value) => {
      result = value;
      completed = true;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0 || !completed) reject(new Error("文件处理进程意外退出"));
      else resolve(result as Results[J["type"]]);
    });
  });
}
