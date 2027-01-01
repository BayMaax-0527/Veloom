import { constants, lstat, open } from "node:fs/promises";
import { extname } from "node:path";
import {
  type Binding,
  check,
  hash,
  key,
  type Original,
  type ReadIndex,
} from "@veloom/context-loom/core/Contracts.js";
import type { CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import { resolveUnder } from "./BackupFiles.js";

async function readFileNoFollowAsync(filePath: string): Promise<Buffer | undefined> {
  const fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!fh) return undefined;
  try {
    return await fh.readFile();
  } finally {
    await fh.close().catch(() => {});
  }
}

import { type LocalRead, nativeCaptureRead, type VisualRead } from "./CoreCaptureVision.js";
import { maxOfficeBytes, officeTypes, readOfficeText } from "./CoreOffice.js";
import { inboxAsset, inboxAssetDigest, matchesInboxAsset } from "./QuickInboxStorage.js";

type Attachment = { rel: string; origin?: string; captureDocument?: Original["captureDocument"] };

// Decode the app-generated fileDescription row, never a path copied from the note.
// QuickInbox escapes these rows in pasted text. The existing snapshot remains the read target.
function capturedMarkdown(line: string): Original["captureDocument"] {
  const [label, path, workspace, root, id, absolute] = line.split("\x60");
  if (
    label !== "- 项目内文件：" ||
    workspace !== "（原地引用） · 工作区：" ||
    !root ||
    !id?.startsWith("（") ||
    !id.endsWith("） · 原路径：") ||
    !path ||
    !/\.(md|markdown)$/i.test(path)
  )
    return;
  const projectId = id.slice(1, -"） · 原路径：".length);
  if (!projectId || !absolute || !absolute.replaceAll("\\", "/").endsWith("/" + path)) return;
  return { projectId, relativePath: path };
}
type Decoded = { text: string; partial: boolean; visual?: boolean };
export interface CaptureBudget {
  images: number;
  documents: number;
  sent: number;
  bytes: number;
}
export interface CaptureOptions {
  mode?: CoreSelection["captureAttachments"];
  exportOrigins?: ReadonlySet<string>;
  local?: LocalRead;
  visual?: VisualRead;
  engine?: string;
  budget?: CaptureBudget;
}

/** No pathname, caption or document name may stand in for the content. Only
 * generated, digest-addressed originals within this collector's day are eligible. */
export function captureBody(body: string, day: string) {
  const assets: Attachment[] = [];
  let missing = false;
  const content = body
    .replace(/^!\[.*?\]\(assets\/.+$|^- (?:项目内文件|本地文件|已复制到项目目录).*/gm, (line) => {
      const shot = /^!\[(?:\\.|[^\]\\\r\n])*\]\((assets\/[^)\s]+)\)$/.exec(line);
      const image = / · 已留存图片快照：`(assets\/[^\s`]+)`$/.exec(line);
      const file = / · 已留存附件快照：`(assets\/[^\s`]+)` <!-- origin=([a-f0-9]{64}) -->$/.exec(line);
      const rel = (shot ?? image ?? file)?.[1];
      if (
        rel &&
        inboxAsset(rel, day) &&
        inboxAssetDigest(rel) &&
        assets.length < 14 &&
        !!file === /\.(?:txt|docx|pptx|xlsx|pdf)$/.test(rel)
      )
        assets.push({
          rel,
          origin: file?.[2],
          ...(file && body.includes("veloom-audio:") ? { captureDocument: capturedMarkdown(line) } : {}),
        });
      else missing = true;
      return "";
    })
    .trim();
  const doc = assets[0]?.captureDocument;
  // Bind the note itself only for the generated single-document capture.
  if (assets.length !== 1 || !doc || content.split("\n", 2)[1] !== "来源路径：" + doc.relativePath) {
    for (const asset of assets) delete asset.captureDocument;
  }
  return { content, assets, missing };
}

