import { posix } from "node:path";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import type JSZip from "jszip";
import {
  appendXmlRelationship,
  decodeXmlEntities,
  encodeXmlText,
  normalizeOfficePartPath,
} from "./OfficeXmlHelpers.js";

const DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MAX_REPLACE_IMAGE_BYTES = 8 * 1024 * 1024;
const serializer = new XMLSerializer();

function parseSlideXml(xml: string): Document {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error("PPT XML 含不安全的 DOCTYPE/ENTITY 声明");
  }
  const fail = (message: string) => {
    throw new Error(`无法读取 PPT XML：${message}`);
  };
  return new DOMParser({
    errorHandler: { warning: () => {}, error: () => {}, fatalError: fail },
  }).parseFromString(xml, "application/xml");
}

function isElement(node: Node | null | undefined): node is Element {
  return Boolean(node && node.nodeType === 1);
}

function directChildren(parent: Element, localName?: string): Element[] {
  const out: Element[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (isElement(node) && (!localName || node.localName === localName)) out.push(node);
  }
  return out;
}

function firstDirectChild(parent: Element | null | undefined, localName: string): Element | null {
  if (!parent) return null;
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (isElement(node) && node.localName === localName) return node;
  }
  return null;
}

function getAttrLocal(el: Element | null | undefined, localName: string): string | null {
  if (!el) return null;
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes.item(i);
    if (attr && attr.localName === localName) return attr.value;
  }
  return null;
}

function isHiddenShape(el: Element, nvWrapName: string): boolean {
  const cNvPr = firstDirectChild(firstDirectChild(el, nvWrapName), "cNvPr");
  const hidden = getAttrLocal(cNvPr, "hidden");
  return hidden === "1" || hidden?.toLowerCase() === "true";
}

function collectTablesInSpTree(container: Element | null, out: Element[], depth = 0): void {
  if (!container || depth > 8) return;
  for (const child of directChildren(container)) {
    if (child.localName === "grpSp") {
      collectTablesInSpTree(child, out, depth + 1);
    } else if (child.localName === "graphicFrame") {
      const tbls = child.getElementsByTagNameNS(DRAWING_NS, "tbl");
      const fallback = tbls.length > 0 ? tbls : child.getElementsByTagName("a:tbl");
      if (fallback.length > 0 && isElement(fallback.item(0))) {
        out.push(fallback.item(0) as Element);
      }
    }
  }
}

function collectVisiblePicsInSpTree(container: Element | null, out: Element[], depth = 0): void {
  if (!container || depth > 8) return;
  for (const child of directChildren(container)) {
    if (child.localName === "grpSp") {
      collectVisiblePicsInSpTree(child, out, depth + 1);
    } else if (child.localName === "pic") {
      if (!isHiddenShape(child, "nvPicPr")) {
        out.push(child);
      }
    }
  }
}

export function readXmlAttr(tagText: string, attrName: string): string | null {
  const escaped = attrName.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  const m = new RegExp(`(?:^|\\s)${escaped}=(?:"([^"]*)"|'([^']*)')`, "i").exec(tagText);
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? "") : null;
}

export function buildDrawingParagraphXml(
  text: string,
  opts?: { size?: number; bold?: boolean; bullet?: boolean; color?: string }
): string {
  const sz = opts?.size ?? 1850;
  const b = opts?.bold ? ' b="1"' : "";
  const clr = opts?.color ?? "1E293B";
  const bullet = Boolean(opts?.bullet);
  const bulletXml = bullet ? '<a:buChar char="\u2022"/>' : "<a:buNone/>";
  return (
    '<a:p><a:pPr algn="l" marL="' +
    (bullet ? "228600" : "0") +
    '" indent="' +
    (bullet ? "-171450" : "0") +
    '"><a:spcAft><a:spcPts val="1000"/></a:spcAft>' +
    bulletXml +
    '</a:pPr><a:r><a:rPr lang="zh-CN" sz="' +
    sz +
    '"' +
    b +
    ' dirty="0"><a:solidFill><a:srgbClr val="' +
    clr +
    '"/></a:solidFill><a:latin typeface="Helvetica Neue"/><a:ea typeface="PingFang SC"/></a:rPr><a:t>' +
    encodeXmlText(text) +
    "</a:t></a:r></a:p>"
  );
}

