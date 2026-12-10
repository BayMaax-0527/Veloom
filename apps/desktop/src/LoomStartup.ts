import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { migrateLegacyChatReceipts } from "../../../packages/context-loom/src/ChatRevisions.js";
import { LoomKernel } from "../../../packages/context-loom/src/Kernel.js";
import { migrateProjectLoom } from "../../../packages/context-loom/src/MigrateProjectLoom.js";
import { resolveLoomSpacePaths } from "../../../packages/context-loom/src/Schema.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import type { VeloomDatabase } from "./Database.js";

function recoverReceipts(kernel: LoomKernel, db: VeloomDatabase) {
  kernel.recoverInterruptedDispatches();
  migrateLegacyChatReceipts(kernel, (sessionId) => {
    const session = db.getSession(sessionId);
    return session && (kernel.projectId === GLOBAL_LOOM_ID || session.projectId === kernel.projectId)
      ? db.listMessages(sessionId) : [];
  });
}

// Older callers can still open a project kernel. Reconcile only journals that actually need recovery.
function needsProjectRecovery(file: string): boolean {
  const source = new DatabaseSync(file, { readOnly: true });
  try {
    return Boolean(source.prepare("SELECT 1 FROM loom_actions WHERE status='issued' LIMIT 1").get()
      || source.prepare(`SELECT 1 FROM loom_ingest_cursors WHERE source_key LIKE 'chat_session:%'
          AND cursor_value GLOB '[0-9]*' AND cursor_value NOT GLOB '*[^0-9]*' LIMIT 1`).get());
  } finally {
    source.close();
  }
}

/** Called by the primary desktop instance before any IPC handler or scheduled job can dispatch. */
export function recoverLoomAtStartup(dataRoot: string, db: VeloomDatabase): void {
  const projects = db.listProjects({ includeHidden: true }).filter((p) => p.id !== GLOBAL_LOOM_ID && existsSync(resolveLoomSpacePaths(dataRoot, p.id).dbPath))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!projects.length && !existsSync(resolveLoomSpacePaths(dataRoot, GLOBAL_LOOM_ID).dbPath)) return;
  let global: LoomKernel | undefined;
  try {
    global = new LoomKernel({ dataRoot, projectId: GLOBAL_LOOM_ID });
    for (const project of projects) {
      const paths = resolveLoomSpacePaths(dataRoot, project.id);
      let legacy: LoomKernel | undefined;
      try {
        if (needsProjectRecovery(paths.dbPath)) {
          legacy = new LoomKernel({ dataRoot, projectId: project.id });
          recoverReceipts(legacy, db);
        }
        const result = migrateProjectLoom(paths.spaceDir, global);
        for (const warning of result.warnings) console.warn(warning);
      } catch (error) {
        console.error(`迁移脉络 ${project.name} 失败，原库位于 ${paths.spaceDir}`, error);
      } finally {
        legacy?.close();
      }
    }
    recoverReceipts(global, db);
  } catch (error) {
    console.error("恢复全局脉络失败", error);
  } finally {
    global?.close();
  }
}
