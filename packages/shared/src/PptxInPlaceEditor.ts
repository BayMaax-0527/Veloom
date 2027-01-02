import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, posix } from "node:path";
import { withPathWriteLock } from "./DirectoryWriteLock.js";
import type { PptxEditOp } from "./OfficeEditTypes.js";
import {
  appendXmlRelationship,
  buildNotesParagraphsXml,
  classifySlideRelOwnership,
  decodeXmlEntities,
  encodeXmlText,
  extractSlideNotesBodyText,
  normalizeOfficePartPath,
  type OfficeWrite,
  replaceRunText,
  stripSlideElementsReferencingRIds,
  writeBufferAtomically,
} from "./OfficeXmlHelpers.js";
import {
  buildStandaloneSlideXml,
  readXmlAttr,
  replacePptxSlideImage,
  rewriteTxBody,
  updatePptxTableCell,
  updateSlideXmlTitleAndBullets,
} from "./PptxTableAndMediaOps.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_ARCHIVE_BYTES,
  readBoundedZipBuffer,
  readBoundedZipText,
  type ZipByteTracker,
} from "./SafeOfficeZip.js";

export type { PptxEditOp };

export interface PptxInPlaceEditResult {
  written?: OfficeWrite;
  ok: true;
  path: string;
  appliedOps: number;
  replacements: number;
  slideCount: number;
  changedSlides: number[];
  structureChanges?: { page: number; before: string; after: string }[];
  warnings: string[];
}

export function replaceTextInDrawingXml(
  xml: string,
  find: string,
  replace: string,
  replaceAll = true
): { xml: string; count: number } {
  if (!find) return { xml, count: 0 };
  let totalCount = 0;

  const replaceParagraph = (paraXml: string): string => {
    if (!replaceAll && totalCount >= 1) return paraXml;
    const segments = paraXml.split(/(<a:br\b[^>]*\/>|<a:fld\b[^>]*>[\s\S]*?<\/a:fld>)/g);
    if (segments.length > 1) {
      return segments.map((seg, idx) => (idx % 2 === 1 ? seg : replaceParagraph(seg))).join("");
    }
    const nodes: Array<{
      start: number;
      end: number;
      openTag: string;
      text: string;
      textStart: number;
      textEnd: number;
    }> = [];
    const atRe = /(<a:t(?:\s[^>]*)?(?<!\/)>)([\s\S]*?)<\/a:t>/g;
    let m: RegExpExecArray | null;
    let cursor = 0;
    while ((m = atRe.exec(paraXml)) !== null) {
      const decoded = decodeXmlEntities(m[2]!);
      nodes.push({
        start: m.index,
        end: m.index + m[0].length,
        openTag: m[1]!,
        text: decoded,
        textStart: cursor,
        textEnd: cursor + decoded.length,
      });
      cursor += decoded.length;
    }
    if (nodes.length === 0) return paraXml;
    const fullText = nodes.map((n) => n.text).join("");
    if (!fullText.includes(find)) return paraXml;

    const matchRanges: Array<{ start: number; end: number }> = [];
    let searchFrom = 0;
    while (searchFrom <= fullText.length) {
      const idx = fullText.indexOf(find, searchFrom);
      if (idx < 0) break;
      matchRanges.push({ start: idx, end: idx + find.length });
      totalCount += 1;
      searchFrom = idx + find.length;
      if (!replaceAll) break;
    }
    if (matchRanges.length === 0) return paraXml;

    const nodeTexts = replaceRunText(nodes, matchRanges, find, replace);

    let out = "";
    let lastPos = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      out += paraXml.slice(lastPos, nodes[i]!.start);
      out +=
        nodeTexts[i] === nodes[i]!.text
          ? paraXml.slice(nodes[i]!.start, nodes[i]!.end)
          : nodes[i]!.openTag + encodeXmlText(nodeTexts[i]!) + "</a:t>";
      lastPos = nodes[i]!.end;
    }
    out += paraXml.slice(lastPos);
    return out;
  };

  const nextXml = xml.replace(/<a:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/a:p>/g, (para) => replaceParagraph(para));
  return { xml: nextXml, count: totalCount };
}

export async function editPptxInPlace(
  filePath: string,
  ops: PptxEditOp[],
  recheck?: () => Promise<void>
): Promise<PptxInPlaceEditResult> {
  if (extname(filePath).toLowerCase() !== ".pptx") {
    throw new Error("原地修改仅支持 .pptx 演示文稿格式");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("请至少提供一项 PPT 修改操作 (ops)");
  }
  const resolved = await realpath(filePath);
  return withPathWriteLock(resolved, () => editPptxLocked(resolved, ops, recheck));
}

