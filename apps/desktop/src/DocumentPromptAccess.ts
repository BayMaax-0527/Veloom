import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  documentIdentity,
  readStructuredDocument,
  type DocumentScope,
} from "@veloom/shared/DocumentReader.js";
import type { PromptAttachment } from "@veloom/shared/Types.js";
import { canonicalPathsEqualSync, isDirectCanonicalMatchAsync } from "@veloom/shared/WinFsHelpers.js";
import { transcodeHeicFileToJpegBuffer, type TranscodeHeicOptions } from "./HeicImageIntake.js";
import { isBlockedSensitiveHostPath } from "./SecurityRules.js";

export interface DocumentAccess {
  projectRoot: string;
  authorizedLocalPaths: Set<string>;
  assertInsideProject: (targetPath: string, projectRoot: string) => Promise<string>;
  dataDir?: string | null;
  protectedFilePatterns?: string[];
  signal?: AbortSignal;
}

export type DocumentVersion = Pick<NonNullable<PromptAttachment["documentRef"]>, "sourceId" | "revision">;

export function blockedPath(filePath: string, access: Partial<DocumentAccess>) {
  return isBlockedSensitiveHostPath({
    realTargetPath: filePath,
    dataDir: access.dataDir,
    allowedDataSubdirs: access.projectRoot ? [access.projectRoot] : [],
    protectedFilePatterns: access.protectedFilePatterns,
  }).blocked;
}

export function isAuthorizedLocalPath(authorizedLocalPaths: ReadonlySet<string>, candidate: string): boolean {
  if (authorizedLocalPaths.has(candidate)) return true;
  for (const entry of authorizedLocalPaths) {
    if (canonicalPathsEqualSync(entry, candidate)) return true;
  }
  return false;
}

// Never resolve a file from its display name. External grants are exact and
// cannot bypass a failed project assertion through an old symlink.
export async function resolveAttachmentPath(path: string, access: DocumentAccess) {
  access.signal?.throwIfAborted();
  let readablePath: string;
  let insideProject = true;
  try {
    readablePath = await access.assertInsideProject(path, access.projectRoot);
  } catch {
    if (!isAbsolute(path)) return null;
    const real = await realpath(path).catch(() => null);
    if (
      !real ||
      !(await isDirectCanonicalMatchAsync(path, real)) ||
      !isAuthorizedLocalPath(access.authorizedLocalPaths, real)
    )
      return null;
    readablePath = real;
    insideProject = false;
  }
  if (blockedPath(readablePath, access)) return null;
  const info = await stat(readablePath).catch(() => null);
  if (!info || (!info.isFile() && !info.isDirectory())) return null;
  return { readablePath, insideProject, info };
}

export function assertSameDocument(expected: DocumentVersion | undefined, current: DocumentVersion) {
  if (expected && (expected.sourceId !== current.sourceId || expected.revision !== current.revision)) {
    throw new Error("附件已变化或被替换，请重新选择文件。");
  }
}

// Keep only digests produced by the host. A renderer-provided payload must never
// become trusted just because its extension is HEIC. Cold history can re-transcode.
const recentJpegRevisions = new Map<string, string>();

export function imageMatchesSource(source: string, payload: string) {
  return payload === source || recentJpegRevisions.get(source) === payload;
}

export async function readHeicChatImage(filePath: string, options?: TranscodeHeicOptions) {
  const documentRef = await documentIdentity(filePath, options?.signal);
  const { buffer, mimeType, transcoded } = await transcodeHeicFileToJpegBuffer(filePath, options);
  if (transcoded) {
    const current = await documentIdentity(filePath, options?.signal);
    assertSameDocument(documentRef, current);
    recentJpegRevisions.set(documentRef.revision, createHash("sha256").update(buffer).digest("hex"));
    if (recentJpegRevisions.size > 256) recentJpegRevisions.delete(recentJpegRevisions.keys().next().value!);
  }
  return { documentRef, mimeType, size: buffer.byteLength, dataBase64: buffer.toString("base64") };
}

export function inlineVersion(
  item: PromptAttachment,
  content: string,
  encoding: BufferEncoding
): DocumentVersion {
  const revision = createHash("sha256").update(content, encoding).digest("hex");
  const sourceId = createHash("sha256")
    .update(JSON.stringify([item.kind, item.id, revision]))
    .digest("hex");
  return { sourceId, revision };
}

