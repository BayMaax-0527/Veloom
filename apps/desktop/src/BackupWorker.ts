import { parentPort, workerData } from "node:worker_threads";
import { exportDatabase, readBackupDatabases } from "./BackupDatabase.js";
import type { FileJob } from "./FileJob.js";

const job: FileJob = workerData.job;
if (job.type === "export") {
  const workspace = exportDatabase(job.root, { conversationScope: job.conversationScope });
  const bytes = workspace ? new TextEncoder().encode(JSON.stringify(workspace)) : undefined;
  parentPort!.postMessage(bytes, bytes ? [bytes.buffer] : []);
} else if (job.type === "validate") {
  parentPort!.postMessage(readBackupDatabases(new Map([["state/workspace.json", Buffer.from(job.bytes)]])));
}
