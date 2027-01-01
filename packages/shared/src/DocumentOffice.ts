import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DOMParser } from "@xmldom/xmldom";
import type JSZip from "jszip";
import { type DocumentContent, type DocumentReadOptions, selectPages } from "./DocumentReadContract.js";
import { createPlatformAdapter, platformAdapter } from "./PlatformAdapter.js";
import { loadBoundedOfficeZip, readBoundedZipBuffer, readBoundedZipText } from "./SafeOfficeZip.js";
import { moveToSystemTrash } from "./SafeTrash.js";
import { runSofficeProcessIsolated } from "./SofficeRunner.js";
import { readEnvPath } from "./WinFsHelpers.js";

const execFileAsync = promisify(execFile);

function elements(root: Element, name: string) {
  return Array.from(root.getElementsByTagNameNS("*", name));
}
function attr(element: Element | undefined, name: string): string {
  if (!element) return "";
  return (
    Array.from(element.attributes).find(
      (a) =>
        a.localName === name &&
        (name !== "id" || a.prefix === "r" || a.namespaceURI?.endsWith("/relationships"))
    )?.value ?? ""
  );
}
function ancestor(el: Element, name: string): Element | undefined {
  for (let node = el.parentNode; node; node = node.parentNode) {
    if (node.nodeType === 1 && (node as Element).localName === name) return node as Element;
  }
}
function paragraph(el: Element) {
  return elements(el, "*")
    .map((child) => {
      if (ancestor(child, "p") !== el) return "";
      if (child.localName === "t") return child.textContent ?? "";
      if (child.localName === "br") return "\n";
      if (child.localName === "tab") return "\t";
      return "";
    })
    .join("");
}

class Parts {
  readonly tracker = { totalUncompressedBytes: 0 };
  private imageNumber = 0;
  private readonly cache = new Map<string, Buffer>();
  constructor(
    readonly zip: JSZip,
    private readonly content: DocumentContent
  ) {}
  async xml(path: string) {
    const file = this.zip.file(path);
    if (!file) throw new Error(`缺少部件 ${path}`);
    const text = await readBoundedZipText(file, this.tracker);
    const fail = () => {
      throw new Error(`无效的 XML 部件 ${path}`);
    };
    if (/<!doctype/i.test(text)) fail();
    return new DOMParser({ errorHandler: { warning: fail, error: fail, fatalError: fail } }).parseFromString(
      text,
      "application/xml"
    ).documentElement;
  }
  async relations(path: string) {
    const rels = new Map<string, { path: string; type: string }>();
    const dir = posix.dirname(path);
    const entry = posix.join(dir, "_rels", posix.basename(path) + ".rels");
    if (!this.zip.file(entry)) return rels;
    for (const rel of elements(await this.xml(entry), "Relationship")) {
      const id = attr(rel, "Id"),
        target = attr(rel, "Target");
      if (!id || !target || attr(rel, "TargetMode") === "External" || /^(?:\w+:|\/\/)/.test(target)) continue;
      let decoded = target;
      try {
        decoded = decodeURI(target);
      } catch {
        // Keep raw target if it contains unescaped literal %
      }
      const normalized = decoded.startsWith("/")
        ? posix.normalize(decoded).replace(/^\/+/, "")
        : posix.normalize(posix.join(dir, decoded));
      rels.set(id, { path: normalized, type: attr(rel, "Type") });
    }
    return rels;
  }
  private async media(path: string) {
    const existing = this.cache.get(path);
    if (existing) return existing;
    const entry = this.zip.file(path);
    if (!entry) throw new Error("内嵌图片不存在");
    const buffer = await readBoundedZipBuffer(entry, this.tracker, 10 * 1024 * 1024);
    this.cache.set(path, buffer);
    return buffer;
  }
  figures(
    root: Element,
    rels: Map<string, { path: string; type: string }>,
    labelFor: (el: Element) => string | undefined,
    page?: number
  ) {
    for (const img of elements(root, "*")) {
      if (img.localName !== "blip" && img.localName !== "imagedata") continue;
      const number = ++this.imageNumber;
      const label = labelFor(img);
      if (!label) continue;
      const rel = rels.get(attr(img, "embed") || attr(img, "id"));
      this.content.figures.push({
        number,
        label,
        page,
        load: async () => {
          if (!rel?.type.endsWith("/image")) throw new Error("图片为外链或资源关系失效");
          return this.media(rel.path);
        },
      });
    }
  }
}