async function editPptxLocked(
  filePath: string,
  ops: PptxEditOp[],
  recheck?: () => Promise<void>
): Promise<PptxInPlaceEditResult> {
  await recheck?.();
  const info = await stat(filePath);
  if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
    throw new Error("PowerPoint 文件体积超出 32 MB 原地编辑安全上限");
  }
  const { buffer, ...result } = await editPptxBuffer(await readFile(filePath), ops);
  if (result.appliedOps) result.written = await writeBufferAtomically(filePath, buffer, recheck);
  return { path: filePath, ...result };
}

/** Shares the exact Office transformation between an in-memory preview and a file edit. */
export async function editPptxBuffer(
  rawBuf: Buffer,
  ops: PptxEditOp[]
): Promise<Omit<PptxInPlaceEditResult, "path"> & { buffer: Buffer }> {
  const zip = await loadBoundedOfficeZip(rawBuf);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  const xmlCache = new Map<string, string>();
  const writeZipXml = (entryPath: string, xml: string) => {
    xmlCache.set(entryPath, xml);
    zip.file(entryPath, xml);
  };
  const removeZipXml = (entryPath: string) => {
    xmlCache.delete(entryPath);
    zip.remove(entryPath);
  };
  const readZipXml = async (entryPath: string): Promise<string | null> => {
    if (xmlCache.has(entryPath)) return xmlCache.get(entryPath)!;
    const f = zip.file(entryPath);
    if (!f) return null;
    const xml = await readBoundedZipText(f, tracker);
    if (/<!DOCTYPE/i.test(xml)) throw new Error("PPT XML 含不安全的 DOCTYPE 声明");
    xmlCache.set(entryPath, xml);
    return xml;
  };

  let presXml = await readZipXml("ppt/presentation.xml");
  let presRelsXml = await readZipXml("ppt/_rels/presentation.xml.rels");
  let contentTypesXml = await readZipXml("[Content_Types].xml");
  if (!presXml || !presRelsXml || !contentTypesXml) {
    throw new Error("无法识别的 .pptx 文件结构（缺少 presentation.xml）");
  }

  interface OrderedSlide {
    rId: string;
    sldId: number;
    slidePath: string;
  }

  const parseOrderedSlides = (pXml: string, rXml: string): OrderedSlide[] => {
    const relMap = new Map<string, string>();
    const relRe = /<Relationship\b([^>]*)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(rXml)) !== null) {
      const id = readXmlAttr(rm[1]!, "Id");
      const target = readXmlAttr(rm[1]!, "Target");
      if (id && target) relMap.set(id, target);
    }
    const list: OrderedSlide[] = [];
    const sldRe = /<p:sldId\b([^>]*)\/?>/g;
    let sm: RegExpExecArray | null;
    while ((sm = sldRe.exec(pXml)) !== null) {
      const rId = readXmlAttr(sm[1]!, "r:id");
      const sldId = Number(readXmlAttr(sm[1]!, "id") || 256);
      const target = rId ? relMap.get(rId) : undefined;
      if (rId && target) {
        list.push({ rId, sldId, slidePath: normalizeOfficePartPath(target, "ppt") });
      }
    }
    return list;
  };

  const orderedSlides = parseOrderedSlides(presXml, presRelsXml);
  const originalPages = new Map(orderedSlides.map((slide, i) => [slide, i + 1]));
  const movedSlides = new Set<(typeof orderedSlides)[number]>();
  const changedImages = new Map<(typeof orderedSlides)[number], Set<number>>();
  let appliedOps = 0;
  let replacements = 0;
  const changedSlides = new Set<number>();
  const warnings: string[] = [];

  const resolveDefaultSlideLayoutRelTarget = async (): Promise<string> => {
    for (const sl of orderedSlides) {
      const rels = await readZipXml("ppt/slides/_rels/" + basename(sl.slidePath) + ".rels");
      if (!rels) continue;
      const m =
        /Type="[^"]*\/slideLayout"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Type="[^"]*\/slideLayout"/.exec(
          rels
        );
      const target = m?.[1] ?? m?.[2];
      if (target) return target;
    }
    const existingLayouts = Object.keys(zip.files)
      .filter((k) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(k))
      .sort((a, b) => {
        const na = Number(/slideLayout(\d+)\.xml$/.exec(a)?.[1] ?? 0);
        const nb = Number(/slideLayout(\d+)\.xml$/.exec(b)?.[1] ?? 0);
        return na - nb;
      });
    if (existingLayouts.length > 0) {
      return "../slideLayouts/" + basename(existingLayouts[0]!);
    }
    return "../slideLayouts/slideLayout1.xml";
  };

  const replaceSldIdLst = (xml: string, rebuiltLst: string): string => {
    const sldIdLstRe = /<p:sldIdLst(?:\s[^>]*)?\/>|<p:sldIdLst(?:\s[^>]*)?>[\s\S]*?<\/p:sldIdLst>/;
    if (sldIdLstRe.test(xml)) {
      return xml.replace(sldIdLstRe, () => `<p:sldIdLst>${rebuiltLst}</p:sldIdLst>`);
    }
    return xml.replace(/<\/p:presentation>/, () => `<p:sldIdLst>${rebuiltLst}</p:sldIdLst></p:presentation>`);
  };

  const ensureSlideNotes = async (slidePath: string, notesText: string): Promise<void> => {
    const slideName = basename(slidePath);
    const relsPath = "ppt/slides/_rels/" + slideName + ".rels";
    const defaultLayoutTarget = await resolveDefaultSlideLayoutRelTarget();
    let slideRels =
      (await readZipXml(relsPath)) ??
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="' +
        encodeXmlText(defaultLayoutTarget) +
        '"/></Relationships>';
    const existingNote = /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/.exec(slideRels);
    let notePath = existingNote?.[1] ? normalizeOfficePartPath(existingNote[1], "ppt/slides") : "";
    if (!notePath) {
      let maxNote = 0;
      for (const k of Object.keys(zip.files)) {
        const m = /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/.exec(k);
        if (m) maxNote = Math.max(maxNote, Number(m[1]));
      }
      const nextN = maxNote + 1;
      notePath = "ppt/notesSlides/notesSlide" + nextN + ".xml";
      const usedRelIds = new Set(Array.from(slideRels.matchAll(/Id="(rId\d+)"/g), (m) => m[1]));
      let nextRelIdx = 2;
      while (usedRelIds.has("rId" + nextRelIdx)) nextRelIdx += 1;
      slideRels = appendXmlRelationship(
        slideRels,
        '<Relationship Id="rId' +
          nextRelIdx +
          '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide' +
          nextN +
          '.xml"/>'
      );
      writeZipXml(relsPath, slideRels);
      writeZipXml(
        "ppt/notesSlides/_rels/notesSlide" + nextN + ".xml.rels",
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/' +
          slideName +
          '"/></Relationships>'
      );
      if (!contentTypesXml!.includes("/" + notePath)) {
        contentTypesXml = contentTypesXml!.replace(
          /<\/Types>/,
          '<Override PartName="/' +
            notePath +
            '" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/></Types>'
        );
      }
    }
    writeZipXml(
      notePath,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>' +
        buildNotesParagraphsXml(notesText) +
        "</p:txBody></p:sp></p:spTree></p:cSld></p:notes>"
    );
  };

  const cloneSingleOwnerPart = async (partPath: string, depth = 0): Promise<string | null> => {
    if (depth > 3) return null;
    const srcEntry = zip.file(partPath);
    if (!srcEntry || srcEntry.dir) return null;
    const dir = posix.dirname(partPath);
    const base = posix.basename(partPath);
    const numMatch = /^(.+?)(\d+)(\.[^.]+)$/.exec(base);
    const stem = numMatch ? numMatch[1]! : base.slice(0, base.length - posix.extname(base).length);
    const ext = numMatch ? numMatch[3]! : posix.extname(base);
    let maxNum = 0;
    const nameRe = new RegExp(
      `^${stem.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&")}(\\d+)${ext.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&")}$`,
      "i"
    );
    for (const k of Object.keys(zip.files)) {
      if (posix.dirname(k) !== dir) continue;
      const m = nameRe.exec(posix.basename(k));
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    const nextPath = `${dir}/${stem}${maxNum + 1}${ext}`;
    if (xmlCache.has(partPath)) writeZipXml(nextPath, xmlCache.get(partPath)!);
    else zip.file(nextPath, await readBoundedZipBuffer(srcEntry, tracker));
    const origPartEsc = `/${partPath}`.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
    const overrideMatch = new RegExp(
      `<Override\\b[^>]*PartName="${origPartEsc}"[^>]*ContentType="([^"]+)"|<Override\\b[^>]*ContentType="([^"]+)"[^>]*PartName="${origPartEsc}"`,
      "i"
    ).exec(contentTypesXml!);
    const ct = overrideMatch?.[1] ?? overrideMatch?.[2];
    if (ct && !contentTypesXml!.includes(`PartName="/${nextPath}"`)) {
      contentTypesXml = contentTypesXml!.replace(
        /<\/Types>/,
        () => `<Override PartName="/${nextPath}" ContentType="${ct}"/></Types>`
      );
    }
    const childRels = await readZipXml(`${dir}/_rels/${base}.rels`);
    if (childRels) {
      let nextChildRels = childRels;
      for (const rm of childRels.matchAll(/<Relationship\b[^>]*?(?:\/>|>\s*<\/Relationship>)/g)) {
        const tag = rm[0];
        if (readXmlAttr(tag, "TargetMode")?.toLowerCase() === "external") continue;
        const target = readXmlAttr(tag, "Target");
        const { kind, shortName } = classifySlideRelOwnership(readXmlAttr(tag, "Type") ?? "");
        if (!target || (kind !== "cloneable" && shortName !== "package" && shortName !== "oleobject"))
          continue;
        const clonedChild = await cloneSingleOwnerPart(normalizeOfficePartPath(target, dir), depth + 1);
        if (clonedChild) {
          const relTarget = posix.relative(dir, clonedChild);
          const replaced = tag.replace(
            /\bTarget=(?:"[^"]*"|'[^']*')/,
            () => `Target="${encodeXmlText(relTarget)}"`
          );
          nextChildRels = nextChildRels.replace(tag, () => replaced);
        }
      }
      writeZipXml(`${dir}/_rels/${posix.basename(nextPath)}.rels`, nextChildRels);
    }
    return nextPath;
  };

  for (const rawOp of ops) {
    if (!rawOp || typeof rawOp !== "object") continue;

    if (rawOp.op === "replace_text") {
      const find = String(rawOp.find ?? "");
      const replace = String(rawOp.replace ?? "");
      if (!find) continue;
      const replaceAll = rawOp.replaceAll !== false;
      const indices =
        Array.isArray(rawOp.slideNumbers) && rawOp.slideNumbers.length > 0
          ? Array.from(
              new Set(
                rawOp.slideNumbers
                  .map((n) => Math.floor(Number(n)) - 1)
                  .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < orderedSlides.length)
              )
            )
          : typeof rawOp.slideNumber === "number"
            ? [Math.floor(rawOp.slideNumber) - 1]
            : orderedSlides.map((_, idx) => idx);
      let opCount = 0;
      for (const idx of indices) {
        const entry = orderedSlides[idx];
        if (!entry) continue;
        const xml = await readZipXml(entry.slidePath);
        if (xml) {
          const res = replaceTextInDrawingXml(xml, find, replace, replaceAll);
          if (res.count > 0) {
            writeZipXml(entry.slidePath, res.xml);
            opCount += res.count;
            changedSlides.add(idx + 1);
            if (!replaceAll) break;
          }
        }
        if (rawOp.includeNotes !== false) {
          const slideName = basename(entry.slidePath);
          const rels = await readZipXml("ppt/slides/_rels/" + slideName + ".rels");
          const noteMatch = rels ? /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/.exec(rels) : null;
          if (noteMatch?.[1]) {
            const notePath = normalizeOfficePartPath(noteMatch[1], "ppt/slides");
            const noteXml = await readZipXml(notePath);
            if (noteXml) {
              const nRes = replaceTextInDrawingXml(noteXml, find, replace, replaceAll);
              if (nRes.count > 0) {
                writeZipXml(notePath, nRes.xml);
                opCount += nRes.count;
                changedSlides.add(idx + 1);
                if (!replaceAll) break;
              }
            }
          }
        }
      }
      if (opCount > 0) {
        replacements += opCount;
        appliedOps += 1;
      } else {
        warnings.push("未在幻灯片中找到待替换文本：「" + find.slice(0, 40) + "」");
      }
      continue;
    }

    if (rawOp.op === "update_slide") {
      const slideNo = Math.floor(Number(rawOp.slideNumber));
      const target = Number.isInteger(slideNo) ? orderedSlides[slideNo - 1] : undefined;
      if (!target) {
        throw new Error(
          "幻灯片页码超出范围：第 " + rawOp.slideNumber + " 页（当前共 " + orderedSlides.length + " 页）"
        );
      }
      const xml = await readZipXml(target.slidePath);
      if (!xml) throw new Error("无法读取第 " + slideNo + " 页幻灯片 XML");
      const nextXml = updateSlideXmlTitleAndBullets(
        xml,
        typeof rawOp.title === "string" ? rawOp.title : undefined,
        Array.isArray(rawOp.bullets) ? rawOp.bullets.map(String) : undefined
      );
      writeZipXml(target.slidePath, nextXml);
      if (typeof rawOp.notes === "string") {
        await ensureSlideNotes(target.slidePath, rawOp.notes);
      }
      changedSlides.add(slideNo);
      appliedOps += 1;
      continue;
    }

    if (rawOp.op === "add_slide") {
      let maxSlideFileNum = 0;
      for (const k of Object.keys(zip.files)) {
        const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(k);
        if (m) maxSlideFileNum = Math.max(maxSlideFileNum, Number(m[1]));
      }
      const nextFileNum = maxSlideFileNum + 1;
      const newSlidePath = "ppt/slides/slide" + nextFileNum + ".xml";
      const usedRIds = new Set(Array.from(presRelsXml.matchAll(/Id="(rId\d+)"/g), (m) => m[1]));
      let relIdx = orderedSlides.length + 2;
      while (usedRIds.has("rId" + relIdx)) relIdx += 1;
      const newRId = "rId" + relIdx;
      const maxSldId = orderedSlides.reduce((mx, s) => Math.max(mx, s.sldId), 255);
      const newSldId = maxSldId + 1;

      writeZipXml(
        newSlidePath,
        buildStandaloneSlideXml({
          title: String(rawOp.title ?? "新增幻灯片"),
          subtitle: typeof rawOp.subtitle === "string" ? rawOp.subtitle : undefined,
          bullets: Array.isArray(rawOp.bullets) ? rawOp.bullets.map(String) : undefined,
        })
      );
      const defaultLayoutTarget = await resolveDefaultSlideLayoutRelTarget();
      writeZipXml(
        "ppt/slides/_rels/slide" + nextFileNum + ".xml.rels",
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="' +
          encodeXmlText(defaultLayoutTarget) +
          '"/></Relationships>'
      );
      if (typeof rawOp.notes === "string" && rawOp.notes.trim()) {
        await ensureSlideNotes(newSlidePath, rawOp.notes);
      }

      presRelsXml = appendXmlRelationship(
        presRelsXml,
        '<Relationship Id="' +
          newRId +
          '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' +
          nextFileNum +
          '.xml"/>'
      );
      if (!contentTypesXml.includes("/" + newSlidePath)) {
        contentTypesXml = contentTypesXml.replace(
          /<\/Types>/,
          '<Override PartName="/' +
            newSlidePath +
            '" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'
        );
      }

      const rawAfter = typeof rawOp.afterSlideNumber === "number" ? rawOp.afterSlideNumber : rawOp.afterSlide;
      const insertIdx =
        typeof rawAfter === "number" && Number.isFinite(rawAfter)
          ? Math.max(0, Math.min(orderedSlides.length, Math.floor(rawAfter)))
          : orderedSlides.length;
      orderedSlides.splice(insertIdx, 0, { rId: newRId, sldId: newSldId, slidePath: newSlidePath });
      const rebuiltLst = orderedSlides
        .map((s) => '<p:sldId id="' + s.sldId + '" r:id="' + s.rId + '"/>')
        .join("");
      presXml = replaceSldIdLst(presXml, rebuiltLst);
      changedSlides.add(insertIdx + 1);
      appliedOps += 1;
      continue;
    }

    if (rawOp.op === "delete_slide") {
      const slideNo = Math.floor(Number(rawOp.slideNumber));
      if (orderedSlides.length <= 1) {
        throw new Error("演示文稿至少需保留 1 页幻灯片，无法删除最后一页");
      }
      if (!Number.isInteger(slideNo) || slideNo < 1 || slideNo > orderedSlides.length) {
        throw new Error(
          "幻灯片页码超出范围：第 " + rawOp.slideNumber + " 页（当前共 " + orderedSlides.length + " 页）"
        );
      }
      const [removed] = orderedSlides.splice(slideNo - 1, 1);
      if (removed && !orderedSlides.some((sl) => sl.slidePath === removed.slidePath)) {
        const removedSlideRelsPath = "ppt/slides/_rels/" + basename(removed.slidePath) + ".rels";
        const removedSlideRels = await readZipXml(removedSlideRelsPath);
        const removedParts = new Set<string>(["/" + removed.slidePath]);
        if (removedSlideRels) {
          const noteMatch = /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/.exec(removedSlideRels);
          if (noteMatch?.[1]) {
            const notePath = normalizeOfficePartPath(noteMatch[1], "ppt/slides");
            let noteStillUsed = false;
            for (const sl of orderedSlides) {
              const otherRels = await readZipXml("ppt/slides/_rels/" + basename(sl.slidePath) + ".rels");
              if (otherRels && otherRels.includes(basename(notePath))) {
                noteStillUsed = true;
                break;
              }
            }
            if (!noteStillUsed) {
              removeZipXml(notePath);
              removeZipXml("ppt/notesSlides/_rels/" + basename(notePath) + ".rels");
              removedParts.add("/" + notePath);
            }
          }
        }
        removeZipXml(removed.slidePath);
        removeZipXml(removedSlideRelsPath);
        const escapedRId = removed.rId.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
        presRelsXml = presRelsXml.replace(
          new RegExp(
            '<Relationship\\b[^>]*\\bId="' + escapedRId + '"[^>]*?(?:\\/>|>\\s*<\\/Relationship>)',
            "g"
          ),
          ""
        );
        contentTypesXml = contentTypesXml.replace(/<Override\b[^>]*?(?:\/>|>\s*<\/Override>)/g, (tag) => {
          const partName = readXmlAttr(tag, "PartName");
          return partName && removedParts.has(partName) ? "" : tag;
        });
      }
      const rebuiltLst = orderedSlides
        .map((sl) => '<p:sldId id="' + sl.sldId + '" r:id="' + sl.rId + '"/>')
        .join("");
      presXml = replaceSldIdLst(presXml, rebuiltLst);
      if (removed) {
        const escapedRemovedRId = removed.rId.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
        const escapedRemovedSldId = String(removed.sldId).replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
        presXml = presXml.replace(/<p:custShowLst\b[^>]*>[\s\S]*?<\/p:custShowLst>/g, (block) =>
          block.replace(
            new RegExp(
              '<p:sld\\b[^>]*\\br:id="' + escapedRemovedRId + '"[^>]*?(?:\\/>|>\\s*<\\/p:sld>)',
              "g"
            ),
            ""
          )
        );
        presXml = presXml.replace(
          /<([A-Za-z0-9]+:)?sectionLst\b[^>]*>[\s\S]*?<\/(?:\1)?sectionLst>/g,
          (block) =>
            block.replace(
              new RegExp(
                '<(?:[A-Za-z0-9]+:)?sldId\\b[^>]*\\bid="' +
                  escapedRemovedSldId +
                  '"[^>]*?(?:\\/>|>\\s*<\\/(?:[A-Za-z0-9]+:)?sldId>)',
                "g"
              ),
              ""
            )
        );
      }
      changedSlides.add(slideNo);
      appliedOps += 1;
      continue;
    }

    if (rawOp.op === "update_shape_text") {
      const slideNo = Math.floor(Number(rawOp.slideNumber));
      const target = Number.isInteger(slideNo) ? orderedSlides[slideNo - 1] : undefined;
      if (!target) {
        throw new Error(
          "幻灯片页码超出范围：第 " + rawOp.slideNumber + " 页（当前共 " + orderedSlides.length + " 页）"
        );
      }
      const xml = await readZipXml(target.slidePath);
      if (!xml) throw new Error("无法读取第 " + slideNo + " 页幻灯片 XML");
      const needle = String(rawOp.matchText ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/\s+/g, " ")
        .trim();
      const targetOcc = Math.max(0, Math.floor(Number(rawOp.occurrence ?? 0)));
      let seen = 0;
      let matched = false;
      const nextXml = xml.replace(/<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g, (spXml) => {
        if (matched) return spXml;
        const txMatch = /<p:txBody\b[^>]*>([\s\S]*?)<\/p:txBody>/.exec(spXml);
        if (!txMatch) return spXml;
        const paras = Array.from(txMatch[1]!.matchAll(/<a:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/a:p>/g)).map(
          (pm) => {
            const parts: string[] = [];
            const tokenRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/g;
            let tm: RegExpExecArray | null;
            while ((tm = tokenRe.exec(pm[0])) !== null) {
              parts.push(tm[1] !== undefined ? decodeXmlEntities(tm[1]) : "\n");
            }
            return parts.join("");
          }
        );
        const shapeNorm = paras.join("\n").replace(/\s+/g, " ").trim();
        if (!needle || shapeNorm !== needle) return spXml;
        if (seen !== targetOcc) {
          seen += 1;
          return spXml;
        }
        matched = true;
        const pPr = /<a:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:pPr>)/.exec(txMatch[1]!)?.[0] ?? "";
        const rPr = /<a:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:rPr>)/.exec(txMatch[1]!)?.[0] ?? "";
        const lines = String(rawOp.newText ?? "")
          .replace(/\r\n?/g, "\n")
          .split("\n");
        const rebuiltParas = lines
          .map((line) => `<a:p>${pPr}<a:r>${rPr}<a:t>${encodeXmlText(line)}</a:t></a:r></a:p>`)
          .join("");
        return rewriteTxBody(spXml, rebuiltParas);
      });
      if (matched) {
        writeZipXml(target.slidePath, nextXml);
        changedSlides.add(slideNo);
        replacements += 1;
        appliedOps += 1;
      } else {
        warnings.push("未在第 " + slideNo + " 页找到目标文本框：「" + needle.slice(0, 40) + "」");
      }
      continue;
    }

    if (rawOp.op === "update_notes") {
      const slideNo = Math.floor(Number(rawOp.slideNumber));
      const target = Number.isInteger(slideNo) ? orderedSlides[slideNo - 1] : undefined;
      if (!target) {
        throw new Error(
          "幻灯片页码超出范围：第 " + rawOp.slideNumber + " 页（当前共 " + orderedSlides.length + " 页）"
        );
      }
      await ensureSlideNotes(target.slidePath, String(rawOp.notes ?? ""));
      changedSlides.add(slideNo);
      appliedOps += 1;
      continue;
    }

    if (rawOp.op === "move_slide") {
      const fromNo = Math.floor(Number(rawOp.fromSlide));
      const toNo = Math.floor(Number(rawOp.toSlide));
      if (
        !Number.isInteger(fromNo) ||
        !Number.isInteger(toNo) ||
        fromNo < 1 ||
        fromNo > orderedSlides.length ||
        toNo < 1 ||
        toNo > orderedSlides.length
      ) {
        throw new Error(`幻灯片移动页码超出范围：${fromNo} -> ${toNo}（共 ${orderedSlides.length} 页）`);
      }
      if (fromNo !== toNo) {
        const [moved] = orderedSlides.splice(fromNo - 1, 1);
        orderedSlides.splice(toNo - 1, 0, moved!);
        movedSlides.add(moved!);
        const rebuiltLst = orderedSlides
          .map((sl) => '<p:sldId id="' + sl.sldId + '" r:id="' + sl.rId + '"/>')
          .join("");
        presXml = replaceSldIdLst(presXml, rebuiltLst);
        changedSlides.add(toNo);
        appliedOps += 1;
      }
      continue;
    }

    if (rawOp.op === "duplicate_slide") {
      const slideNo = Math.floor(Number(rawOp.slideNumber));
      const source = Number.isInteger(slideNo) ? orderedSlides[slideNo - 1] : undefined;
      if (!source) {
        throw new Error(
          "幻灯片页码超出范围：第 " + rawOp.slideNumber + " 页（当前共 " + orderedSlides.length + " 页）"
        );
      }
      const srcXml = await readZipXml(source.slidePath);
      if (!srcXml) throw new Error("无法读取第 " + slideNo + " 页幻灯片 XML");
      let maxSlideFileNum = 0;
      for (const k of Object.keys(zip.files)) {
        const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(k);
        if (m) maxSlideFileNum = Math.max(maxSlideFileNum, Number(m[1]));
      }
      const nextFileNum = maxSlideFileNum + 1;
      const newSlidePath = "ppt/slides/slide" + nextFileNum + ".xml";
      const usedRIds = new Set(Array.from(presRelsXml.matchAll(/Id="(rId\d+)"/g), (m) => m[1]));
      let relIdx = orderedSlides.length + 2;
      while (usedRIds.has("rId" + relIdx)) relIdx += 1;
      const newRId = "rId" + relIdx;
      const maxSldId = orderedSlides.reduce((mx, s) => Math.max(mx, s.sldId), 255);
      const newSldId = maxSldId + 1;

      let dupSlideXml = srcXml;
      const srcRelsPath = "ppt/slides/_rels/" + basename(source.slidePath) + ".rels";
      const srcRels = await readZipXml(srcRelsPath);
      let clonedNotesText: string | null = null;
      if (srcRels) {
        const noteMatch = /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/.exec(srcRels);
        if (noteMatch?.[1]) {
          const noteXml = await readZipXml(normalizeOfficePartPath(noteMatch[1], "ppt/slides"));
          if (noteXml) clonedNotesText = extractSlideNotesBodyText(noteXml);
        }
        let cleanedRels = srcRels;
        const strippedRIds = new Set<string>();
        const skippedRelNames = new Set<string>();
        for (const rm of srcRels.matchAll(/<Relationship\b[^>]*?(?:\/>|>\s*<\/Relationship>)/g)) {
          const tag = rm[0];
          const rId = readXmlAttr(tag, "Id");
          const target = readXmlAttr(tag, "Target");
          const { kind, shortName } = classifySlideRelOwnership(readXmlAttr(tag, "Type") ?? "");
          if (kind === "notes") {
            cleanedRels = cleanedRels.replace(tag, "");
            continue;
          }
          if (readXmlAttr(tag, "TargetMode")?.toLowerCase() === "external" || !target) continue;
          if (kind === "cloneable") {
            const clonedPart = await cloneSingleOwnerPart(normalizeOfficePartPath(target, "ppt/slides"));
            if (clonedPart) {
              const relTarget = posix.relative("ppt/slides", clonedPart);
              const replaced = tag.replace(
                /\bTarget=(?:"[^"]*"|'[^']*')/,
                () => `Target="${encodeXmlText(relTarget)}"`
              );
              cleanedRels = cleanedRels.replace(tag, () => replaced);
              continue;
            }
            cleanedRels = cleanedRels.replace(tag, "");
            if (rId) strippedRIds.add(rId);
            skippedRelNames.add(shortName);
            continue;
          }
          if (kind === "uncloneable") {
            cleanedRels = cleanedRels.replace(tag, "");
            if (rId) strippedRIds.add(rId);
            skippedRelNames.add(shortName);
          }
        }
        if (strippedRIds.size > 0) {
          dupSlideXml = stripSlideElementsReferencingRIds(dupSlideXml, strippedRIds);
          warnings.push(
            `复制第 ${slideNo} 页时已跳过不支持直接复制的单归属部件（${[...skippedRelNames].join("、")}），避免共享 OPC 关系损坏文件`
          );
        }
        writeZipXml("ppt/slides/_rels/slide" + nextFileNum + ".xml.rels", cleanedRels);
      } else {
        const defaultLayoutTarget = await resolveDefaultSlideLayoutRelTarget();
        writeZipXml(
          "ppt/slides/_rels/slide" + nextFileNum + ".xml.rels",
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="' +
            encodeXmlText(defaultLayoutTarget) +
            '"/></Relationships>'
        );
      }
      writeZipXml(newSlidePath, dupSlideXml);
      if (clonedNotesText && clonedNotesText.trim()) {
        await ensureSlideNotes(newSlidePath, clonedNotesText);
      }
      presRelsXml = appendXmlRelationship(
        presRelsXml,
        '<Relationship Id="' +
          newRId +
          '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' +
          nextFileNum +
          '.xml"/>'
      );
      if (!contentTypesXml.includes("/" + newSlidePath)) {
        contentTypesXml = contentTypesXml.replace(
          /<\/Types>/,
          '<Override PartName="/' +
            newSlidePath +
            '" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'
        );
      }
      orderedSlides.splice(slideNo, 0, { rId: newRId, sldId: newSldId, slidePath: newSlidePath });
      const rebuiltLst = orderedSlides
        .map((sl) => '<p:sldId id="' + sl.sldId + '" r:id="' + sl.rId + '"/>')
        .join("");
      presXml = replaceSldIdLst(presXml, rebuiltLst);
      changedSlides.add(slideNo + 1);
      appliedOps += 1;
      continue;
    }

    if (rawOp.op === "update_table_cell") {
      const slideNo = Math.floor(Number(rawOp.slideNumber));
      const target = Number.isInteger(slideNo) ? orderedSlides[slideNo - 1] : undefined;
      if (!target) throw new Error("幻灯片页码超出范围：第 " + rawOp.slideNumber + " 页");
      const xml = await readZipXml(target.slidePath);
      if (!xml) throw new Error("无法读取第 " + slideNo + " 页幻灯片 XML");
      const res = updatePptxTableCell(
        xml,
        Number(rawOp.tableIndex),
        Number(rawOp.rowIndex),
        Number(rawOp.colIndex),
        String(rawOp.text ?? "")
      );
      if (res.changed) {
        writeZipXml(target.slidePath, res.xml);
        changedSlides.add(slideNo);
        replacements += 1;
        appliedOps += 1;
      } else {
        warnings.push(res.warning ?? `未能更新第 ${slideNo} 页表格单元格`);
      }
      continue;
    }

    if (rawOp.op === "replace_image") {
      const slideNo = Math.floor(Number(rawOp.slideNumber));
      const target = Number.isInteger(slideNo) ? orderedSlides[slideNo - 1] : undefined;
      if (!target) throw new Error("幻灯片页码超出范围：第 " + rawOp.slideNumber + " 页");
      const xml = await readZipXml(target.slidePath);
      if (!xml) throw new Error("无法读取第 " + slideNo + " 页幻灯片 XML");
      const relsPath = "ppt/slides/_rels/" + basename(target.slidePath) + ".rels";
      const relsXml =
        (await readZipXml(relsPath)) ??
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
      const res = await replacePptxSlideImage({
        zip,
        slidePath: target.slidePath,
        slideXml: xml,
        slideRelsXml: relsXml,
        contentTypesXml,
        imageIndex: Number(rawOp.imageIndex),
        dataBase64: String(rawOp.dataBase64 ?? ""),
        mimeType: rawOp.mimeType,
        readZipXml,
      });
      if (res.changed) {
        writeZipXml(target.slidePath, res.slideXml);
        writeZipXml(relsPath, res.slideRelsXml);
        contentTypesXml = res.contentTypesXml;
        const indices = changedImages.get(target) ?? new Set<number>();
        indices.add(Number(rawOp.imageIndex) + 1);
        changedImages.set(target, indices);
        changedSlides.add(slideNo);
        appliedOps += 1;
      } else {
        warnings.push(res.warning ?? `未能替换第 ${slideNo} 页图片`);
      }
      continue;
    }

    throw new Error("不支持的 PPT 修改操作类型：" + String((rawOp as { op?: unknown }).op ?? "unknown"));
  }

  // Use the final slide order. Edits on a subsequently removed page do not survive.
  const structureChanges: NonNullable<PptxInPlaceEditResult["structureChanges"]> = [];
  const remaining = new Set(orderedSlides);
  for (const [slide, page] of originalPages) {
    if (!remaining.has(slide))
      structureChanges.push({ page, before: "删除第 " + page + " 页幻灯片", after: "" });
  }
  orderedSlides.forEach((slide, index) => {
    const page = index + 1;
    const from = originalPages.get(slide);
    if (!from) structureChanges.push({ page, before: "", after: "新增第 " + page + " 页幻灯片" });
    else if (movedSlides.has(slide) && from !== page)
      structureChanges.push({ page, before: "第 " + from + " 页", after: "移至第 " + page + " 页" });
    for (const image of changedImages.get(slide) ?? []) {
      structureChanges.push({ page, before: "原图片 #" + image, after: "已替换图片 #" + image });
    }
  });
  if (appliedOps > 0) {
    writeZipXml("ppt/presentation.xml", presXml);
    writeZipXml("ppt/_rels/presentation.xml.rels", presRelsXml);
    writeZipXml("[Content_Types].xml", contentTypesXml);
  }

  return {
    ok: true,
    buffer: appliedOps ? await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }) : rawBuf,
    appliedOps,
    replacements,
    slideCount: orderedSlides.length,
    ...(structureChanges.length ? { structureChanges } : {}),
    changedSlides: [...changedSlides].sort((a, b) => a - b),
    warnings,
  };
}
