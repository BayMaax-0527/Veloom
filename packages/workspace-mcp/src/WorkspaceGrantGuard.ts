import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { OfficeWrite } from "@veloom/shared/OfficeXmlHelpers.js";
import {
  isBlockedSensitiveHostPath,
  isContainedPath,
  isProtectedSensitiveFile,
} from "@veloom/shared/SecurityRules.js";
import { z } from "zod";

const projectRoot = process.env.VELOOM_PROJECT_ROOT;
const dataDir = process.env.VELOOM_DATA_DIR || null;
const authorizedPathsFile = process.env.VELOOM_AUTHORIZED_PATHS_FILE || "";

export const trustedExternalReadDirs: string[] = (() => {
  try {
    const parsed = process.env.VELOOM_TRUSTED_EXTERNAL_DIRS
      ? JSON.parse(process.env.VELOOM_TRUSTED_EXTERNAL_DIRS)
      : null;
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : [];
  } catch {
    return [];
  }
})();

const liveGrantSchema = z.object({
  turnId: z.string().optional(),
  documentScratchDir: z.string().min(1).optional(),
  privacyShield: z.boolean().optional(),
  blockRawCloudImages: z.boolean().optional(),
  planMode: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  paths: z.array(z.string().min(1)),
  scopes: z
    .record(
      z.string(),
      z.object({
        revision: z.string().min(1),
        sourceId: z.string().min(1).optional(),
        imageRevisions: z.record(z.string(), z.string().min(1)).optional(),
        allowedNodeIds: z.array(z.string().min(1)).nonempty().optional(),
      })
    )
    .optional(),
});

export type LiveWorkspaceGrants = z.infer<typeof liveGrantSchema>;

let currentTurn: string | undefined;
const writtenAttachments = new Map<string, { initial: string; written: OfficeWrite }>();

export async function readRawAuthorizedChatPaths(): Promise<LiveWorkspaceGrants> {
  // A live grant supersedes the old process snapshot. Missing or malformed state is a revocation.
  if (authorizedPathsFile) {
    try {
      const grants = liveGrantSchema.parse(JSON.parse(await readFile(authorizedPathsFile, "utf8")));
      if (currentTurn !== grants.turnId) {
        writtenAttachments.clear();
        currentTurn = grants.turnId;
      }
      return grants;
    } catch {
      throw new Error("本轮附件授权已失效，请重新选择");
    }
  }
  return liveGrantSchema.parse({ paths: JSON.parse(process.env.VELOOM_AUTHORIZED_CHAT_PATHS || "[]") });
}

export async function readLiveAuthorizedChatPaths(): Promise<LiveWorkspaceGrants> {
  const grants = await readRawAuthorizedChatPaths();
  for (const [target, update] of writtenAttachments) {
    const scope = grants.scopes?.[target];
    if (scope && JSON.stringify(scope) === update.initial) Object.assign(scope, update.written);
  }
  return grants;
}

export function getInitialWrittenAttachmentSnapshot(target: string, fallbackJson: string): string {
  return writtenAttachments.get(target)?.initial ?? fallbackJson;
}

export function recordWrittenAttachment(
  target: string,
  turnId: string | undefined,
  initial: string,
  written: OfficeWrite
): void {
  if (turnId && currentTurn === turnId) {
    writtenAttachments.set(target, { initial, written });
  }
}

const DEFAULT_MCP_PROTECTED_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa",
  "id_ed25519",
  "credentials.json",
];

export const protectedPatterns: string[] = (() => {
  try {
    const parsed = process.env.VELOOM_PROTECTED_FILE_PATTERNS
      ? JSON.parse(process.env.VELOOM_PROTECTED_FILE_PATTERNS)
      : null;
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string")
      ? parsed
      : DEFAULT_MCP_PROTECTED_PATTERNS;
  } catch {
    return DEFAULT_MCP_PROTECTED_PATTERNS;
  }
})();

export function assertNotProtectedMcpTarget(targetPath: string): void {
  const abs = projectRoot && !isAbsolute(targetPath) ? resolve(projectRoot, targetPath) : targetPath;
  const rRoot = projectRoot ? resolve(projectRoot) : "";
  const rData = dataDir ? resolve(dataDir) : "";
  const allowed = rRoot && rData && rRoot !== rData && isContainedPath(rRoot, rData) ? [rRoot] : [];
  const host = isBlockedSensitiveHostPath({
    realTargetPath: abs,
    dataDir,
    allowedDataSubdirs: allowed,
    protectedFilePatterns: protectedPatterns,
  });
  if (host.blocked) throw new Error(`拒绝访问或修改受保护敏感文件（${host.reason}）`);
  const check = isProtectedSensitiveFile(targetPath, protectedPatterns);
  if (check.protected) {
    throw new Error(`拒绝访问或修改受保护敏感文件（命中规则「${check.matchedRule}」）`);
  }
}

export async function assertNoBranchRestriction(): Promise<void> {
  const grant = await readLiveAuthorizedChatPaths();
  if (Object.values(grant.scopes ?? {}).some((scope) => (scope.allowedNodeIds?.length ?? 0) > 0)) {
    throw new Error("当前仅授权查看指定导图分支，请通过 veloom_read_document 读取授权分支内容");
  }
}
