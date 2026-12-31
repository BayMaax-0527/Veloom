import { randomUUID } from "node:crypto";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type { LiveSessionEntry } from "./MainRuntime.js";

export async function writeAcpTurnAccess(entry: LiveSessionEntry): Promise<void> {
  if (!entry.authorizationFile) return;
  await writeStateJson(entry.authorizationFile, {
    paths: [...(entry.activeReplication?.paths ?? entry.activeAuthorizedPaths ?? [])],
    documentScratchDir: entry.activeReplication?.documentScratchDir,
    turnId: randomUUID(),
    scopes: Object.fromEntries(entry.activeDocumentScopes ?? []),
  });
}
