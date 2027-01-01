import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { encodeXmlText } from "./OfficeXmlHelpers.js";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const serializer = new XMLSerializer();

const COMPLEX_UNSAFE_PARAGRAPH_TAGS = new Set([
  "ins",
  "del",
  "moveFrom",
  "moveTo",
  "fldSimple",
  "fldChar",
  "instrText",
  "oMath",
  "oMathPara",
  "sdt",
]);

const RUN_TEXT_CHILD_TAGS = new Set(["t", "br", "cr", "tab"]);
const RUN_NON_TEXT_PRESERVE_TAGS = new Set([
  "drawing",
  "pict",
  "object",
  "AlternateContent",
  "footnoteReference",
  "endnoteReference",
  "commentReference",
  "annotationRef",
  "separator",
  "continuationSeparator",
  "pgNum",
  "sym",
  "ptab",
  "ruby",
  "noBreakHyphen",
  "softHyphen",
]);

const RPR_REVISION_TAGS = new Set(["ins", "del", "rPrChange", "moveFrom", "moveTo"]);

function normalizeText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

export function parseWordXml(xml: string, allowLenient = false): Document {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error("无法读取 Word XML：含不安全的 DOCTYPE/ENTITY 声明");
  }
  const fail = (message: string) => {
    throw new Error(`无法读取 Word XML：${message}`);
  };
  return new DOMParser({
    errorHandler: allowLenient
      ? { warning: () => {}, error: () => {}, fatalError: fail }
      : { warning: () => {}, error: () => {}, fatalError: fail },
  }).parseFromString(xml, "application/xml");
}

export function isElementNode(node: Node | null | undefined): node is Element {
  return Boolean(node && node.nodeType === 1);
}

export function directChildren(parent: Element, localName?: string): Element[] {
  const out: Element[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (isElementNode(node) && (!localName || node.localName === localName)) {
      out.push(node);
    }
  }
  return out;
}

export function firstDirectChild(parent: Element, localName: string): Element | null {
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (isElementNode(node) && node.localName === localName) return node;
  }
  return null;
}

export function getWordAttr(el: Element, localName: string): string | null {
  const prefixed = el.getAttribute(`w:${localName}`);
  if (prefixed !== null && prefixed !== "") return prefixed;
  const nsVal = el.getAttributeNS(WORD_NS, localName);
  if (nsVal !== null && nsVal !== "") return nsVal;
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes.item(i);
    if (attr && attr.localName === localName) return attr.value;
  }
  return null;
}

export function createWordElement(doc: Document, wNs: string | null, localName: string): Element {
  return wNs ? doc.createElementNS(wNs, `w:${localName}`) : doc.createElement(`w:${localName}`);
}

function setWordAttr(el: Element, wNs: string | null, localName: string, value: string): void {
  if (wNs) {
    el.setAttributeNS(wNs, `w:${localName}`, value);
  } else {
    el.setAttribute(`w:${localName}`, value);
  }
}

export function findBodyElement(doc: Document): { body: Element; wNs: string | null } {
  const root = doc.documentElement;
  if (!root) throw new Error("word/document.xml 缺少根节点");
  const body = firstDirectChild(root, "body");
  if (!body) throw new Error("word/document.xml 缺少 <w:body> 节点");
  return { body, wNs: body.namespaceURI || root.namespaceURI || null };
}

function collectBodyParagraphsOutsideTables(container: Element, out: Element[]): void {
  for (let node = container.firstChild; node; node = node.nextSibling) {
    if (!isElementNode(node)) continue;
    if (node.localName === "p") {
      out.push(node);
    } else if (node.localName === "sdt") {
      const content = firstDirectChild(node, "sdtContent");
      if (content) collectBodyParagraphsOutsideTables(content, out);
    } else if (node.localName === "customXml") {
      collectBodyParagraphsOutsideTables(node, out);
    }
    // Never descend into <w:tbl> or <w:p> (so nested tables and <w:txbxContent> stay excluded)
  }
}

