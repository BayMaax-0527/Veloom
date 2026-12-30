import { parentPort, workerData } from "node:worker_threads";
import { exportDatabase, readBackupDatabases } from "./BackupDatabase.js";
import { collectSnapshots } from "./BackupSnapshots.js";
import type { FileJob } from "./FileJob.js";

const job: FileJob = workerData.job;
if (job.type === "export") {
  const workspace = exportDatabase(job.root, {
    conversationScope: job.conversationScope,
    unredacted: job.unredacted,
    projectId: job.projectId,
  });
  const bytes = workspace ? new TextEncoder().encode(JSON.stringify(workspace)) : undefined;
  if (workspace && bytes) {
    const { tables, ...meta } = workspace;
    const snapshots = collectSnapshots(job.root, workspace, Boolean(job.unredacted));
    parentPort!.postMessage({ bytes, meta, ...snapshots }, [bytes.buffer]);
  } else parentPort!.postMessage(undefined);
} else if (job.type === "validate") {
  const view = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
  const entryName = job.entryName ?? "state/workspace.json";
  parentPort!.postMessage(readBackupDatabases(new Map([[entryName, view]])));
}
