import { posix } from "node:path";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import type JSZip from "jszip";
import { loadBoundedOfficeZip, readBoundedZipText, type ZipByteTracker } from "./SafeOfficeZip.js";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const SPREADSHEET_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
const serializer = new XMLSerializer();

export function children(parent: Element, name?: string): Element[] {
  return Array.from(parent.childNodes).filter(
    (node): node is Element =>
      node.nodeType === 1 &&
      (!name ||
        ((node as Element).localName === name && (node as Element).namespaceURI === parent.namespaceURI))
  );
}

export function elements(parent: Element, name: string): Element[] {
  return Array.from(parent.getElementsByTagNameNS(parent.namespaceURI, name));
}

export function element(parent: Element, name: string): Element {
  return parent.ownerDocument.createElementNS(
    parent.namespaceURI,
    parent.prefix ? parent.prefix + ":" + name : name
  );
}

export function append(parent: Element, name: string): Element {
  return parent.appendChild(element(parent, name));
}

export function remove(node: Node): void {
  node.parentNode?.removeChild(node);
}

function parse(xml: string): Document {
  if (/<!DOCTYPE/i.test(xml)) throw new Error("无法读取 Excel XML：含不安全的 DOCTYPE 声明");
  const fail = (message: string) => {
    throw new Error(`无法读取 Excel XML：${message}`);
  };
  return new DOMParser({ errorHandler: { warning: fail, error: fail, fatalError: fail } }).parseFromString(
    xml,
    "application/xml"
  );
}

function relPath(path: string): string {
  return posix.join(posix.dirname(path), "_rels", posix.basename(path) + ".rels");
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURI(raw);
  } catch {
    return raw;
  }
}

function targetPath(owner: string, rel: Element): string {
  const target = safeDecodeUri(rel.getAttribute("Target")!);
  return target.startsWith("/")
    ? posix.normalize(target).replace(/^\/+/, "")
    : posix.normalize(posix.join(posix.dirname(owner), target));
}

export interface SheetPart {
  name: string;
  path: string;
  entry: Element;
}

/** Edit the original OPC parts. A worksheet may have drawing, chart, extension and
 * other relationships that a spreadsheet model cannot represent or round-trip. */
export class OfficeWorkbookPackage {
  private readonly documents = new Map<string, Document>();
  private readonly dirty = new Set<string>();
  private sharedStringsCache?: string[] | null;
  private readonly tracker: ZipByteTracker;
  readonly sheets: SheetPart[] = [];
  readonly changedCells = new Set<Element>();

  private constructor(
    readonly zip: JSZip,
    readonly path: string,
    private readonly propertiesPath: string | undefined,
    tracker: ZipByteTracker
  ) {
    this.tracker = tracker;
  }

  static async load(buffer: Buffer): Promise<OfficeWorkbookPackage> {
    const zip = await loadBoundedOfficeZip(buffer);
    const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
    const rootRels = zip.file("_rels/.rels");
    if (!rootRels) throw new Error("Excel 工作簿缺少文档关系");
    const root = parse(await readBoundedZipText(rootRels, tracker)).documentElement;
    const workbookRel = children(root, "Relationship").find((r) =>
      r.getAttribute("Type")?.endsWith("/officeDocument")
    );
    if (!workbookRel) throw new Error("Excel 文件缺少工作簿");
    const properties = children(root, "Relationship").find((r) =>
      r.getAttribute("Type")?.endsWith("/extended-properties")
    );
    const book = new OfficeWorkbookPackage(
      zip,
      targetPath("", workbookRel),
      properties && targetPath("", properties),
      tracker
    );
    const workbook = await book.xml(book.path);
    const rels = await book.xml(relPath(book.path));
    for (const entry of elements(workbook, "sheet")) {
      const rel = book.relationship(entry, rels);
      if (rel.getAttribute("Type")?.endsWith("/worksheet")) {
        book.sheets.push({ name: entry.getAttribute("name")!, path: targetPath(book.path, rel), entry });
      }
    }
    return book;
  }

  async xml(path: string): Promise<Element> {
    let doc = this.documents.get(path);
    if (!doc) {
      const entry = this.zip.file(path);
      if (!entry) throw new Error(`Excel 工作簿缺少部件 ${path}`);
      doc = parse(await readBoundedZipText(entry, this.tracker));
      this.documents.set(path, doc);
    }
    return doc.documentElement;
  }

  changed(path: string): void {
    this.dirty.add(path);
  }