export function collectTopLevelTables(container: Element, out: Element[]): void {
  for (let node = container.firstChild; node; node = node.nextSibling) {
    if (!isElementNode(node)) continue;
    if (node.localName === "tbl") {
      out.push(node);
    } else if (node.localName === "sdt") {
      const content = firstDirectChild(node, "sdtContent");
      if (content) collectTopLevelTables(content, out);
    } else if (node.localName === "customXml") {
      collectTopLevelTables(node, out);
    }
  }
}

function extractElementText(root: Element): string {
  const parts: string[] = [];
  const walk = (el: Element) => {
    for (let node = el.firstChild; node; node = node.nextSibling) {
      if (!isElementNode(node)) continue;
      const tag = node.localName;
      if (
        tag === "txbxContent" ||
        tag === "del" ||
        tag === "moveFrom" ||
        tag === "instrText" ||
        tag === "pPr"
      ) {
        continue;
      }
      if (tag === "t") {
        parts.push(node.textContent ?? "");
      } else if (tag === "br" || tag === "cr") {
        parts.push("\n");
      } else if (tag === "tab") {
        parts.push("\t");
      } else {
        walk(node);
      }
    }
  };
  walk(root);
  return parts.join("");
}

export function extractWordParagraphText(paraXml: string): string {
  try {
    const wrapped = `<root xmlns:w="${WORD_NS}">${paraXml}</root>`;
    const doc = parseWordXml(wrapped, true);
    const root = doc.documentElement;
    const pEl = firstDirectChild(root, "p") ?? root;
    return extractElementText(pEl);
  } catch {
    return "";
  }
}

export function createTextRuns(
  doc: Document,
  wNs: string | null,
  text: string,
  rPrTemplate: Element | null
): Element[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines.map((line, idx) => {
    const run = createWordElement(doc, wNs, "r");
    if (rPrTemplate) {
      run.appendChild(rPrTemplate.cloneNode(true));
    }
    if (idx > 0) {
      run.appendChild(createWordElement(doc, wNs, "br"));
    }
    const tEl = createWordElement(doc, wNs, "t");
    if (wNs) {
      tEl.setAttributeNS(XML_NS, "xml:space", "preserve");
    } else {
      tEl.setAttribute("xml:space", "preserve");
    }
    const cleanLine = line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
    tEl.appendChild(doc.createTextNode(cleanLine));
    run.appendChild(tEl);
    return run;
  });
}

export function extractDirectRunRPr(container: Element): Element | null {
  const directRuns = directChildren(container, "r");
  const preferredRun =
    directRuns.find((run) => directChildren(run).some((c) => RUN_TEXT_CHILD_TAGS.has(c.localName))) ??
    directRuns[0];
  if (!preferredRun) return null;
  const rPr = firstDirectChild(preferredRun, "rPr");
  if (!rPr) return null;
  const cloned = rPr.cloneNode(true) as Element;
  for (const child of directChildren(cloned)) {
    if (RPR_REVISION_TAGS.has(child.localName)) {
      cloned.removeChild(child);
    }
  }
  return directChildren(cloned).length > 0 ? cloned : null;
}

function updateParagraphStyleElement(
  doc: Document,
  wNs: string | null,
  paraEl: Element,
  headingLevel?: 0 | 1 | 2 | 3
): void {
  if (headingLevel === undefined) return;
  let pPr = firstDirectChild(paraEl, "pPr");
  if (!pPr) {
    if (headingLevel === 0) return;
    pPr = createWordElement(doc, wNs, "pPr");
    paraEl.insertBefore(pPr, paraEl.firstChild);
  }
  const existingStyles = directChildren(pPr, "pStyle");
  if (headingLevel === 0) {
    for (const styleEl of existingStyles) {
      pPr.removeChild(styleEl);
    }
    return;
  }
  const styleVal = `Heading${headingLevel}`;
  if (existingStyles.length > 0) {
    const primary = existingStyles[0]!;
    setWordAttr(primary, wNs, "val", styleVal);
    // Remove any duplicate text or redundant pStyle elements
    while (primary.firstChild) primary.removeChild(primary.firstChild);
    for (let i = 1; i < existingStyles.length; i += 1) {
      pPr.removeChild(existingStyles[i]!);
    }
  } else {
    const pStyle = createWordElement(doc, wNs, "pStyle");
    setWordAttr(pStyle, wNs, "val", styleVal);
    pPr.insertBefore(pStyle, pPr.firstChild);
  }
}