export function buildStandaloneSlideXml(params: {
  title: string;
  subtitle?: string;
  bullets?: string[];
}): string {
  const titleParas = [
    buildDrawingParagraphXml(params.title, { size: 2800, bold: true, color: "0F172A" }),
    ...(params.subtitle ? [buildDrawingParagraphXml(params.subtitle, { size: 1500, color: "64748B" })] : []),
  ].join("");
  const bodyBullets = (params.bullets && params.bullets.length > 0 ? params.bullets : [""]).filter(
    (x) => x.length > 0
  );
  const bodyParas =
    bodyBullets.length > 0
      ? bodyBullets
          .map((b) => buildDrawingParagraphXml(b, { size: 1850, bullet: true, color: "1E293B" }))
          .join("")
      : '<a:p><a:endParaRPr lang="zh-CN"/></a:p>';
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="SlideTitle"/><p:cNvSpPr txBox="1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="640000" y="360000"/><a:ext cx="10900000" cy="860000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>' +
    titleParas +
    "</p:txBody></p:sp>" +
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="BodyBullets"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="640000" y="1500000"/><a:ext cx="10900000" cy="4700000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>' +
    bodyParas +
    "</p:txBody></p:sp>" +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
  );
}

const TX_BODY_RE = /<p:txBody\b[^>]*>([\s\S]*?)<\/p:txBody>/;

export function rewriteTxBody(spXml: string, nextParas: string): string {
  return spXml.replace(TX_BODY_RE, (full, inner: string) => {
    const openTag = /^<p:txBody\b[^>]*>/.exec(full)?.[0] ?? "<p:txBody>";
    const bodyPr = /<a:bodyPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:bodyPr>)/.exec(inner)?.[0] ?? "<a:bodyPr/>";
    const lstStyle = /<a:lstStyle\b[^>]*?(?:\/>|>[\s\S]*?<\/a:lstStyle>)/.exec(inner)?.[0] ?? "<a:lstStyle/>";
    return `${openTag}${bodyPr}${lstStyle}${nextParas}</p:txBody>`;
  });
}

