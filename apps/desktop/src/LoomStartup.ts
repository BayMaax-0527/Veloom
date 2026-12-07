import { existsSync } from "node:fs";
import { migrateLegacyChatReceipts } from "../../../packages/context-loom/src/ChatRevisions.js";
import { LoomKernel } from "../../../packages/context-loom/src/Kernel.js";
import { resolveLoomSpacePaths } from "../../../packages/context-loom/src/Schema.js";
import type { VeloomDatabase } from "./Database.js";

/** Called by the primary desktop instance before any IPC handler or scheduled job can dispatch. */
export function recoverLoomAtStartup(dataRoot: string, db: VeloomDatabase): void {
  for (const { id: projectId } of db.listProjects()) {
    if (!existsSync(resolveLoomSpacePaths(dataRoot, projectId).dbPath)) continue;
    let kernel: LoomKernel | undefined;
    try {
      kernel = new LoomKernel({ dataRoot, projectId });
      kernel.recoverInterruptedDispatches();
      migrateLegacyChatReceipts(kernel, (sessionId) =>
        db.getSession(sessionId)?.projectId === projectId ? db.listMessages(sessionId) : []
      );
    } catch (error) {
      console.error(`恢复项目 ${projectId} 的脉络状态失败`, error);
    } finally {
      kernel?.close();
    }
  }
}
