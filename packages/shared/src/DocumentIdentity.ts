import { resolveProjectPath } from "./ProjectFiles.js";
import type { DocumentScope } from "./DocumentReadContract.js";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export async function documentStamp(filePath: string, publishedPath = filePath) {
  const info = await stat(filePath, { bigint: true });
  if (!info.isFile()) throw new Error("目标路径不是文件");
  const canonicalPublished = await realpath(publishedPath).catch(async (err) => {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return join(await realpath(dirname(publishedPath)), basename(publishedPath));
    }
    throw err;
  });
  const sourceId = createHash("sha256")
    .update(`${canonicalPublished}\0${info.dev}:${info.ino}:${info.birthtimeNs}`)
    .digest("hex");
  return { sourceId, stamp: `${sourceId}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` };
}

export async function documentIdentity(filePath: string, signal?: AbortSignal) {
  const { sourceId, stamp } = await documentStamp(filePath);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk);
  if ((await documentStamp(filePath)).stamp !== stamp) throw new Error("文件已变更，不能继续读取旧版本");
  return { sourceId, revision: hash.digest("hex") };
}

// Bind an approval to both the selected file and its contents, including a prior attachment grant.
export async function guardDocumentEdit(
  root: string,
  rawPath: string,
  target: string,
  grant?: DocumentScope,
  signal?: AbortSignal
) {
  if (grant?.allowedNodeIds) throw new Error("仅授权导图选区，无法改写原件");
  const before = await documentIdentity(target, signal);
  if (grant && ((grant.sourceId && grant.sourceId !== before.sourceId) || grant.revision !== before.revision))
    throw new Error("附件已变化，请重新选择");
  return async () => {
    signal?.throwIfAborted();
    const path = await resolveProjectPath(root, rawPath);
    const after = await documentIdentity(path, signal);
    if (path !== target || after.sourceId !== before.sourceId || after.revision !== before.revision)
      throw new Error("文件在确认期间已变化，请重新核对");
    signal?.throwIfAborted();
  };
}
