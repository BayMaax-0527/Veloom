import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import type { BackupScope } from "../../../packages/shared/src/CoreTypes.js";

const MAGIC = Buffer.from([0x56, 0x4c, 0x4f, 0x4f, 0x4d, 0x45, 0x4e, 0x43, 0x01]); // "VLOOMENC\x01"
const MAX_HEADER_BYTES = 64 * 1024;
const AUTH_TAG_BYTES = 16;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const DEFAULT_SCRYPT_N = 65536;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const MIN_SCRYPT_N = 16384;
const MAX_SCRYPT_N = 262144;
const MAX_SCRYPT_MEM = 256 * 1024 * 1024;

export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

export interface EncryptedBackupHeader {
  format: "veloom-backup-encrypted-v1";
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  cipher: "aes-256-gcm";
  scope: BackupScope;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  createdAt: string;
}

function deriveKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, KEY_BYTES, { N, r, p, maxmem: MAX_SCRYPT_MEM }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export function isEncryptedBackupBuffer(buf: Buffer): boolean {
  return (
    buf.byteLength >= MAGIC.byteLength + 4 + AUTH_TAG_BYTES && buf.subarray(0, MAGIC.byteLength).equals(MAGIC)
  );
}

export function inspectEncryptedBackupHeader(buf: Buffer): {
  header: EncryptedBackupHeader;
  headerEndOffset: number;
} {
  if (!isEncryptedBackupBuffer(buf)) {
    throw new Error("不是有效的加密备份文件");
  }
  const headerLen = buf.readUInt32BE(MAGIC.byteLength);
  if (headerLen < 2 || headerLen > MAX_HEADER_BYTES) {
    throw new Error("加密备份文件头长度无效");
  }
  const headerStart = MAGIC.byteLength + 4;
  const headerEndOffset = headerStart + headerLen;
  if (buf.byteLength < headerEndOffset + AUTH_TAG_BYTES + 1) {
    throw new Error("加密备份文件已截断或损坏");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.subarray(headerStart, headerEndOffset).toString("utf8"));
  } catch {
    throw new Error("加密备份文件头格式损坏");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("加密备份文件头结构无效");
  }
  const h = parsed as Partial<EncryptedBackupHeader>;
  if (
    h.format !== "veloom-backup-encrypted-v1" ||
    h.kdf !== "scrypt" ||
    h.cipher !== "aes-256-gcm" ||
    typeof h.salt !== "string" ||
    typeof h.iv !== "string" ||
    typeof h.N !== "number" ||
    typeof h.r !== "number" ||
    typeof h.p !== "number" ||
    !Number.isInteger(h.N) ||
    h.N < MIN_SCRYPT_N ||
    h.N > MAX_SCRYPT_N ||
    (h.N & (h.N - 1)) !== 0 ||
    !Number.isInteger(h.r) ||
    h.r < 1 ||
    h.r > 16 ||
    !Number.isInteger(h.p) ||
    h.p < 1 ||
    h.p > 8
  ) {
    throw new Error("不支持的加密备份格式或参数");
  }
  const scope: BackupScope = h.scope === "project" ? "project" : "global";
  return {
    header: {
      format: h.format,
      kdf: h.kdf,
      N: h.N,
      r: h.r,
      p: h.p,
      salt: h.salt,
      iv: h.iv,
      cipher: h.cipher,
      scope,
      ...(typeof h.projectId === "string" ? { projectId: h.projectId } : {}),
      ...(typeof h.projectName === "string" ? { projectName: h.projectName } : {}),
      ...(typeof h.projectPath === "string" ? { projectPath: h.projectPath } : {}),
      createdAt: typeof h.createdAt === "string" ? h.createdAt : new Date(0).toISOString(),
    },
    headerEndOffset,
  };
}

export async function encryptBackupBuffer(
  plainZip: Buffer,
  passphrase: string,
  meta: {
    scope?: BackupScope;
    projectId?: string;
    projectName?: string;
    projectPath?: string;
    createdAt?: string;
  } = {}
): Promise<Buffer> {
  if (typeof passphrase !== "string" || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new Error(`加密口令长度至少需要 ${MIN_BACKUP_PASSPHRASE_LENGTH} 个字符`);
  }
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const header: EncryptedBackupHeader = {
    format: "veloom-backup-encrypted-v1",
    kdf: "scrypt",
    N: DEFAULT_SCRYPT_N,
    r: DEFAULT_SCRYPT_R,
    p: DEFAULT_SCRYPT_P,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    cipher: "aes-256-gcm",
    scope: meta.scope === "project" ? "project" : "global",
    ...(meta.projectId ? { projectId: meta.projectId } : {}),
    ...(meta.projectName ? { projectName: meta.projectName } : {}),
    ...(meta.projectPath ? { projectPath: meta.projectPath } : {}),
    createdAt: meta.createdAt ?? new Date().toISOString(),
  };
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(headerBuf.byteLength, 0);
  const aad = Buffer.concat([MAGIC, lenBuf, headerBuf]);

  const key = await deriveKey(passphrase, salt, header.N, header.r, header.p);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plainZip), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([aad, authTag, ciphertext]);
  } finally {
    key.fill(0);
  }
}

export async function decryptBackupBuffer(
  encryptedBuf: Buffer,
  passphrase: string
): Promise<{ zipBuffer: Buffer; header: EncryptedBackupHeader }> {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("请输入备份口令");
  }
  const { header, headerEndOffset } = inspectEncryptedBackupHeader(encryptedBuf);
  const salt = Buffer.from(header.salt, "base64");
  const iv = Buffer.from(header.iv, "base64");
  if (salt.byteLength !== SALT_BYTES || iv.byteLength !== IV_BYTES) {
    throw new Error("加密备份参数损坏");
  }
  const aad = encryptedBuf.subarray(0, headerEndOffset);
  const authTag = encryptedBuf.subarray(headerEndOffset, headerEndOffset + AUTH_TAG_BYTES);
  const ciphertext = encryptedBuf.subarray(headerEndOffset + AUTH_TAG_BYTES);

  const key = await deriveKey(passphrase, salt, header.N, header.r, header.p);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { zipBuffer: plain, header };
  } catch {
    throw new Error("口令不正确或备份文件已被篡改");
  } finally {
    key.fill(0);
  }
}