function hasUnsafeComplexInlineContent(el: Element): boolean {
  for (let node = el.firstChild; node; node = node.nextSibling) {
    if (!isElementNode(node)) continue;
    const tag = node.localName;
    if (tag === "txbxContent" || tag === "pPr" || tag === "rPr") continue;
    if (COMPLEX_UNSAFE_PARAGRAPH_TAGS.has(tag)) return true;
    if (hasUnsafeComplexInlineContent(node)) return true;
  }
  return false;
}

function runHasNonTextContent(runEl: Element): boolean {
  for (const child of directChildren(runEl)) {
    if (child.localName === "rPr") continue;
    if (!RUN_TEXT_CHILD_TAGS.has(child.localName)) {
      if (RUN_NON_TEXT_PRESERVE_TAGS.has(child.localName) || child.localName !== "lastRenderedPageBreak") {
        return true;
      }
    }
  }
  return false;
}

function runHasTextContent(runEl: Element): boolean {
  return directChildren(runEl).some((c) => RUN_TEXT_CHILD_TAGS.has(c.localName));
}

function rewritePlainRunsInContainer(
  doc: Document,
  wNs: string | null,
  container: Element,
  newText: string,
  rPrTemplate: Element | null
): void {
  const newRuns = createTextRuns(doc, wNs, newText, rPrTemplate);
  let inserted = false;
  const insertRunsBefore = (refNode: Node | null) => {
    if (inserted) return;
    inserted = true;
    for (const run of newRuns) {
      container.insertBefore(run, refNode);
    }
  };

  const snapshot = Array.from(container.childNodes);
  for (const node of snapshot) {
    if (!isElementNode(node)) continue;
    if (node.localName !== "r") continue;
    const hasText = runHasTextContent(node);
    const hasNonText = runHasNonTextContent(node);
    if (hasText && !hasNonText) {
      if (!inserted) insertRunsBefore(node);
      container.removeChild(node);
    } else if (hasText && hasNonText) {
      // Mixed run: preserve non-text children (e.g. <w:drawing>, <w:footnoteReference>) and replace text only
      const childrenSnap = Array.from(node.childNodes);
      const firstChildTag = childrenSnap.find((c) => isElementNode(c) && c.localName !== "rPr") as
        | Element
        | undefined;
      const textCameFirst = Boolean(firstChildTag && RUN_TEXT_CHILD_TAGS.has(firstChildTag.localName));
      for (const child of childrenSnap) {
        if (isElementNode(child) && RUN_TEXT_CHILD_TAGS.has(child.localName)) {
          node.removeChild(child);
        }
      }
      if (!inserted) {
        insertRunsBefore(textCameFirst ? node : node.nextSibling);
      }
    }
  }

  if (!inserted) {
    const pPr = firstDirectChild(container, "pPr");
    const insertRef = pPr ? pPr.nextSibling : container.firstChild;
    insertRunsBefore(insertRef);
  }
}

function checkParagraphRewritable(
  paraEl: Element,
  newText: string
): { ok: true } | { ok: false; warning: string } {
  if (hasUnsafeComplexInlineContent(paraEl)) {
    return {
      ok: false,
      warning: "目标段落包含修订、域代码或公式等复杂结构，已跳过原地覆写以避免内容丢失",
    };
  }
  const hyperlinks = directChildren(paraEl, "hyperlink");
  if (hyperlinks.length > 0) {
    const otherTextRuns = directChildren(paraEl, "r").filter(runHasTextContent);
    if (hyperlinks.length === 1 && otherTextRuns.length === 0) {
      return { ok: true };
    }
    let cursor = 0;
    for (const link of hyperlinks) {
      const linkText = extractElementText(link);
      if (!linkText) continue;
      const idx = newText.indexOf(linkText, cursor);
      if (idx < 0) {
        return {
          ok: false,
          warning: "目标段落包含超链接，直接改写纯文本会丢失链接目标，已跳过以保护原链接",
        };
      }
      cursor = idx + linkText.length;
    }
  }
  return { ok: true };
}