  private relationship(entry: Element, rels: Element): Element {
    const id = Array.from(entry.attributes).find(
      (a) => a.localName === "id" && a.namespaceURI?.endsWith("/relationships")
    )?.value;
    const rel = children(rels, "Relationship").find((r) => r.getAttribute("Id") === id);
    if (!rel || rel.getAttribute("TargetMode") === "External") throw new Error("Excel 部件关系无效");
    return rel;
  }

  async sharedString(index: number) {
    if (!Number.isInteger(index) || index < 0) return undefined;
    if (this.sharedStringsCache === undefined) {
      const rels = await this.xml(relPath(this.path));
      const rel = children(rels, "Relationship").find((r) =>
        r.getAttribute("Type")?.endsWith("/sharedStrings")
      );
      if (!rel) {
        this.sharedStringsCache = null;
        return undefined;
      }
      const strings = await this.xml(targetPath(this.path, rel));
      this.sharedStringsCache = children(strings, "si").map((si) => extractSpreadsheetItemText(si));
    }
    return this.sharedStringsCache?.[index];
  }

  async sheetAnnotations(owner: string): Promise<string[]> {
    const path = relPath(owner);
    if (!this.zip.file(path)) return [];
    return children(await this.xml(path), "Relationship")
      .filter(
        (rel) =>
          rel.getAttribute("TargetMode") !== "External" &&
          /\/(?:comments|threadedComments?|vmlDrawing)$/i.test(rel.getAttribute("Type") ?? "")
      )
      .map((rel) => targetPath(owner, rel));
  }

  async relatedPart(owner: string, entry: Element): Promise<string> {
    return targetPath(owner, this.relationship(entry, await this.xml(relPath(owner))));
  }

  async removeRelatedPart(owner: string, entry: Element): Promise<void> {
    const rel = this.relationship(entry, await this.xml(relPath(owner)));
    await this.removePart(owner, rel);
  }

  private async removePart(owner: string, rel: Element): Promise<void> {
    const path = targetPath(owner, rel);
    this.zip.remove(path);
    if (this.zip.file(relPath(path))) this.zip.remove(relPath(path));
    this.dirty.delete(path);
    this.documents.delete(path);
    remove(rel);
    this.changed(relPath(owner));
    const types = await this.xml("[Content_Types].xml");
    const override = children(types, "Override").find((item) => item.getAttribute("PartName") === "/" + path);
    if (override) {
      remove(override);
      this.changed("[Content_Types].xml");
    }
  }

  private async attach(path: string, xml: string, type: "styles" | "worksheet"): Promise<Element> {
    this.documents.set(path, parse(xml));
    this.changed(path);
    const rels = await this.xml(relPath(this.path));
    const usedIds = new Set(children(rels, "Relationship").map((rel) => rel.getAttribute("Id")));
    let n = 1;
    while (usedIds.has("rId" + n)) n++;
    const worksheetType = children(rels, "Relationship")
      .find((r) => r.getAttribute("Type")?.endsWith("/worksheet"))
      ?.getAttribute("Type");
    const relationshipPrefix = worksheetType?.replace(/\/worksheet$/, "") ?? REL;
    const rel = append(rels, "Relationship");
    rel.setAttribute("Id", "rId" + n);
    rel.setAttribute("Target", posix.relative(posix.dirname(this.path), path));
    rel.setAttribute("Type", relationshipPrefix + "/" + type);
    this.changed(relPath(this.path));
    const override = append(await this.xml("[Content_Types].xml"), "Override");
    override.setAttribute("PartName", "/" + path);
    override.setAttribute("ContentType", SPREADSHEET_TYPE + type + "+xml");
    this.changed("[Content_Types].xml");
    return rel;
  }

  async addSheet(name: string): Promise<SheetPart> {
    const workbook = await this.xml(this.path);
    const sheets = children(workbook, "sheets")[0];
    const entries = children(sheets, "sheet");
    let id = entries.reduce((max, entry) => Math.max(max, Number(entry.getAttribute("sheetId"))), 0) + 1;
    let path: string;
    do {
      path = posix.join(posix.dirname(this.path), "worksheets", "sheet" + id++ + ".xml");
    } while (this.zip.file(path) || this.documents.has(path));
    const rel = await this.attach(
      path,
      `<worksheet xmlns="${workbook.namespaceURI}"><sheetData/></worksheet>`,
      "worksheet"
    );
    const entry = append(sheets, "sheet");
    entry.setAttribute("name", name);
    entry.setAttribute("sheetId", String(id - 1));
    entry.setAttributeNS(
      rel.getAttribute("Type")!.replace(/\/worksheet$/, ""),
      "r:id",
      rel.getAttribute("Id")!
    );
    this.changed(this.path);
    await this.updateSheetTitles(name);
    const sheet = { name, path, entry };
    this.sheets.push(sheet);
    return sheet;
  }

