import { existsSync } from "node:fs";
import { migrateLegacyChatReceipts } from "../../../packages/context-loom/src/ChatRevisions.js";
import { LoomKernel } from "../../../packages/context-loom/src/Kernel.js";
import { resolveLoomSpacePaths } from "../../../packages/context-loom/src/Schema.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import type { VeloomDatabase } from "./Database.js";

/** Called by the primary desktop instance before any IPC handler or scheduled job can dispatch. */
export function recoverLoomAtStartup(dataRoot: string, db: VeloomDatabase): void {
  const loomIds = new Set<string>([GLOBAL_LOOM_ID, ...db.listProjects().map((p) => p.id)]);
  for (const loomId of loomIds) {
    if (!existsSync(resolveLoomSpacePaths(dataRoot, loomId).dbPath)) continue;
    let kernel: LoomKernel | undefined;
    try {
      kernel = new LoomKernel({ dataRoot, projectId: loomId });
      kernel.recoverInterruptedDispatches();
      migrateLegacyChatReceipts(kernel, (sessionId) => {
        const sess = db.getSession(sessionId);
        if (!sess) return [];
        if (loomId === GLOBAL_LOOM_ID || sess.projectId === loomId) return db.listMessages(sessionId);
        return [];
      });
    } catch (error) {
      console.error(`恢复脉络 ${loomId} 状态失败`, error);
    } finally {
      kernel?.close();
    }
  }
}