function rewriteParagraphElement(
  doc: Document,
  wNs: string | null,
  paraEl: Element,
  newText: string,
  headingLevel?: 0 | 1 | 2 | 3
): { ok: true } | { ok: false; warning: string } {
  const precheck = checkParagraphRewritable(paraEl, newText);
  if (!precheck.ok) return precheck;

  const hyperlinks = directChildren(paraEl, "hyperlink");
  if (hyperlinks.length > 0) {
    const otherTextRuns = directChildren(paraEl, "r").filter(runHasTextContent);
    if (hyperlinks.length === 1 && otherTextRuns.length === 0) {
      const linkEl = hyperlinks[0]!;
      const linkRPr = extractDirectRunRPr(linkEl);
      rewritePlainRunsInContainer(doc, wNs, linkEl, newText, linkRPr);
      updateParagraphStyleElement(doc, wNs, paraEl, headingLevel);
      return { ok: true };
    }
    // Mixed text + hyperlink(s): keep every <w:hyperlink> intact in order and rewrite only plain runs around them.
    const rPrTemplate = extractDirectRunRPr(paraEl);
    const segments: string[] = [];
    let cursor = 0;
    for (const link of hyperlinks) {
      const linkText = extractElementText(link);
      if (!linkText) {
        segments.push("");
        continue;
      }
      const idx = newText.indexOf(linkText, cursor);
      segments.push(newText.slice(cursor, idx));
      cursor = idx + linkText.length;
    }
    segments.push(newText.slice(cursor));

    // Remove plain text from direct <w:r> runs while preserving drawings/footnotes/bookmarks/comments
    for (const node of Array.from(paraEl.childNodes)) {
      if (!isElementNode(node) || node.localName !== "r") continue;
      const hasText = runHasTextContent(node);
      const hasNonText = runHasNonTextContent(node);
      if (hasText && !hasNonText) {
        paraEl.removeChild(node);
      } else if (hasText && hasNonText) {
        for (const child of Array.from(node.childNodes)) {
          if (isElementNode(child) && RUN_TEXT_CHILD_TAGS.has(child.localName)) {
            node.removeChild(child);
          }
        }
      }
    }

    for (let i = 0; i < hyperlinks.length; i += 1) {
      const beforeSeg = segments[i] ?? "";
      if (beforeSeg) {
        for (const run of createTextRuns(doc, wNs, beforeSeg, rPrTemplate)) {
          paraEl.insertBefore(run, hyperlinks[i]!);
        }
      }
    }
    const tailSeg = segments[hyperlinks.length] ?? "";
    if (tailSeg) {
      const lastLink = hyperlinks[hyperlinks.length - 1]!;
      const refNode = lastLink.nextSibling;
      for (const run of createTextRuns(doc, wNs, tailSeg, rPrTemplate)) {
        paraEl.insertBefore(run, refNode);
      }
    }
    updateParagraphStyleElement(doc, wNs, paraEl, headingLevel);
    return { ok: true };
  }

  const rPrTemplate = extractDirectRunRPr(paraEl);
  rewritePlainRunsInContainer(doc, wNs, paraEl, newText, rPrTemplate);
  updateParagraphStyleElement(doc, wNs, paraEl, headingLevel);
  return { ok: true };
}

function createParagraphElement(
  doc: Document,
  wNs: string | null,
  text: string,
  headingLevel?: 1 | 2 | 3,
  pPrClone?: Element | null,
  rPrClone?: Element | null
): Element {
  const p = createWordElement(doc, wNs, "p");
  if (pPrClone) {
    const clonedPPr = pPrClone.cloneNode(true) as Element;
    for (const sect of directChildren(clonedPPr, "sectPr")) {
      clonedPPr.removeChild(sect);
    }
    if (directChildren(clonedPPr).length > 0) {
      p.appendChild(clonedPPr);
    }
  }
  if (headingLevel) {
    updateParagraphStyleElement(doc, wNs, p, headingLevel);
  }
  for (const run of createTextRuns(doc, wNs, text, rPrClone ?? null)) {
    p.appendChild(run);
  }
  return p;
}

