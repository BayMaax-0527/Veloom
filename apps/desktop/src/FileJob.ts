import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { LegacyXlsNeedsSofficeError } from "@veloom/shared/LegacyXlsBiff8.js";
import type { XlsxGenerationInput } from "@veloom/shared/OfficeDeliverables.js";
import type {
  BackupConversationScope,
  SpreadsheetPreviewData,
  SpreadsheetSearchLocation,
} from "@veloom/shared/Types.js";
import type { readBackupDatabases } from "./BackupDatabase.js";
import { AsyncSemaphore } from "./LocalMediaLimiter.js";

export type FileJob =
  | {
      type: "export";
      root: string;
      conversationScope?: BackupConversationScope;
      unredacted?: boolean;
      projectId?: string;
    }
  | { type: "validate"; bytes: Uint8Array; entryName?: "state/workspace.json" | "state/project.json" }
  | { type: "cells"; ext: string; bytes: Uint8Array; limit: number }
  | { type: "sheet"; ext: string; bytes: Uint8Array; target?: SpreadsheetSearchLocation }
  | { type: "generate"; input: XlsxGenerationInput }
  | { type: "pdfPages"; bytes: Uint8Array; maxPages: number };

interface Results {
  export:
    | ({
        bytes: Uint8Array;
        meta: Omit<import("./BackupProjectScope.js").BackupSnapshot, "tables">;
      } & ReturnType<typeof import("./BackupSnapshots.js").collectSnapshots>)
    | undefined;
  validate: ReturnType<typeof readBackupDatabases>;
  cells: { text: string; location: SpreadsheetSearchLocation }[];
  sheet: SpreadsheetPreviewData;
  generate: Uint8Array;
  pdfPages: Array<{ number: number; text: string; totalPages: number }>;
}

const DEFAULT_FILE_JOB_TIMEOUT_MS = 120_000;
const fileJobSemaphore = new AsyncSemaphore(2);

function minimalWorkerEnv(sourceTree: boolean): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === "win32") {
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    if (sourceTree) {
      if (process.env.TEMP) env.TEMP = process.env.TEMP;
      if (process.env.TMP) env.TMP = process.env.TMP;
    }
  } else if (sourceTree && process.env.TMPDIR) {
    env.TMPDIR = process.env.TMPDIR;
  }
  return env;
}

function resolveWorkerScript(entry: "SheetWorker" | "BackupWorker"): { url: URL; useSourceLoader: boolean } {
  if (!import.meta.url.endsWith(".ts")) {
    return { url: new URL("./" + entry + ".js", import.meta.url), useSourceLoader: false };
  }
  if (process.env.VELOOM_PREFER_BUILT_WORKERS === "1") {
    const builtUrl = new URL("../../../dist/desktop/" + entry + ".js", import.meta.url);
    if (existsSync(fileURLToPath(builtUrl))) {
      return { url: builtUrl, useSourceLoader: false };
    }
  }
  return { url: new URL("./WorkerSource.mjs", import.meta.url), useSourceLoader: true };
}

// Each CPU-heavy operation has an isolated heap which is returned on exit.
// No worker owns a live write transaction or the user's credentials.
export function runFileJob<J extends FileJob>(
  job: J,
  timeoutMs = DEFAULT_FILE_JOB_TIMEOUT_MS
): Promise<Results[J["type"]]> {
  return fileJobSemaphore.run(
    () =>
      new Promise((resolve, reject) => {
        const entry =
          job.type === "generate" || job.type === "sheet" || job.type === "cells" || job.type === "pdfPages"
            ? "SheetWorker"
            : "BackupWorker";
        const { url, useSourceLoader } = resolveWorkerScript(entry);
        const worker = new Worker(url, {
          name: entry,
          execArgv: [],
          env: minimalWorkerEnv(useSourceLoader),
          resourceLimits: {
            maxOldGenerationSizeMb: entry === "SheetWorker" ? 256 : 512,
          },
          workerData: { entry, job },
        });
        let result: Results[J["type"]] | undefined;
        let completed = false;
        let settled = false;
        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          void worker.terminate().catch(() => {});
          if (err !== undefined) {
            reject(err);
          } else {
            resolve(result as Results[J["type"]]);
          }
        };
        const timer = setTimeout(() => {
          finish(new Error("文件处理进程超时"));
        }, timeoutMs);
        timer.unref?.();
        worker.once("message", (value) => {
          result = value;
          completed = true;
          finish();
        });
        worker.once("error", (err) => {
          // Worker errors retain their name but lose the subclass used by both XLS fallback paths.
          if (
            (job.type === "sheet" || job.type === "cells") &&
            job.ext === ".xls" &&
            err instanceof Error &&
            err.name === "LegacyXlsNeedsSofficeError"
          ) {
            finish(new LegacyXlsNeedsSofficeError(err.message));
          } else finish(err);
        });
        worker.once("exit", (code) => {
          if (settled) return;
          if (code !== 0 || !completed) finish(new Error("文件处理进程意外退出"));
          else finish();
        });
      })
  );
}
