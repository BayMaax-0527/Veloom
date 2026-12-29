import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { sanitizeProjectDirName } from "@veloom/shared/ProjectFiles.js";
import { BackupFileTransaction, type FileChange, safeSegment } from "./BackupFiles.js";
import { veloomLogger } from "./VeloomLogger.js";

export const inboxDate = /^\d{4}-\d{2}-\d{2}$/;
const assetPattern =
  /^assets\/(\d{4}-\d{2}-\d{2})\/(?:[a-f0-9]{64}|\d{6}-[a-f0-9]{6}-\d+)\.(?:png|jpe?g|webp|gif)$/i;
const documentPattern = /^assets\/(\d{4}-\d{2}-\d{2})\/[a-f0-9]{64}\.(?:txt|pdf|docx|xlsx|pptx)$/;
const locks = new Map<string, Promise<unknown>>();

export function withInboxLock<T>(dataDir: string, action: () => T | Promise<T>): Promise<T> {
  const key = resolve(dataDir);
  const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
  locks.set(key, next);
  return next.finally(() => {
    if (locks.get(key) === next) locks.delete(key);
  });
}

export function inboxScope(id: string): string {
  const scope = sanitizeProjectDirName(id);
  if (!safeSegment(scope)) throw new Error("收集库标识无效");
  return scope;
}

export function inboxAsset(path: string, date?: string): boolean {
  const match = assetPattern.exec(path) ?? documentPattern.exec(path);
  return !!match && (!date || match[1] === date);
}

/** Earlier snapshots use timestamp names and have no embedded digest. */
export function inboxAssetDigest(path: string): string | undefined {
  const stem = basename(path, extname(path));
  return /^[a-f0-9]{64}$/i.test(stem) ? stem.toLowerCase() : undefined;
}

export function matchesInboxAsset(path: string, bytes: Buffer): boolean {
  const digest = inboxAssetDigest(path);
  return !digest || createHash("sha256").update(bytes).digest("hex") === digest;
}

export function validInboxScope(scope: string) {
  return safeSegment(scope) && /^[a-zA-Z0-9._-]+$/.test(scope);
}

export function inboxArchiveName(name: string): boolean {
  const [base, scope, ...parts] = name.split("/");
  if (base !== "inbox" || !validInboxScope(scope)) return false;
  const leaf = parts.join("/");
  return /^\d{4}-\d{2}-\d{2}\.md$/.test(leaf) || inboxAsset(leaf);
}

export function portableInboxPath(value: unknown, scope: string): string | undefined {
  if (typeof value !== "string") return;
  const path = value.replace(/\\/g, "/");
  const match = path.match(
    /(?:^|\/)(inbox\/[a-zA-Z0-9._-]+\/(?:assets\/[^/]+\/[^/]+|\d{4}-\d{2}-\d{2}\.md))$/
  );
  const name = match?.[1] ?? `inbox/${scope}/${path}`;
  if (inboxArchiveName(name)) return name;
}

export function managedAsset(date: string, bytes: Buffer, extension: string): string {
  const ext = extension.toLowerCase().replace(/^\.jpeg$/, ".jpg");
  const rel = `assets/${date}/${createHash("sha256").update(bytes).digest("hex")}${ext}`;
  if (!inboxAsset(rel)) throw new Error("收集附件格式无效");
  return rel;
}

export type CaptureRole = "owner_note" | "external_clip";

export function formatCaptureHeading(params: {
  hm: string;
  label: "工作" | "个人";
  entryId: string;
  at: string;
  captureRole?: CaptureRole;
}): string {
  const roleSuffix = params.captureRole === "external_clip" ? " <!-- role=external_clip -->" : "";
  return `### ${params.hm} · ${params.label} <!-- ${params.entryId} --> <!-- at=${params.at} -->${roleSuffix}`;
}

// The first format has minute precision only. Keep matching it for backups and merged day files.
const entryHeading =
  /^### (\d{2}:\d{2})(?: · (工作|个人))? <!-- (cap_[a-f0-9]{12}) -->(?: <!-- at=((?:(?!-->)[^\r\n])*) -->)?(?: <!-- role=(owner_note|external_clip) -->)?[ \t]*\r?$/gm;

// A damaged closing comment is still a record boundary. Never append the following
// personal text to a preceding work entry. Escape pasted examples of either form.
const candidateHeading = /^###[ \t]+[^\r\n]*<!--[ \t]*cap_[^\r\n]*\r?$/gm;