export function buildDocxParagraphXml(text: string, headingLevel?: 1 | 2 | 3): string {
  const pPr = headingLevel ? `<w:pPr><w:pStyle w:val="Heading${headingLevel}"/></w:pPr>` : "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const runs = lines
    .map((line, idx) => {
      const br = idx > 0 ? "<w:br/>" : "";
      return `<w:r>${br}<w:t xml:space="preserve">${encodeXmlText(line)}</w:t></w:r>`;
    })
    .join("");
  return `<w:p>${pPr}${runs}</w:p>`;
}

export function findMatchingParagraphElement(
  body: Element,
  matchText: string,
  occurrence = 0
): Element | null {
  const needle = normalizeText(matchText);
  if (!needle) return null;
  const targetOcc = Math.max(0, Math.floor(occurrence));
  const paras: Element[] = [];
  collectBodyParagraphsOutsideTables(body, paras);
  let seen = 0;
  for (const para of paras) {
    const plain = normalizeText(extractElementText(para));
    if (plain === needle) {
      if (seen === targetOcc) return para;
      seen += 1;
    }
  }
  return null;
}

function insertBeforeTrailingSectPr(body: Element, node: Element): void {
  const trailingSectPr = firstDirectChild(body, "sectPr");
  if (trailingSectPr) {
    body.insertBefore(node, trailingSectPr);
  } else {
    body.appendChild(node);
  }
}

export function replaceDocxBlockText(
  docXml: string,
  matchText: string,
  newText: string,
  occurrence = 0,
  headingLevel?: 0 | 1 | 2 | 3
): { xml: string; changed: boolean; warning?: string } {
  const doc = parseWordXml(docXml);
  const { body, wNs } = findBodyElement(doc);
  const found = findMatchingParagraphElement(body, matchText, occurrence);
  if (!found) return { xml: docXml, changed: false };
  const res = rewriteParagraphElement(doc, wNs, found, newText, headingLevel);
  if (!res.ok) return { xml: docXml, changed: false, warning: res.warning };
  return { xml: serializer.serializeToString(doc), changed: true };
}

export function appendDocxParagraphXml(docXml: string, paraXml: string): string {
  const bodyCloseIdx = docXml.lastIndexOf("</w:body>");
  if (bodyCloseIdx < 0) {
    throw new Error("word/document.xml 缺少 </w:body> 结束标签");
  }
  const beforeBodyClose = docXml.slice(0, bodyCloseIdx);
  const lastBlockClose = Math.max(
    beforeBodyClose.lastIndexOf("</w:p>"),
    beforeBodyClose.lastIndexOf("</w:tbl>"),
    beforeBodyClose.lastIndexOf("</w:sdt>")
  );
  const trailingSectIdx = beforeBodyClose.indexOf("<w:sectPr", Math.max(0, lastBlockClose));
  const insertAt = trailingSectIdx >= 0 ? trailingSectIdx : bodyCloseIdx;
  return `${docXml.slice(0, insertAt)}${paraXml}${docXml.slice(insertAt)}`;
}

export function insertDocxParagraphAfter(
  docXml: string,
  text: string,
  opts?: {
    afterMatchText?: string;
    occurrence?: number;
    afterTableIndex?: number;
    atStart?: boolean;
    headingLevel?: 1 | 2 | 3;
  }
): { xml: string; inserted: boolean; matchedAnchor: boolean } {
  const doc = parseWordXml(docXml);
  const { body, wNs } = findBodyElement(doc);
  const newPara = createParagraphElement(doc, wNs, text, opts?.headingLevel);

  if (opts?.atStart) {
    body.insertBefore(newPara, body.firstChild);
    return {
      xml: serializer.serializeToString(doc),
      inserted: true,
      matchedAnchor: true,
    };
  }

  if (opts?.afterTableIndex !== undefined) {
    const tables: Element[] = [];
    collectTopLevelTables(body, tables);
    const tbl = tables[Math.floor(opts.afterTableIndex)];
    if (tbl?.parentNode) {
      tbl.parentNode.insertBefore(newPara, tbl.nextSibling);
      return {
        xml: serializer.serializeToString(doc),
        inserted: true,
        matchedAnchor: true,
      };
    }
    insertBeforeTrailingSectPr(body, newPara);
    return {
      xml: serializer.serializeToString(doc),
      inserted: true,
      matchedAnchor: false,
    };
  }

  if (opts?.afterMatchText?.trim()) {
    const anchor = findMatchingParagraphElement(body, opts.afterMatchText, opts.occurrence ?? 0);
    if (anchor?.parentNode) {
      anchor.parentNode.insertBefore(newPara, anchor.nextSibling);
      return {
        xml: serializer.serializeToString(doc),
        inserted: true,
        matchedAnchor: true,
      };
    }
    insertBeforeTrailingSectPr(body, newPara);
    return {
      xml: serializer.serializeToString(doc),
      inserted: true,
      matchedAnchor: false,
    };
  }

  insertBeforeTrailingSectPr(body, newPara);
  return {
    xml: serializer.serializeToString(doc),
    inserted: true,
    matchedAnchor: true,
  };
}