  async renameSheet(sheet: SheetPart, name: string): Promise<void> {
    await this.updateSheetTitles(name, sheet.name);
    sheet.entry.setAttribute("name", name);
    sheet.name = name;
    this.changed(this.path);
  }

  async deleteSheet(sheet: SheetPart): Promise<void> {
    if (this.sheets.length <= 1) {
      throw new Error("工作簿至少需保留 1 个工作表，无法删除最后一个工作表");
    }
    const rels = await this.xml(relPath(this.path));
    const sheetRel = this.relationship(sheet.entry, rels);
    const sheetXmlPath = sheet.path;
    const sheetRelsPath = relPath(sheetXmlPath);
    if (this.zip.file(sheetRelsPath)) {
      const sRels = await this.xml(sheetRelsPath);
      const otherRelTexts = await Promise.all(
        this.sheets
          .filter((s) => s !== sheet && this.zip.file(relPath(s.path)))
          .map(async (s) => serializer.serializeToString(await this.xml(relPath(s.path))))
      );
      for (const rel of children(sRels, "Relationship")) {
        if (rel.getAttribute("TargetMode") === "External") continue;
        const target = rel.getAttribute("Target");
        if (!target) continue;
        const fullPart = targetPath(sheetXmlPath, rel);
        const relType = rel.getAttribute("Type") ?? "";
        const isOwned =
          relType.endsWith("/table") ||
          relType.endsWith("/comments") ||
          relType.endsWith("/vmlDrawing") ||
          relType.endsWith("/printerSettings");
        if (!isOwned) continue;
        const base = posix.basename(fullPart);
        if (otherRelTexts.some((txt) => txt.includes(base))) continue;
        this.zip.remove(fullPart);
        if (this.zip.file(relPath(fullPart))) this.zip.remove(relPath(fullPart));
        this.dirty.delete(fullPart);
        this.documents.delete(fullPart);
        const types = await this.xml("[Content_Types].xml");
        const override = children(types, "Override").find(
          (item) => item.getAttribute("PartName") === "/" + fullPart
        );
        if (override) {
          remove(override);
          this.changed("[Content_Types].xml");
        }
      }
    }
    await this.updateSheetTitles("", sheet.name, true);
    const wb = await this.xml(this.path);
    const allBefore = elements(wb, "sheet");
    const deletedSheetIdx = allBefore.indexOf(sheet.entry);
    if (deletedSheetIdx >= 0) {
      for (const dn of elements(wb, "definedName")) {
        const localAttr = dn.getAttribute("localSheetId");
        if (localAttr === null || localAttr === "") continue;
        const localIdx = Number(localAttr);
        if (!Number.isInteger(localIdx)) continue;
        if (localIdx === deletedSheetIdx) {
          remove(dn);
        } else if (localIdx > deletedSheetIdx) {
          dn.setAttribute("localSheetId", String(localIdx - 1));
        }
      }
      for (const container of children(wb, "definedNames")) {
        if (children(container, "definedName").length === 0) {
          remove(container);
        }
      }
    }
    remove(sheet.entry);
    this.changed(this.path);
    await this.removePart(this.path, sheetRel);
    const idx = this.sheets.indexOf(sheet);
    if (idx >= 0) this.sheets.splice(idx, 1);
    const remainingTotalSheets = elements(wb, "sheet").length;
    for (const view of elements(wb, "workbookView")) {
      const activeTab = Number(view.getAttribute("activeTab") ?? 0);
      if (!Number.isFinite(activeTab)) continue;
      let nextTab = activeTab;
      if (deletedSheetIdx >= 0 && activeTab > deletedSheetIdx) {
        nextTab = activeTab - 1;
      }
      nextTab = Math.max(0, Math.min(Math.max(0, remainingTotalSheets - 1), nextTab));
      if (nextTab !== activeTab) {
        view.setAttribute("activeTab", String(nextTab));
        this.changed(this.path);
      }
    }
  }

