// Source-tree runner. Packaged builds start the compiled worker directly.
import { workerData } from "node:worker_threads";
import { tsImport } from "tsx/esm/api";
if (workerData.entry === "BackupWorker") await tsImport("./BackupWorker.ts", import.meta.url);
else if (workerData.entry === "SheetWorker") await tsImport("./SheetWorker.ts", import.meta.url);
else throw new Error("未知的文件任务");
