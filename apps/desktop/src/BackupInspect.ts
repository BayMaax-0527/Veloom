import JSZip from "jszip";
import type { BackupScope } from "../../../packages/shared/src/CoreTypes.js";
import { inspectEncryptedBackupHeader, isEncryptedBackupBuffer } from "./BackupCrypto.js";

const MAX_INSPECT_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_INSPECT_MANIFEST_BYTES = 8 * 1024 * 1024;

export interface InspectedBackupMeta {
  encrypted: boolean;
  scope: BackupScope;
  schema?: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  createdAt?: string;
}

export async function inspectBackupBuffer(buf: Buffer): Promise<InspectedBackupMeta> {
  if (buf.byteLength > MAX_INSPECT_ARCHIVE_BYTES) {
    throw new Error("备份文件体积超过 256 MB 安全上限");
  }
  if (isEncryptedBackupBuffer(buf)) {
    const { header } = inspectEncryptedBackupHeader(buf);
    return {
      encrypted: true,
      scope: header.scope,
      schema: header.format,
      projectId: header.projectId,
      projectName: header.projectName,
      projectPath: header.projectPath,
      createdAt: header.createdAt,
    };
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buf, { checkCRC32: false });
  } catch (cause) {
    throw new Error("无法识别的备份文件格式，请选择 Veloom 备份包 (.zip / .vbackup)", { cause });
  }
  const manifestEntry = zip.file("manifest.json");
  if (!manifestEntry || manifestEntry.unsafeOriginalName !== "manifest.json") {
    throw new Error("备份包缺少有效的 manifest.json");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = manifestEntry.nodeStream("nodebuffer");
    stream.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_INSPECT_MANIFEST_BYTES) {
        stream.pause();
        reject(new Error("备份清单体积超过安全上限"));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  const manifest = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  const schema = typeof manifest.schema === "string" ? manifest.schema : "";
  if (
    schema !== "veloom-backup-v1" &&
    schema !== "veloom-backup-v2" &&
    schema !== "veloom-backup-v3" &&
    schema !== "veloom-project-backup-v1"
  ) {
    throw new Error("不支持的备份格式版本");
  }
  const scope: BackupScope =
    schema === "veloom-project-backup-v1" || manifest.scope === "project" ? "project" : "global";
  return {
    encrypted: false,
    scope,
    schema,
    ...(typeof manifest.projectId === "string" ? { projectId: manifest.projectId } : {}),
    ...(typeof manifest.projectName === "string" ? { projectName: manifest.projectName } : {}),
    ...(typeof manifest.projectPath === "string" ? { projectPath: manifest.projectPath } : {}),
    ...(typeof manifest.createdAt === "string" ? { createdAt: manifest.createdAt } : {}),
  };
}