  private async updateSheetTitles(name: string, oldName?: string, removeTitle = false): Promise<void> {
    if (!this.propertiesPath || !this.zip.file(this.propertiesPath)) return;
    const root = await this.xml(this.propertiesPath);
    const headings = elements(root, "HeadingPairs")[0];
    const titles = elements(root, "TitlesOfParts")[0];
    if (!headings || !titles) return;
    const headingVector = children(headings)[0];
    const vector = children(titles)[0];
    if (!headingVector || !vector) return;
    const pairs = children(headingVector);
    const labels = children(vector);
    let offset = 0;
    for (let i = 0; i < pairs.length - 1; i += 2) {
      const countNode = children(pairs[i + 1])[0];
      if (!countNode) return;
      const count = Number(countNode.textContent);
      const group = labels.slice(offset, offset + count);
      const isWorksheets =
        pairs[i].textContent === "Worksheets" ||
        (count === this.sheets.length &&
          group.length > 0 &&
          group.every((label, n) => label.textContent === this.sheets[n].name));
      if (isWorksheets) {
        if (removeTitle && oldName) {
          const label = group.find((item) => item.textContent === oldName);
          if (!label) return;
          remove(label);
          countNode.textContent = String(Math.max(0, count - 1));
          vector.setAttribute("size", String(Math.max(0, labels.length - 1)));
        } else if (oldName) {
          const label = group.find((item) => item.textContent === oldName);
          if (!label) return;
          label.textContent = name;
        } else {
          const label = element(vector, "lpstr");
          label.textContent = name;
          vector.insertBefore(label, labels[offset + count] ?? null);
          countNode.textContent = String(count + 1);
          vector.setAttribute("size", String(labels.length + 1));
        }
        this.changed(this.propertiesPath);
        return;
      }
      offset += count;
    }
  }

  async styles(): Promise<{ root: Element; path: string }> {
    const rels = await this.xml(relPath(this.path));
    const existing = children(rels, "Relationship").find((rel) =>
      rel.getAttribute("Type")?.endsWith("/styles")
    );
    if (existing) {
      const path = targetPath(this.path, existing);
      const root = await this.xml(path);
      const order = [
        "numFmts",
        "fonts",
        "fills",
        "borders",
        "cellStyleXfs",
        "cellXfs",
        "cellStyles",
        "dxfs",
        "tableStyles",
        "colors",
        "extLst",
      ];
      for (const [type, child] of [
        ["fonts", "font"],
        ["cellXfs", "xf"],
      ]) {
        if (children(root, type).length) continue;
        const group = element(root, type);
        group.setAttribute("count", "1");
        append(group, child);
        root.insertBefore(
          group,
          children(root).find((c) => order.indexOf(c.localName) > order.indexOf(type)) ?? null
        );
        this.changed(path);
      }
      return { root, path };
    }
    const ns = (await this.xml(this.path)).namespaceURI;
    const path = posix.join(posix.dirname(this.path), "styles.xml");
    await this.attach(
      path,
      `<styleSheet xmlns="${ns}"><fonts count="1"><font/></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf xfId="0"/></cellXfs></styleSheet>`,
      "styles"
    );
    return { root: await this.xml(path), path };
  }

  async invalidateCalculationChain(): Promise<void> {
    const rels = await this.xml(relPath(this.path));
    const chain = children(rels, "Relationship").find((r) => r.getAttribute("Type")?.endsWith("/calcChain"));
    if (chain) {
      await this.removePart(this.path, chain);
      this.requestCalculation(await this.xml(this.path));
      return;
    }
    // Workbooks generated by ExcelJS/LibreOffice often omit calcChain.xml even when formulas exist;
    // set fullCalcOnLoad="1" whenever any sheet contains formula cells, while leaving formula-free workbooks untouched.
    for (const sheet of this.sheets) {
      if (elements(await this.xml(sheet.path), "f").length > 0) {
        this.requestCalculation(await this.xml(this.path));
        return;
      }
    }
  }

  requestCalculation(workbook: Element): void {
    let calc = children(workbook, "calcPr")[0];
    if (!calc) {
      calc = element(workbook, "calcPr");
      const following = new Set([
        "oleSize",
        "customWorkbookViews",
        "pivotCaches",
        "smartTagPr",
        "smartTagTypes",
        "webPublishing",
        "fileRecoveryPr",
        "webPublishObjects",
        "extLst",
      ]);
      workbook.insertBefore(calc, children(workbook).find((c) => following.has(c.localName)) ?? null);
    }
    calc.setAttribute("fullCalcOnLoad", "1");
    this.changed(this.path);
  }

  async buffer(): Promise<Buffer> {
    for (const path of this.dirty)
      this.zip.file(path, serializer.serializeToString(this.documents.get(path)!));
    return this.zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  }
}

function extractSpreadsheetItemText(container: Element): string {
  const parts: string[] = [];
  for (const child of children(container)) {
    if (child.localName === "t") {
      parts.push(child.textContent ?? "");
    } else if (child.localName === "r") {
      for (const runChild of children(child, "t")) {
        parts.push(runChild.textContent ?? "");
      }
    }
  }
  return parts.join("");
}