async function word(opts: DocumentReadOptions, parts: Parts, content: DocumentContent) {
  const path = "word/document.xml";
  const root = await parts.xml(path);
  const tables = new Map(elements(root, "tbl").map((el, i) => [el, i + 1]));
  const rows = new Map<Element, string>();
  for (const [table, n] of tables) {
    elements(table, "tr").forEach((tr, i) => {
      elements(tr, "tc").forEach((tc, j) => {
        rows.set(tc, `table:${n}/R${i + 1}C${j + 1}`);
      });
    });
  }
  const styles = new Map<string, number>();
  if (parts.zip.file("word/styles.xml")) {
    for (const style of elements(await parts.xml("word/styles.xml"), "style")) {
      const outline = attr(elements(style, "outlineLvl")[0], "val");
      const level = outline
        ? Number(outline) + 1
        : Number(/^heading\s*(\d+)$/i.exec(attr(elements(style, "name")[0], "val"))?.[1]);
      if (level > 0 && level <= 9) styles.set(attr(style, "styleId"), level);
    }
  }
  const paragraphs = elements(root, "p").map((p, i) => {
    const style = attr(elements(p, "pStyle")[0], "val");
    const level = styles.get(style) ?? Number(/^heading\s*(\d+)$/i.exec(style)?.[1]);
    const table = ancestor(p, "tbl");
    const cell = ancestor(p, "tc");
    const text = paragraph(p);
    return {
      p,
      number: i + 1,
      level,
      table: table && tables.get(table),
      location: `paragraph:${i + 1}${cell ? " " + rows.get(cell) : ""}`,
      text,
    };
  });
  let start = opts.startParagraph ?? 1;
  let end = opts.endParagraph ?? paragraphs.length;
  if (opts.heading) {
    const hits = paragraphs.filter(
      (p) => p.level && p.text.trim() === opts.heading && p.number >= start && p.number <= end
    );
    if (hits.length !== 1) throw new Error("标题不存在或重复，请使用段落号定位");
    const hit = hits[0];
    start = hit.number;
    const next = paragraphs.find((p) => p.number > start && p.level && p.level <= hit.level);
    if (next) end = Math.min(end, next.number - 1);
  }
  if (start > end || end > paragraphs.length || (opts.table && opts.table > tables.size))
    throw new Error("段落或表格超出原件范围");
  content.location = `paragraphs:${start}-${end}${opts.table ? " table:" + opts.table : ""}`;
  content.catalog.push(`${paragraphs.length} paragraphs, ${tables.size} tables`);
  const selected = new Map<Element, string>();
  const lines: string[] = [];
  for (const p of paragraphs) {
    if (p.number < start || p.number > end || (opts.table && opts.table !== p.table)) continue;
    selected.set(p.p, p.location);
    if (p.level) content.catalog.push(`${p.location} H${p.level} ${p.text}`);
    lines.push(`[${p.location}] ${p.level ? "#".repeat(p.level) + " " : ""}${p.text}`);
  }
  if (!selected.size) throw new Error("未找到所请求的段落或表格");
  parts.figures(root, await parts.relations(path), (img) => {
    const p = ancestor(img, "p");
    return p ? selected.get(p) : undefined;
  });
  if (!opts.table && !opts.heading && !opts.startParagraph && !opts.endParagraph) {
    for (const name of Object.keys(parts.zip.files).filter((n) =>
      /^word\/(?:header\d+|footer\d+|endnotes|footnotes)\.xml$/.test(n)
    )) {
      try {
        const extra = await parts.xml(name);
        lines.push(`[${name}]\n${elements(extra, "p").map(paragraph).join("\n")}`);
        parts.figures(extra, await parts.relations(name), () => name);
      } catch {
        content.unavailable.push(name);
      }
    }
  }
  content.text = lines.join("\n");
}
type SlideTextReader = (page: number, lines: string[], notes: boolean) => void;