// Snapshot only the selected branch's independently readable local images.
// These paths are host-side pins, never credentials and never prompt metadata.
async function pinImages(
  access: DocumentAccess,
  item: PromptAttachment,
  filePath: string,
  insideProject: boolean,
  version: DocumentVersion
) {
  if (!/\.(?:md|markdown|html?|vmap|mindmap\.json)$/i.test(filePath)) return;
  const previous = item.documentRef?.imageRevisions;
  const targets = new Set<string>();
  const catalog = await readStructuredDocument({
    filePath,
    mode: "catalog",
    revision: version.revision,
    allowedNodeIds: item.nodeIds,
    onImageReference: (path) => targets.add(path),
    signal: access.signal,
  });
  assertSameDocument(version, catalog);
  const pins: Record<string, string> = {};
  for (const target of targets) {
    if (!insideProject && !isAuthorizedLocalPath(access.authorizedLocalPaths, target)) continue;
    const asset = await resolveAttachmentPath(target, access);
    if (!asset?.info.isFile()) continue;
    if (previous) {
      if (Object.hasOwn(previous, asset.readablePath))
        pins[asset.readablePath] = previous[asset.readablePath];
      continue;
    }
    try {
      pins[asset.readablePath] = (await documentIdentity(asset.readablePath, access.signal)).revision;
    } catch {
      access.signal?.throwIfAborted();
      // A missing asset is reported as unavailable when selecting images.
    }
  }
  return pins;
}

/** Pin versions before recording the turn. Historical entries do not grant access.
 * Keep an old revision as a guard so a same-name replacement cannot be read
 * as the old attachment. Fresh selections supersede that guard.
 */
export async function bindDocumentScopes(
  current: PromptAttachment[],
  access: DocumentAccess,
  historical: PromptAttachment[] = []
) {
  const scopes = new Map<string, DocumentScope>();
  const selected = new Set<string>();
  for (const item of historical) {
    if (
      !item.documentRef ||
      !item.path ||
      item.isDirectory ||
      (item.kind !== "file" && item.kind !== "image")
    )
      continue;
    const file = await resolveAttachmentPath(item.path, access);
    if (file?.info.isFile()) {
      const prev = scopes.get(file.readablePath);
      const mergedNodes =
        prev && prev.revision === item.documentRef.revision
          ? prev.allowedNodeIds && item.nodeIds
            ? [...new Set([...prev.allowedNodeIds, ...item.nodeIds])]
            : undefined
          : item.nodeIds?.slice();
      scopes.set(file.readablePath, {
        ...item.documentRef,
        allowedNodeIds: mergedNodes,
      });
    }
  }
  for (const item of current) {
    if (!item.path || item.isDirectory || (item.kind !== "file" && item.kind !== "image")) continue;
    const file = await resolveAttachmentPath(item.path, access);
    if (!file?.info.isFile()) continue;
    const ref = await documentIdentity(file.readablePath, access.signal);
    assertSameDocument(item.documentRef, ref);
    if (
      item.kind === "image" &&
      item.dataBase64 &&
      !imageMatchesSource(ref.revision, inlineVersion(item, item.dataBase64, "base64").revision)
    )
      throw new Error("图片已变化，请重新选择。");
    const imageRevisions = await pinImages(access, item, file.readablePath, file.insideProject, ref);
    item.documentRef = imageRevisions ? { ...ref, imageRevisions } : ref;
    const previous = selected.has(file.readablePath) ? scopes.get(file.readablePath) : undefined;
    if (previous && previous.revision !== ref.revision)
      throw new Error("同一附件在读取中发生变化，请重新选择文件。");
    const roots = previous
      ? previous.allowedNodeIds && item.nodeIds
        ? [...new Set([...previous.allowedNodeIds, ...item.nodeIds])]
        : undefined
      : item.nodeIds?.slice();
    scopes.set(file.readablePath, {
      ...ref,
      allowedNodeIds: roots,
      imageRevisions: previous?.imageRevisions
        ? { ...previous.imageRevisions, ...imageRevisions }
        : imageRevisions,
    });
    selected.add(file.readablePath);
  }
  return scopes;
}
