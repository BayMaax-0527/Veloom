import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { DOMParser } from "@xmldom/xmldom";
import type JSZip from "jszip";
import { selectPages, type DocumentContent, type DocumentReadOptions } from "./DocumentReadContract.js";
import {
  loadBoundedOfficeZip,
  readBoundedZipText,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
} from "./SafeOfficeZip.js";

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
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of new Readable().wrap(entry.nodeStream("nodebuffer"))) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      this.tracker.totalUncompressedBytes += bytes.length;
      if (
        size > 10 * 1024 * 1024 ||
        this.tracker.totalUncompressedBytes > MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES
      )
        throw new Error("嵌入图片解压超过安全范围");
      chunks.push(bytes);
    }
    const buffer = Buffer.concat(chunks);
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
async function presentation(opts: DocumentReadOptions, parts: Parts, content: DocumentContent) {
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
  for (let page = 1; page <= end; page++) {
    opts.signal?.throwIfAborted();
    const slide = slides[page - 1];
    // Count prior images to keep source numbers fixed when reading only a later slide.
    const selected = page >= start;
    try {
      if (!slide) throw new Error("缺少幻灯片关系");
      const root = await parts.xml(slide);
      const slideRels = await parts.relations(slide);
      parts.figures(root, slideRels, () => (selected ? `slide:${page}` : undefined), page);
      const lines = elements(root, "p").map(paragraph).filter(Boolean);
      if (selected) {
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
        if (selected) blocks.push(`演讲备注：${elements(notes, "p").map(paragraph).join("\n")}`);
      }
    } catch (e) {
      if (selected || opts.imageNumbers)
        content.unavailable.push(`slide:${page}: ${e instanceof Error ? e.message : "幻灯片读取失败"}`);
    }
  }
  content.text = blocks.join("\n\n");
}
export async function readOffice(opts: DocumentReadOptions, ext: string): Promise<DocumentContent> {
  const content: DocumentContent = {
    kind: ext === ".pptx" ? "ppt" : "word",
    text: "",
    catalog: [],
    unavailable: [],
    location: "document",
    figures: [],
  };
  if (ext === ".doc") {
    if (process.platform !== "darwin") throw new Error("当前系统不支持旧版 .doc");
    const { stdout } = await promisify(execFile)(
      "/usr/bin/textutil",
      ["-convert", "txt", "-stdout", "-noload", "-nostore", opts.filePath],
      { timeout: 10000, maxBuffer: 8 * 1024 * 1024, signal: opts.signal }
    );
    content.text = stdout;
    content.catalog.push("旧版 Word 仅支持文字层");
    return content;
  }
  const zip = await loadBoundedOfficeZip(await readFile(opts.filePath, { signal: opts.signal }));
  const parts = new Parts(zip, content);
  if (ext === ".docx") await word(opts, parts, content);
  else await presentation(opts, parts, content);
  return content;
}