function isImage(bytes: Buffer) {
  return (
    bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
    bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ||
    /^GIF8[79]a/.test(bytes.toString("ascii", 0, 6)) ||
    (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
  );
}

/** One instance per authorized source and listing, sharing an optional run-level budget across domains. */
export class CaptureAttachments {
  private readonly seen = new Set<string>();
  private readonly budget: CaptureBudget;
  constructor(private readonly options: CaptureOptions) {
    this.budget = options.budget ?? { images: 0, documents: 0, sent: 0, bytes: 0 };
  }

  private async decode(rel: string, bytes: Buffer, signal: AbortSignal): Promise<Decoded> {
    if (rel.endsWith(".txt")) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
      check(!text.includes("\0"), "附件没有可用正文");
      return { text: text.slice(0, 128000), partial: text.length > 128000 };
    }
    const pdf = rel.endsWith(".pdf");
    if (officeTypes.test(rel)) {
      try {
        const extracted = await readOfficeText(rel, bytes, signal, { skipPdfOcr: true });
        // If a PDF yielded only a tiny watermark/empty text (<40 chars), fall through to OCR
        if (!pdf || extracted.text.trim().length >= 40) return extracted;
      } catch (error) {
        signal.throwIfAborted();
        if (!pdf || bytes.toString("ascii", 0, 5) !== "%PDF-") throw error;
      }
    } else check(isImage(bytes), "未知图片格式");
    check(++this.budget.images <= 12, "本轮图片读取已达上限");
    const read = await (this.options.local ?? nativeCaptureRead)(bytes, pdf, signal);
    signal.throwIfAborted();
    if (
      read.partial &&
      read.preview &&
      this.options.mode === "vision" &&
      this.options.visual &&
      ++this.budget.sent <= 2
    ) {
      try {
        const res = await this.options.visual(
          read.preview,
          AbortSignal.any([signal, AbortSignal.timeout(18000)])
        );
        signal.throwIfAborted();
        const firstText = (typeof res === "string" ? res : res.text).trim();
        const incomplete = typeof res === "string" ? false : res.partial;
        let merged = firstText;
        if (pdf && read.text) {
          const restMatch = /(?:^|\n\n)(第 [2-9]\d* 页\n[\s\S]*)$/.exec(read.text);
          if (restMatch?.[1]) {
            const pageOne = /^第 1 页\b/.test(firstText) ? firstText : `第 1 页\n${firstText}`;
            merged = `${pageOne}\n\n${restMatch[1].trim()}`;
          }
        }
        return {
          text: merged.slice(0, 128000),
          partial: pdf || incomplete || merged.length > 128000,
          visual: true,
        };
      } catch {
        signal.throwIfAborted();
      }
    }
    return { text: read.text, partial: read.partial };
  }

  async collect(
    binding: Binding,
    dir: string,
    day: string,
    entry: { when: string; object: string; assets: Attachment[] },
    active: Map<string, ReadIndex[number]>,
    signal: AbortSignal,
    items: Original[],
    unchanged: string[],
    gaps: string[]
  ) {
    const { mode, exportOrigins, engine } = this.options;
    if (!entry.assets.length) return;
    if (!mode) {
      gaps.push(day + " · 附件仅保留在收集箱，未授权读取");
      return;
    }
    for (const asset of entry.assets) {
      signal.throwIfAborted();
      const digest = inboxAssetDigest(asset.rel)!;
      const object = "asset:" + key(digest, extname(asset.rel));
      if (this.seen.has(object)) continue;
      try {
        check(!asset.origin || !exportOrigins?.has(asset.origin), "导出副本不能作为原件");
        const path = resolveUnder(dir, asset.rel);
        const before = await lstat(path);
        check(
          before.isFile() &&
            before.nlink === 1 &&
            before.size > 0 &&
            before.size <= 15 * 1024 * 1024 &&
            (!asset.origin || before.size <= maxOfficeBytes),
          "无效附件"
        );
        const stamp =
          "capture-v1:" +
          hash(object, entry.object, entry.when, mode, mode === "vision" ? engine : "") +
          (asset.captureDocument ? ":" + hash(asset.captureDocument) : "");
        const known = active.get(object);
        const bytes = await readFileNoFollowAsync(path);
        const after = await lstat(resolveUnder(dir, asset.rel));
        check(
          bytes &&
            after.nlink === 1 &&
            before.ino === after.ino &&
            before.ctimeMs === after.ctimeMs &&
            bytes.length === before.size &&
            matchesInboxAsset(asset.rel, bytes),
          "快照已变化"
        );
        if (known && (known.stamp === stamp || known.stamp === stamp + ":partial")) {
          this.seen.add(object);
          unchanged.push(known.id);
          if (known.stamp !== stamp) gaps.push(day + " · 附件仅提取了部分内容");
          continue;
        }
        check(
          ++this.budget.documents <= 24 && (this.budget.bytes += bytes.length) <= 32 * 1024 * 1024,
          "本轮附件读取已达上限"
        );
        const result = await this.decode(asset.rel, bytes, signal);
        signal.throwIfAborted();
        const text = result.text.trim();
        check(text && !text.includes("\0") && text.length <= 128000, "附件缺少可靠正文");
        const actor = result.visual ? "收集附件 · 模型转录" : "收集附件";
        const version = hash(text, stamp, actor, result.partial);
        items.push({
          object,
          version,
          when: entry.when,
          origin: key(binding.source, object),
          stamp: stamp + (result.partial ? ":partial" : ""),
          actor,
          locator: day + "#" + entry.object,
          title: day + " 收集附件",
          ...(asset.captureDocument ? { captureDocument: asset.captureDocument } : {}),
          text,
        });
        this.seen.add(object);
        if (result.partial) gaps.push(day + " · 附件仅提取了部分内容");
      } catch {
        signal.throwIfAborted();
        gaps.push(day + " · 附件未能可靠读取，原记录保留在收集箱");
      }
    }
  }
}