function findPrecedingParagraphSibling(el: Element): Element | null {
  for (let prev = el.previousSibling; prev; prev = prev.previousSibling) {
    if (isElementNode(prev)) {
      return prev.localName === "p" ? prev : null;
    }
  }
  return null;
}

export function deleteDocxParagraph(
  docXml: string,
  matchText: string,
  occurrence = 0
): { xml: string; deleted: boolean } {
  const doc = parseWordXml(docXml);
  const { body, wNs } = findBodyElement(doc);
  const found = findMatchingParagraphElement(body, matchText, occurrence);
  if (!found || !found.parentNode) return { xml: docXml, deleted: false };

  const directPPr = firstDirectChild(found, "pPr");
  const sectPr = directPPr ? firstDirectChild(directPPr, "sectPr") : null;

  if (sectPr) {
    const prevPara = findPrecedingParagraphSibling(found);
    const prevPPr = prevPara ? firstDirectChild(prevPara, "pPr") : null;
    const prevAlreadyHasSect = Boolean(prevPPr && firstDirectChild(prevPPr, "sectPr"));
    if (prevPara && !prevAlreadyHasSect) {
      let targetPPr = prevPPr;
      if (!targetPPr) {
        targetPPr = createWordElement(doc, wNs, "pPr");
        prevPara.insertBefore(targetPPr, prevPara.firstChild);
      }
      const pPrChange = firstDirectChild(targetPPr, "pPrChange");
      targetPPr.insertBefore(sectPr, pPrChange);
      found.parentNode.removeChild(found);
    } else {
      // Preserve <w:sectPr> on an empty shell paragraph so section layout & headers/footers stay intact
      for (const child of Array.from(found.childNodes)) {
        if (child !== directPPr) {
          found.removeChild(child);
        }
      }
    }
  } else {
    found.parentNode.removeChild(found);
  }

  return { xml: serializer.serializeToString(doc), deleted: true };
}

function readGridBefore(rowEl: Element): number {
  const trPr = firstDirectChild(rowEl, "trPr");
  if (!trPr) return 0;
  const gb = firstDirectChild(trPr, "gridBefore");
  const val = gb ? Number(getWordAttr(gb, "val")) : 0;
  return Number.isInteger(val) && val > 0 ? val : 0;
}

function readCellGridSpan(tcEl: Element): number {
  const tcPr = firstDirectChild(tcEl, "tcPr");
  if (!tcPr) return 1;
  const gs = firstDirectChild(tcPr, "gridSpan");
  const val = gs ? Number(getWordAttr(gs, "val")) : 1;
  return Number.isInteger(val) && val > 1 ? val : 1;
}

export function isCellVMergeContinuation(tcEl: Element): boolean {
  const tcPr = firstDirectChild(tcEl, "tcPr");
  if (!tcPr) return false;
  const vm = firstDirectChild(tcPr, "vMerge");
  if (!vm) return false;
  const val = (getWordAttr(vm, "val") ?? "").trim().toLowerCase();
  return val === "" || val === "continue";
}

function cellHasNestedTable(tcEl: Element): boolean {
  const walk = (el: Element): boolean => {
    for (let node = el.firstChild; node; node = node.nextSibling) {
      if (!isElementNode(node)) continue;
      if (node.localName === "tbl") return true;
      if (node.localName === "sdt" || node.localName === "sdtContent" || node.localName === "customXml") {
        if (walk(node)) return true;
      }
    }
    return false;
  };
  return walk(tcEl);
}

