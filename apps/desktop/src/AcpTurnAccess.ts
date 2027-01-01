import { randomUUID } from "node:crypto";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type { LiveSessionEntry } from "./MainRuntime.js";
import { getAcpPiiUnmasker } from "./TurnPrivacyRouter.js";

export async function writeAcpTurnAccess(entry: LiveSessionEntry): Promise<void> {
  if (!entry.authorizationFile) return;
  const shieldActive = Boolean(getAcpPiiUnmasker(entry)?.shield);
  await writeStateJson(entry.authorizationFile, {
    paths: [...(entry.activeReplication?.paths ?? entry.activeAuthorizedPaths ?? [])],
    documentScratchDir: entry.activeReplication?.documentScratchDir,
    turnId: randomUUID(),
    scopes: Object.fromEntries(entry.activeDocumentScopes ?? []),
    privacyShield: shieldActive,
    blockRawCloudImages: Boolean(entry.activeBlockRawCloudImages || shieldActive),
    planMode: Boolean(entry.activePlanMode),
    readOnly: Boolean(entry.activeTaskAccess?.readOnly),
  });
}