async function presentation(
  opts: DocumentReadOptions,
  parts: Parts,
  content: DocumentContent,
  onSlideText?: SlideTextReader
) {
  const path = "ppt/presentation.xml";
  const pres = parts.zip.file(path) ? await parts.xml(path) : null;
  const rels = await parts.relations(path);
  let slides = pres ? elements(pres, "sldId").map((item) => rels.get(attr(item, "id"))?.path) : [];
  if (!slides.some(Boolean)) {
    slides = Object.keys(parts.zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    content.unavailable.push("演示文稿缺少有效页序，仅按幻灯片文件号列出");
  }
  const [start, end] = selectPages(opts, slides.length);
  content.totalPages = slides.length;
  content.pageRange = [start, end];
  content.location = `slides:${start}-${end}`;
  content.catalog.push(`${slides.length} slides`);
  const blocks: string[] = [];
  const selectedPages = opts.selectedPages ? new Set(opts.selectedPages) : null;
  for (let page = 1; page <= end; page++) {
    opts.signal?.throwIfAborted();
    const slide = slides[page - 1];
    // Count prior images to keep source numbers fixed when reading only a later slide.
    const selected = page >= start && (!selectedPages || selectedPages.has(page));
    try {
      if (!slide) throw new Error("缺少幻灯片关系");
      const root = await parts.xml(slide);
      const slideRels = await parts.relations(slide);
      parts.figures(root, slideRels, () => (selected ? `slide:${page}` : undefined), page);
      const lines = elements(root, "p").map(paragraph).filter(Boolean);
      if (selected) {
        onSlideText?.(page, lines, false);
        content.catalog.push(`slide:${page} ${lines[0] ?? ""}`);
        blocks.push(`### 第 ${page} 页 / 共 ${slides.length} 页\n${lines.join("\n")}`);
      }
      const note = [...slideRels.values()].find((r) => r.type.endsWith("/notesSlide"));
      if (note) {
        const notes = await parts.xml(note.path);
        parts.figures(
          notes,
          await parts.relations(note.path),
          () => (selected ? `slide:${page} notes` : undefined),
          page
        );
        if (selected) {
          const noteLines = elements(notes, "p").map(paragraph);
          onSlideText?.(page, noteLines, true);
          blocks.push(`演讲备注：${noteLines.join("\n")}`);
        }
      }
    } catch (e) {
      if (selected || opts.imageNumbers)
        content.unavailable.push(`slide:${page}: ${e instanceof Error ? e.message : "幻灯片读取失败"}`);
    }
  }
  content.text = blocks.join("\n\n");
}
export async function findSofficeBinaryForDocumentOffice(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  accessImpl?: (candidate: string) => Promise<void>;
}): Promise<string | null> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? homedir();
  const adapter =
    platform === process.platform && env === process.env && home === homedir()
      ? platformAdapter
      : createPlatformAdapter(platform, env, home);
  const checkAccess =
    options?.accessImpl ??
    (async (candidate: string) => {
      await access(candidate, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    });

  const explicit = env.VELOOM_SOFFICE_PATH?.trim();
  if (explicit) {
    try {
      await checkAccess(explicit);
      return explicit;
    } catch {
      // continue to default paths
    }
  }

  const staticCandidates =
    platform === "win32"
      ? [
          "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
          "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        ]
      : platform === "darwin"
        ? [
            "/Applications/LibreOffice.app/Contents/MacOS/soffice",
            join(home, "Applications", "LibreOffice.app", "Contents", "MacOS", "soffice"),
            "/opt/homebrew/bin/soffice",
            "/usr/local/bin/soffice",
            "/usr/bin/soffice",
          ]
        : ["/usr/bin/soffice", "/usr/local/bin/soffice", "/snap/bin/libreoffice"];

  for (const candidate of staticCandidates) {
    try {
      await checkAccess(candidate);
      return candidate;
    } catch {
      // continue
    }
  }

  const pathDirs = readEnvPath(env, platform)
    .split(adapter.pathDelimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const binNames = platform === "win32" ? ["soffice.exe", "soffice.com", "soffice"] : ["soffice"];
  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const candidate =
        platform === "win32" ? `${dir.replace(/[\\/]+$/, "")}\\${binName}` : join(dir, binName);
      try {
        await checkAccess(candidate);
        return candidate;
      } catch {
        // continue
      }
    }
  }

  return null;
}