export function escapeCaptureHeadings(text: string) {
  return text
    .replace(candidateHeading, (heading) => "\\" + heading)
    .replace(/^(?=!\[.*?\]\(assets\/|[-] (?:项目内文件|本地文件|已复制到项目目录))/gm, "\\");
}

export function dayEntries(
  markdown: string,
  strict = false
): Array<{
  id: string;
  at?: string;
  body: string;
  time: string;
  domain: "personal" | "work";
  captureRole?: CaptureRole;
}> {
  const heads = [...markdown.matchAll(entryHeading)];
  if (strict && [...markdown.matchAll(candidateHeading)].length !== heads.length) {
    throw new Error("收集记录分隔不完整，暂不合并或归纳当日内容");
  }
  return heads.map((head, index) => ({
    id: head[3],
    at: head[4],
    time: head[1],
    domain: head[2] === "个人" ? "personal" : "work",
    ...(head[5] ? { captureRole: head[5] as CaptureRole } : {}),
    body: markdown.slice(head.index!, heads[index + 1]?.index ?? markdown.length),
  }));
}

/** The frozen image belongs to this file row. Its original path never identifies a backup target. */
export function fileSnapshotLabel(rel: string): string {
  return " · 已留存图片快照：`" + rel + "`";
}

// These are app-managed originals. A Markdown pathname is never a read grant.
export function documentSnapshotLabel(rel: string, origin: string): string {
  return " · 已留存附件快照：`" + rel + "` <!-- origin=" + origin + " -->";
}

export function mapDayAssets(
  markdown: string,
  date: string,
  replace: (rel: string) => string,
  scope: "inbox" | "promote" = "inbox"
): string {
  const images = markdown.replace(
    /(!\[(?:\\.|[^\]\\\r\n])*\]\()(assets\/[^)\s]+)(\))/g,
    (match, start, rel, end) => (inboxAsset(rel, date) ? start + replace(rel) + end : match)
  );
  const files = images.replace(
    /^(- (?:项目内文件|本地文件|已复制到项目目录)[^\r\n]*) · 已留存附件快照：`(assets\/[^\s`]+)` <!-- origin=([a-f0-9]{64}) -->$/gm,
    (line, description, rel, origin) => {
      if (!inboxAsset(rel, date)) return line;
      if (scope === "promote") return description + " · 已留存附件快照";
      return description + documentSnapshotLabel(replace(rel), origin);
    }
  );
  return files.replace(
    /^(- (?:项目内文件|本地文件|已复制到项目目录)[^\r\n]*) · 已留存图片快照：`(assets\/[^\s`]+)`$/gm,
    (line, description, rel) => {
      if (!inboxAsset(rel, date)) return line;
      // Promoting a daily note never requests a second copy of a referenced local file.
      if (scope === "promote") return description + " · 已留存图片快照";
      return description + fileSnapshotLabel(replace(rel));
    }
  );
}

export function plannedFile(
  root: string,
  rel: string,
  contents: Buffer | string,
  createOnly = false
): FileChange {
  return {
    root,
    rel,
    contents: Buffer.isBuffer(contents) ? contents : Buffer.from(contents),
    executable: false,
    createOnly,
  };
}

export async function commitInboxFiles(changes: FileChange[]): Promise<void> {
  const tx = new BackupFileTransaction();
  let committed = false;
  let rolledBack = false;
  try {
    await tx.stageAsync(changes);
    tx.publish();
    committed = true;
  } finally {
    try {
      if (!committed) tx.rollback();
      rolledBack = true;
    } finally {
      if ((committed || rolledBack) && !(await tx.cleanup(!committed))) {
        veloomLogger.warn("quick-inbox", "收集箱文件事务已结束，仍有暂存区未移入废纸篓");
      }
    }
  }
}

export function uniqueProjectName(root: string, proposed: string, reserved: Set<string>): string {
  const name = basename(proposed).replace(/[\\:\x00-\x1f]/g, "_");
  if (!safeSegment(name)) throw new Error("项目文件名无效");
  const extension = extname(name);
  const stem = basename(name, extension);
  let sequence = 1;
  let candidate = name;
  while (
    reserved.has(candidate.normalize("NFC").toLowerCase()) ||
    lstatSync(join(root, candidate), { throwIfNoEntry: false })
  ) {
    candidate = `${stem}-${++sequence}${extension}`;
  }
  reserved.add(candidate.normalize("NFC").toLowerCase());
  return candidate;
}