function paragraphHasPreservedNonText(paraEl: Element): boolean {
  for (const child of directChildren(paraEl)) {
    if (child.localName === "pPr") continue;
    if (child.localName === "r") {
      if (runHasNonTextContent(child)) return true;
      continue;
    }
    return true;
  }
  return false;
}

export function updateDocxTableCell(
  docXml: string,
  tableIndex: number,
  rowIndex: number,
  colIndex: number,
  text: string
): { xml: string; changed: boolean; warning?: string } {
  const doc = parseWordXml(docXml);
  const { body, wNs } = findBodyElement(doc);
  const tables: Element[] = [];
  collectTopLevelTables(body, tables);
  const tbl = tables[tableIndex];
  if (!tbl) return { xml: docXml, changed: false };
  const rows = directChildren(tbl, "tr");
  const row = rows[rowIndex];
  if (!row) return { xml: docXml, changed: false };

  let gridCol = readGridBefore(row);
  let targetCell: Element | null = null;
  for (const tc of directChildren(row, "tc")) {
    const span = readCellGridSpan(tc);
    if (colIndex >= gridCol && colIndex < gridCol + span) {
      if (colIndex > gridCol) {
        return {
          xml: docXml,
          changed: false,
          warning: "目标单元格属于横向合并的占位列，请编辑合并起始单元格",
        };
      }
      if (isCellVMergeContinuation(tc)) {
        return {
          xml: docXml,
          changed: false,
          warning: "目标单元格属于纵向合并的续行占位格，请编辑合并起始单元格",
        };
      }
      targetCell = tc;
      break;
    }
    gridCol += span;
  }
  if (!targetCell) return { xml: docXml, changed: false };

  if (cellHasNestedTable(targetCell)) {
    return {
      xml: docXml,
      changed: false,
      warning: "目标单元格包含嵌套表格，已跳过原地覆写以保留嵌套结构",
    };
  }

  const directParas = directChildren(targetCell, "p");
  if (directParas.length === 0) {
    targetCell.appendChild(createParagraphElement(doc, wNs, text));
    return { xml: serializer.serializeToString(doc), changed: true };
  }

  if (directParas.length === 1) {
    const res = rewriteParagraphElement(doc, wNs, directParas[0]!, text);
    if (!res.ok) return { xml: docXml, changed: false, warning: res.warning };
    return { xml: serializer.serializeToString(doc), changed: true };
  }

  // Multi-paragraph cell: map newline-delimited lines across direct <w:p> children preserving each paragraph's styles
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < directParas.length; i += 1) {
    const nextLine = i < lines.length ? lines[i]! : "";
    const precheck = checkParagraphRewritable(directParas[i]!, nextLine);
    if (!precheck.ok) {
      return { xml: docXml, changed: false, warning: precheck.warning };
    }
  }

  const sharedCount = Math.min(directParas.length, lines.length);
  for (let i = 0; i < sharedCount; i += 1) {
    rewriteParagraphElement(doc, wNs, directParas[i]!, lines[i]!);
  }

  if (lines.length > directParas.length) {
    const lastPara = directParas[directParas.length - 1]!;
    const templatePPr = firstDirectChild(lastPara, "pPr");
    const templateRPr = extractDirectRunRPr(lastPara);
    const anchor = lastPara.nextSibling;
    for (let i = directParas.length; i < lines.length; i += 1) {
      const extraPara = createParagraphElement(doc, wNs, lines[i]!, undefined, templatePPr, templateRPr);
      targetCell.insertBefore(extraPara, anchor);
    }
  } else if (lines.length < directParas.length) {
    for (let i = lines.length; i < directParas.length; i += 1) {
      const extra = directParas[i]!;
      if (paragraphHasPreservedNonText(extra)) {
        rewriteParagraphElement(doc, wNs, extra, "");
      } else {
        targetCell.removeChild(extra);
      }
    }
  }

  return { xml: serializer.serializeToString(doc), changed: true };
}