export function updateSlideXmlTitleAndBullets(
  slideXml: string,
  nextTitle?: string,
  nextBullets?: string[]
): string {
  const shapes: Array<{ start: number; end: number; xml: string; isTitle: boolean }> = [];
  const spRe = /<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g;
  let m: RegExpExecArray | null;
  while ((m = spRe.exec(slideXml)) !== null) {
    const spXml = m[0];
    if (!TX_BODY_RE.test(spXml) || /name=["']Footer["']/i.test(spXml)) continue;
    const isTitle =
      /<p:ph\b[^>]*type=["'](?:title|ctrTitle)["']/i.test(spXml) ||
      /name=["'](?:SlideTitle|CoverTitle|Title[^"']*)["']/i.test(spXml);
    shapes.push({ start: m.index, end: m.index + spXml.length, xml: spXml, isTitle });
  }
  if (!shapes.length) return slideXml;

  let titleIndex = -1;
  if (nextTitle !== undefined) {
    titleIndex = shapes.findIndex((s) => s.isTitle);
    if (titleIndex < 0) titleIndex = 0;
  }
  let bodyIndex = -1;
  if (nextBullets !== undefined) {
    bodyIndex = shapes.findIndex((s, idx) => idx !== titleIndex && !s.isTitle);
    if (bodyIndex < 0) bodyIndex = shapes.findIndex((_, idx) => idx !== titleIndex);
  }

  let out = "";
  let pos = 0;
  for (let i = 0; i < shapes.length; i++) {
    const shape = shapes[i]!;
    out += slideXml.slice(pos, shape.start);
    if (i === titleIndex && nextTitle !== undefined) {
      out += rewriteTxBody(
        shape.xml,
        buildDrawingParagraphXml(nextTitle, { size: 2800, bold: true, color: "0F172A" })
      );
    } else if (i === bodyIndex && nextBullets !== undefined) {
      const paras =
        nextBullets.length > 0
          ? nextBullets
              .map((b) => buildDrawingParagraphXml(b, { size: 1850, bullet: true, color: "1E293B" }))
              .join("")
          : '<a:p><a:endParaRPr lang="zh-CN"/></a:p>';
      out += rewriteTxBody(shape.xml, paras);
    } else {
      out += shape.xml;
    }
    pos = shape.end;
  }
  out += slideXml.slice(pos);
  return out;
}

export function updatePptxTableCell(
  slideXml: string,
  tableIndex: number,
  rowIndex: number,
  colIndex: number,
  text: string
): { xml: string; changed: boolean; warning?: string } {
  const doc = parseSlideXml(slideXml);
  const cSld = firstDirectChild(doc.documentElement, "cSld");
  const spTree = firstDirectChild(cSld, "spTree");
  const tables: Element[] = [];
  collectTablesInSpTree(spTree, tables);
  const tbl = tables[Math.floor(tableIndex)];
  if (!tbl) {
    return { xml: slideXml, changed: false, warning: `未找到第 ${tableIndex + 1} 个表格` };
  }
  const trList = directChildren(tbl, "tr");
  const tr = trList[Math.floor(rowIndex)];
  if (!tr) {
    return { xml: slideXml, changed: false, warning: `未找到表格第 ${rowIndex + 1} 行` };
  }
  const tcList = directChildren(tr, "tc");
  const tc = tcList[Math.floor(colIndex)];
  if (!tc) {
    return { xml: slideXml, changed: false, warning: `未找到表格第 ${colIndex + 1} 列` };
  }
  const hMerge = getAttrLocal(tc, "hMerge");
  const vMerge = getAttrLocal(tc, "vMerge");
  if (
    hMerge === "1" ||
    hMerge?.toLowerCase() === "true" ||
    vMerge === "1" ||
    vMerge?.toLowerCase() === "true"
  ) {
    return {
      xml: slideXml,
      changed: false,
      warning: "目标单元格属于合并占位格，请编辑合并起始单元格",
    };
  }

  let txBody = firstDirectChild(tc, "txBody");
  const aNs = tbl.namespaceURI || DRAWING_NS;
  const createA = (local: string) =>
    aNs ? doc.createElementNS(aNs, `a:${local}`) : doc.createElement(`a:${local}`);

  if (!txBody) {
    txBody = createA("txBody");
    txBody.appendChild(createA("bodyPr"));
    txBody.appendChild(createA("lstStyle"));
    const tcPr = firstDirectChild(tc, "tcPr");
    tc.insertBefore(txBody, tcPr);
  }

  const bodyPr = firstDirectChild(txBody, "bodyPr");
  const lstStyle = firstDirectChild(txBody, "lstStyle");
  const firstPara = firstDirectChild(txBody, "p");
  const pPrTemplate = firstPara ? firstDirectChild(firstPara, "pPr")?.cloneNode(true) : null;
  const firstRun = firstPara ? firstDirectChild(firstPara, "r") : null;
  const rPrTemplate = firstRun ? firstDirectChild(firstRun, "rPr")?.cloneNode(true) : null;
  const endParaRPrTemplate = firstPara ? firstDirectChild(firstPara, "endParaRPr")?.cloneNode(true) : null;

  while (txBody.firstChild) txBody.removeChild(txBody.firstChild);
  txBody.appendChild(bodyPr ?? createA("bodyPr"));
  txBody.appendChild(lstStyle ?? createA("lstStyle"));

  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  for (const line of lines) {
    const p = createA("p");
    if (pPrTemplate) p.appendChild(pPrTemplate.cloneNode(true));
    if (line.length > 0) {
      const r = createA("r");
      if (rPrTemplate) r.appendChild(rPrTemplate.cloneNode(true));
      const t = createA("t");
      const cleanLine = line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
      t.appendChild(doc.createTextNode(cleanLine));
      r.appendChild(t);
      p.appendChild(r);
    } else if (endParaRPrTemplate) {
      p.appendChild(endParaRPrTemplate.cloneNode(true));
    }
    txBody.appendChild(p);
  }

  return { xml: serializer.serializeToString(doc), changed: true };
}

function verifyImageMagicBytes(bytes: Buffer, mimeType: "image/png" | "image/jpeg" | "image/webp"): boolean {
  if (bytes.byteLength < 12) return false;
  if (mimeType === "image/png") {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mimeType === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

const MIME_TO_EXT: Record<"image/png" | "image/jpeg" | "image/webp", string> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/webp": "webp",
};

export async function replacePptxSlideImage(params: {
  zip: JSZip;
  slidePath: string;
  slideXml: string;
  slideRelsXml: string;
  contentTypesXml: string;
  imageIndex: number;
  dataBase64: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  readZipXml: (path: string) => Promise<string | null>;
}): Promise<{
  changed: boolean;
  slideXml: string;
  slideRelsXml: string;
  contentTypesXml: string;
  warning?: string;
}> {
  const cleanB64 = String(params.dataBase64 ?? "")
    .replace(/^data:[^;]+;base64,/i, "")
    .replace(/\s+/g, "");
  const imgBuf = Buffer.from(cleanB64, "base64");
  if (imgBuf.byteLength === 0 || imgBuf.byteLength > MAX_REPLACE_IMAGE_BYTES) {
    throw new Error("替换图片体积无效或超出 8 MB 上限");
  }
  if (!verifyImageMagicBytes(imgBuf, params.mimeType)) {
    throw new Error(`替换图片内容与声明格式（${params.mimeType}）不匹配`);
  }

  const doc = parseSlideXml(params.slideXml);
  const cSld = firstDirectChild(doc.documentElement, "cSld");
  const spTree = firstDirectChild(cSld, "spTree");
  const pics: Element[] = [];
  collectVisiblePicsInSpTree(spTree, pics);
  const pic = pics[Math.floor(params.imageIndex)];
  if (!pic) {
    return {
      changed: false,
      slideXml: params.slideXml,
      slideRelsXml: params.slideRelsXml,
      contentTypesXml: params.contentTypesXml,
      warning: `未找到第 ${params.imageIndex + 1} 张可替换图片`,
    };
  }
  const blipFill = firstDirectChild(pic, "blipFill");
  const blip = firstDirectChild(blipFill, "blip");
  if (!blip) {
    return {
      changed: false,
      slideXml: params.slideXml,
      slideRelsXml: params.slideRelsXml,
      contentTypesXml: params.contentTypesXml,
      warning: "目标图片缺少 blip 引用，无法替换",
    };
  }

  const oldRId = getAttrLocal(blip, "embed");
  const ext = MIME_TO_EXT[params.mimeType];
  let maxMediaNum = 0;
  for (const k of Object.keys(params.zip.files)) {
    const m = /^ppt\/media\/image(\d+)\.[^.]+$/i.exec(k);
    if (m) maxMediaNum = Math.max(maxMediaNum, Number(m[1]));
  }
  const nextMediaName = `image${maxMediaNum + 1}.${ext}`;
  const nextMediaPath = `ppt/media/${nextMediaName}`;
  params.zip.file(nextMediaPath, imgBuf);

  let nextContentTypes = params.contentTypesXml;
  if (!new RegExp(`<Default\\b[^>]*Extension=["']${ext}["']`, "i").test(nextContentTypes)) {
    nextContentTypes = nextContentTypes.replace(
      /<Types\b[^>]*>/,
      (open) => `${open}<Default Extension="${ext}" ContentType="${params.mimeType}"/>`
    );
  }

  let nextRels = params.slideRelsXml;
  const usedIds = new Set(Array.from(nextRels.matchAll(/Id="(rId\d+)"/g), (m) => m[1]));
  let nextIdx = 1;
  while (usedIds.has(`rId${nextIdx}`)) nextIdx += 1;
  const newRId = `rId${nextIdx}`;
  nextRels = appendXmlRelationship(
    nextRels,
    `<Relationship Id="${newRId}" Type="${REL_NS}/image" Target="../media/${nextMediaName}"/>`
  );

  // Bind ONLY this <p:pic> to the fresh media part so sibling slides or duplicate refs stay untouched.
  const rNs = blip.getAttributeNode("r:embed")?.namespaceURI || REL_NS;
  blip.setAttributeNS(rNs, "r:embed", newRId);
  const nextSlideXml = serializer.serializeToString(doc);

  // Clean up old rId and orphaned media file only when nothing else references them.
  if (oldRId && !new RegExp(`\\br:(?:embed|link)=["']${oldRId}["']`).test(nextSlideXml)) {
    const escId = oldRId.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
    const relRe = new RegExp(`<Relationship\\b[^>]*\\bId="${escId}"[^>]*?(?:\\/>|>\\s*<\\/Relationship>)`);
    const oldMatch = relRe.exec(nextRels);
    const oldTarget = oldMatch ? readXmlAttr(oldMatch[0], "Target") : null;
    nextRels = nextRels.replace(relRe, "");
    if (oldTarget) {
      const oldPart = normalizeOfficePartPath(oldTarget, "ppt/slides");
      const oldBase = posix.basename(oldPart);
      if (oldPart.startsWith("ppt/media/")) {
        let stillReferenced = nextRels.includes(oldBase);
        if (!stillReferenced) {
          for (const key of Object.keys(params.zip.files)) {
            if (!key.endsWith(".rels")) continue;
            if (key === `ppt/slides/_rels/${posix.basename(params.slidePath)}.rels`) continue;
            const otherRels = await params.readZipXml(key);
            if (otherRels?.includes(oldBase)) {
              stillReferenced = true;
              break;
            }
          }
        }
        if (!stillReferenced) params.zip.remove(oldPart);
      }
    }
  }

  return {
    changed: true,
    slideXml: nextSlideXml,
    slideRelsXml: nextRels,
    contentTypesXml: nextContentTypes,
  };
}