export async function extractLegacyDocTextViaSoffice(
  filePath: string,
  sofficePath: string,
  signal?: AbortSignal
): Promise<string> {
  const tmpRoot = await realpath(tmpdir()).catch(() => tmpdir());
  const workDir = join(tmpRoot, `veloom-doc-txt-${randomUUID().slice(0, 8)}`);
  const profileDir = join(workDir, "lo-profile");
  await mkdir(profileDir, { recursive: true });
  const stem = basename(filePath, extname(filePath));
  const commonArgs = [
    "--headless",
    "--nologo",
    "--nodefault",
    "--nolockcheck",
    "--norestore",
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
  ];
  try {
    let lastError: unknown;
    for (const format of ["txt:Text (encoded):UTF8", "txt"]) {
      try {
        const res = await runSofficeProcessIsolated(
          sofficePath,
          [...commonArgs, "--convert-to", format, "--outdir", workDir, filePath],
          { timeoutMs: 30_000, maxOutputBytes: 256 * 1024, signal }
        );
        if (res.aborted) {
          throw signal?.reason instanceof Error ? signal.reason : new Error("LibreOffice 转换已取消");
        }
        if (res.timedOut) {
          throw new Error("LibreOffice 转换旧版 .doc 超时");
        }
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout).trim().slice(0, 400);
          throw new Error(`LibreOffice 退出码 ${res.exitCode}${detail ? `: ${detail}` : ""}`);
        }
        const outTxt = join(workDir, `${stem}.txt`);
        const text = (await readFile(outTxt, "utf8")).replace(/^\uFEFF/, "");
        return text;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("LibreOffice 转换旧版 .doc 失败");
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}

async function convertLegacyPptToPptxViaSoffice(
  filePath: string,
  sofficePath: string,
  signal?: AbortSignal
): Promise<Buffer> {
  const tmpRoot = await realpath(tmpdir()).catch(() => tmpdir());
  const workDir = join(tmpRoot, `veloom-ppt-pptx-${randomUUID().slice(0, 8)}`);
  const profileDir = join(workDir, "lo-profile");
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const stem = basename(filePath, extname(filePath));
  try {
    const res = await runSofficeProcessIsolated(
      sofficePath,
      [
        "--headless",
        "--nologo",
        "--nodefault",
        "--nolockcheck",
        "--norestore",
        `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
        "--convert-to",
        "pptx",
        "--outdir",
        workDir,
        filePath,
      ],
      { timeoutMs: 30_000, maxOutputBytes: 256 * 1024, signal }
    );
    if (res.aborted) {
      throw signal?.reason instanceof Error ? signal.reason : new Error("LibreOffice 转换已取消");
    }
    if (res.timedOut) {
      throw new Error("LibreOffice 转换旧版 .ppt 超时");
    }
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 400);
      throw new Error(`LibreOffice 退出码 ${res.exitCode}${detail ? `: ${detail}` : ""}`);
    }
    return await readFile(join(workDir, `${stem}.pptx`), { signal });
  } finally {
    await moveToSystemTrash(workDir).catch(() => {});
  }
}

export async function readOffice(
  opts: DocumentReadOptions,
  ext: string,
  onSlideText?: SlideTextReader
): Promise<DocumentContent> {
  const content: DocumentContent = {
    kind: ext === ".pptx" || ext === ".ppt" ? "ppt" : "word",
    text: "",
    catalog: [],
    unavailable: [],
    location: "document",
    figures: [],
  };
  if (ext === ".doc") {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync(
          "/usr/bin/textutil",
          ["-convert", "txt", "-stdout", "-noload", "-nostore", opts.filePath],
          { timeout: 10000, maxBuffer: 8 * 1024 * 1024, signal: opts.signal }
        );
        content.text = stdout;
        content.catalog.push("旧版 Word 仅支持文字层");
        return content;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        // Fall back to LibreOffice if textutil fails or is unavailable
      }
    }
    const soffice = await findSofficeBinaryForDocumentOffice();
    if (!soffice) {
      throw new Error(
        "读取旧版 .doc 需要 macOS textutil 或安装 LibreOffice（soffice），或先将其另存为 .docx"
      );
    }
    content.text = await extractLegacyDocTextViaSoffice(opts.filePath, soffice, opts.signal);
    content.catalog.push("旧版 Word 仅支持文字层（经 LibreOffice 转换）");
    return content;
  }
  if (ext === ".ppt") {
    const rawBytes = await readFile(opts.filePath, { signal: opts.signal });
    const isZipPptx =
      rawBytes.length >= 4 &&
      rawBytes[0] === 0x50 &&
      rawBytes[1] === 0x4b &&
      rawBytes[2] === 0x03 &&
      rawBytes[3] === 0x04;
    let pptxBytes: Buffer;
    if (isZipPptx) {
      pptxBytes = rawBytes;
    } else {
      const soffice = await findSofficeBinaryForDocumentOffice();
      if (!soffice) {
        throw new Error("读取旧版 .ppt 需要安装 LibreOffice（soffice），或先将其另存为 .pptx");
      }
      pptxBytes = await convertLegacyPptToPptxViaSoffice(opts.filePath, soffice, opts.signal);
    }
    const zip = await loadBoundedOfficeZip(pptxBytes);
    const parts = new Parts(zip, content);
    await presentation(opts, parts, content, onSlideText);
    return content;
  }
  const zip = await loadBoundedOfficeZip(await readFile(opts.filePath, { signal: opts.signal }));
  const parts = new Parts(zip, content);
  if (ext === ".docx") await word(opts, parts, content);
  else await presentation(opts, parts, content, onSlideText);
  return content;
}
