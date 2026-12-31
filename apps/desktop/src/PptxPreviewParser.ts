import { readFile, stat } from "node:fs/promises";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_ARCHIVE_BYTES,
  readBoundedZipText,
  type ZipByteTracker,
} from "@veloom/shared/SafeOfficeZip.js";
import type { PptBlockPreview, PptSlidePreview } from "@veloom/shared/Types.js";
import type JSZip from "jszip";
import type { PageChart } from "./OfficeSnapshotPageHtml.js";
import {
  composeGroupTransform,
  type GroupTransform,
  getPlaceholderKey,
  lookupPlaceholder,
  type PlaceholderTemplate,
  parseListStyles,
  parsePaddingPt,
  parseParagraphs,
  parseShapeKind,
  parseTable,
  parseVAlign,
  parseXfrm,
  type TextStyleDefaults,
} from "./PptxTextStyle.js";
import {
  attrLocal,
  attrRelId,
  boolAttr,
  DEFAULT_COLOR_MAP,
  DEFAULT_THEME_COLORS,
  directChild,
  directChildren,
  EMU_PER_PX,
  elementsByLocal,
  findZipEntry,
  type ImageBudget,
  isColorDark,
  loadImageDataUrl,
  numAttr,
  parseBackground,
  parseColorMap,
  parseColorMapOverride,
  parseLineStyle,
  parseTheme,
  parseXmlDoc,
  readPartRelations,
  resolveColorNode,
  resolveFill,
  type ThemeInfo,
} from "./PptxXmlColor.js";

interface LayoutOrMasterData {
  path: string;
  colorMap: Record<string, string>;
  background?: string;
  backgroundImageDataUrl?: string;
  placeholders: Map<string, PlaceholderTemplate>;
  titleStyles: Map<number, TextStyleDefaults>;
  bodyStyles: Map<number, TextStyleDefaults>;
  otherStyles: Map<number, TextStyleDefaults>;
  decorativeBlocks: PptBlockPreview[];
  warnings: string[];
  showMasterSp: boolean;
  themePath?: string;
  masterPath?: string;
}

function resolveContrastingInk(
  surfaceBg: string | undefined,
  preferredInk: string | undefined,
  fallbackDark = DEFAULT_THEME_COLORS.dk1
): string {
  const bgIsDark = isColorDark(surfaceBg);
  if (bgIsDark) {
    return preferredInk && !isColorDark(preferredInk) ? preferredInk : "#FFFFFF";
  }
  return preferredInk && isColorDark(preferredInk) ? preferredInk : fallbackDark;
}

interface SlideSnapshotOptions {
  pages?: number[];
  signal?: AbortSignal;
  onChart: (id: string, source: PageChart) => Promise<void>;
  onWarning: (page: number, message: string) => void;
}

async function extractSpTreeBlocks(opts: {
  snapshot?: SlideSnapshotOptions;
  warn?: (message: string) => void;
  spTree: Element | null;
  slideW: number;
  slideH: number;
  theme: ThemeInfo;
  colorMap: Record<string, string>;
  rels: Map<string, { target: string; type: string }>;
  zip: JSZip;
  tracker: ZipByteTracker;
  budget: ImageBudget;
  idPrefix: string;
  slideBg?: string;
  layout?: LayoutOrMasterData;
  master?: LayoutOrMasterData;
  decorativeMode?: boolean;
  group?: GroupTransform;
  depth?: number;
  seq: { n: number; tableSeq?: number; imageSeq?: number };
  out: PptBlockPreview[];
  onTitle?: (title: string) => void;
}): Promise<void> {
  const { spTree, slideW, slideH, theme, colorMap, rels, zip, tracker, budget, idPrefix, depth = 0 } = opts;
  if (!spTree || depth > 8) return;

  for (const node of directChildren(spTree)) {
    opts.snapshot?.signal?.throwIfAborted();
    const tag = node.localName;

    if (tag === "grpSp") {
      const nextGroup = composeGroupTransform(directChild(directChild(node, "grpSpPr"), "xfrm"), opts.group);
      await extractSpTreeBlocks({ ...opts, spTree: node, group: nextGroup, depth: depth + 1 });
      continue;
    }

    if (tag === "pic") {
      const cNvPr = directChild(directChild(node, "nvPicPr"), "cNvPr");
      if (boolAttr(cNvPr, "hidden")) continue;
      const spPr = directChild(node, "spPr");
      const { box, rotation } = parseXfrm(directChild(spPr, "xfrm"), slideW, slideH, opts.group);
      if (!box || (box.w < 0.005 && box.h < 0.005)) continue;
      const blipFill = directChild(node, "blipFill");
      const embedId = attrLocal(directChild(blipFill, "blip"), "embed");
      const rel = embedId ? rels.get(embedId) : undefined;
      const imageDataUrl = rel && (await loadImageDataUrl(zip, rel.target, budget));
      if (!imageDataUrl) {
        opts.warn?.("有图片未内嵌、无法解码或超出预览大小，未绘制。");
        continue;
      }
      const { borderColor, borderWidthPt } = parseLineStyle(spPr, null, theme, colorMap);
      const descr = attrLocal(cNvPr, "descr") || attrLocal(cNvPr, "name") || "";
      opts.seq.n += 1;
      const picIndex = !opts.decorativeMode ? (opts.seq.imageSeq ?? 0) : undefined;
      if (!opts.decorativeMode) opts.seq.imageSeq = (opts.seq.imageSeq ?? 0) + 1;
      opts.out.push({
        id: `${idPrefix}-b${opts.seq.n}`,
        kind: "image",
        text: opts.decorativeMode ? "" : descr,
        ...(picIndex !== undefined ? { imageIndex: picIndex } : {}),
        box,
        rotation,
        imageDataUrl,
        objectFit: directChild(blipFill, "stretch") ? "cover" : "contain",
        borderColor,
        borderWidthPt,
        decorative: opts.decorativeMode || undefined,
      });
      continue;
    }

    if (tag === "sp" || tag === "cxnSp") {
      const isConnector = tag === "cxnSp";
      const nvPrWrap = directChild(node, isConnector ? "nvCxnSpPr" : "nvSpPr");
      const cNvPr = directChild(nvPrWrap, "cNvPr");
      if (boolAttr(cNvPr, "hidden")) continue;
      const ph = getPlaceholderKey(directChild(directChild(nvPrWrap, "nvPr"), "ph"));
      if (opts.decorativeMode && ph) continue;

      const spPr = directChild(node, "spPr");
      const styleEl = directChild(node, "style");
      const txBody = directChild(node, "txBody");
      const bodyPr = directChild(txBody, "bodyPr");

      const layoutPh = lookupPlaceholder(opts.layout?.placeholders ?? new Map(), ph);
      const masterPh = lookupPlaceholder(opts.master?.placeholders ?? new Map(), ph);

      const xfrmRes = parseXfrm(directChild(spPr, "xfrm"), slideW, slideH, opts.group);
      const box = xfrmRes.box ?? layoutPh?.box ?? masterPh?.box;

      const fillRes = await resolveFill(spPr, theme, colorMap, rels, zip, budget);
      let fill = fillRes.explicitNone ? undefined : fillRes.fill;
      const fillImageDataUrl = fillRes.imageDataUrl;
      if (!fill && !fillRes.explicitNone && !fillImageDataUrl) {
        const fillRef = directChild(styleEl, "fillRef");
        if (fillRef && (numAttr(fillRef, "idx") ?? 0) > 0) {
          fill = resolveColorNode(fillRef, theme, colorMap);
        } else if (layoutPh?.fill) {
          fill = layoutPh.fill;
        } else if (masterPh?.fill) {
          fill = masterPh.fill;
        }
      }

      const line = parseLineStyle(spPr, styleEl, theme, colorMap);
      const borderColor = line.borderColor ?? layoutPh?.borderColor ?? masterPh?.borderColor;
      const borderWidthPt = line.borderWidthPt ?? layoutPh?.borderWidthPt ?? masterPh?.borderWidthPt;
      const shapeKind = parseShapeKind(spPr, isConnector);
      if (directChild(spPr, "custGeom")) opts.warn?.("自定义形状仅呈现边界和内容。");

      const isTitle = ph?.type === "title" || ph?.type === "ctrTitle";
      const isSubTitle = ph?.type === "subTitle";
      const masterTxLayer = isTitle
        ? opts.master?.titleStyles
        : ph
          ? opts.master?.bodyStyles
          : opts.master?.otherStyles;
      const fontRef = directChild(styleEl, "fontRef");
      const styleFontColor = fontRef ? resolveColorNode(fontRef, theme, colorMap) : undefined;
      const surfaceBg = fill ?? opts.slideBg;
      const defaultInk = resolveContrastingInk(surfaceBg, theme.colors[colorMap.tx1 ?? "dk1"]);

      const defaultFontPt = isTitle ? 32 : isSubTitle ? 20 : 16;
      const parsedText = parseParagraphs(
        txBody,
        theme,
        colorMap,
        [masterTxLayer, masterPh?.levelStyles, layoutPh?.levelStyles],
        styleFontColor,
        defaultFontPt,
        defaultInk,
        Boolean(opts.snapshot)
      );

      const hasVisual = Boolean(fill || fillImageDataUrl || borderColor);
      if (!parsedText.plainText && (!box || !hasVisual)) continue;
      if (!parsedText.plainText && box && box.w < 0.004 && box.h < 0.004) continue;

      if (isTitle && parsedText.plainText && opts.onTitle) {
        opts.onTitle(parsedText.plainText.split("\n")[0] ?? "");
      }

      opts.seq.n += 1;
      const kind: PptBlockPreview["kind"] = parsedText.plainText
        ? isTitle
          ? "title"
          : "text"
        : fillImageDataUrl
          ? "image"
          : "shape";

      opts.out.push({
        id: `${idPrefix}-b${opts.seq.n}`,
        kind,
        text: opts.decorativeMode ? "" : parsedText.plainText,
        box,
        rotation: xfrmRes.rotation,
        shapeKind,
        fill,
        borderColor,
        borderWidthPt,
        imageDataUrl: fillImageDataUrl,
        objectFit: fillImageDataUrl ? "cover" : undefined,
        textAlign: parsedText.firstAlign,
        verticalAlign:
          parseVAlign(attrLocal(bodyPr, "anchor")) ?? layoutPh?.verticalAlign ?? masterPh?.verticalAlign,
        paddingPt: parsePaddingPt(bodyPr) ?? layoutPh?.paddingPt ?? masterPh?.paddingPt,
        paragraphs: parsedText.paragraphs.length ? parsedText.paragraphs : undefined,
        decorative: opts.decorativeMode || (!parsedText.plainText ? true : undefined),
      });
      continue;
    }

    if (tag === "graphicFrame" && (!opts.decorativeMode || opts.snapshot)) {
      const frame = directChild(directChild(node, "nvGraphicFramePr"), "cNvPr");
      if (opts.snapshot && boolAttr(frame, "hidden")) continue;
      const frameName = attrLocal(frame, "name") ?? attrLocal(frame, "id") ?? "graphicFrame";
      const xfrmRes = parseXfrm(directChild(node, "xfrm"), slideW, slideH, opts.group);
      const tbl = elementsByLocal(node, "tbl")[0];
      if (tbl) {
        const defaultInk = resolveContrastingInk(opts.slideBg, theme.colors[colorMap.tx1 ?? "dk1"]);
        const { rows, styledRows, colWidths } = parseTable(tbl, theme, colorMap, defaultInk);
        if (rows.length > 0) {
          opts.seq.n += 1;
          const tblIdx = opts.seq.tableSeq ?? 0;
          opts.seq.tableSeq = tblIdx + 1;
          opts.out.push({
            id: `${idPrefix}-b${opts.seq.n}`,
            kind: "table",
            text: rows.map((r) => r.join(" | ")).join("\n"),
            tableIndex: tblIdx,
            rows,
            styledRows,
            colWidths,
            box: xfrmRes.box,
            rotation: xfrmRes.rotation,
          });
        }
        continue;
      }

      const chartEl = elementsByLocal(node, "chart")[0];
      if (!chartEl || !xfrmRes.box) {
        opts.warn?.(frameName + " 缺少位置或不支持绘制。");
        continue;
      }
      let chartTitle = "";
      const chartRelId = attrRelId(chartEl);
      const chartRel = chartRelId ? rels.get(chartRelId) : undefined;
      // Snapshots draw the chart in place. Retain the title-only block for the lightweight editor.
      if (opts.snapshot) {
        if (!chartRel) {
          opts.warn?.(frameName + " 图表数据部件缺失，未绘制。");
          continue;
        }
        const id = `${idPrefix}-b${++opts.seq.n}`;
        await opts.snapshot.onChart(id, {
          zip,
          tracker,
          part: chartRel.target,
          theme: theme.colors,
          width: (xfrmRes.box.w * slideW) / EMU_PER_PX,
          height: (xfrmRes.box.h * slideH) / EMU_PER_PX,
        });
        opts.out.push({ id, kind: "shape", text: "", box: xfrmRes.box, rotation: xfrmRes.rotation });
        continue;
      }
      const chartEntry = chartRel && findZipEntry(zip, chartRel.target);
      if (chartEntry) {
        const chartRoot = parseXmlDoc(await readBoundedZipText(chartEntry, tracker));
        const titleEl = chartRoot ? elementsByLocal(chartRoot, "title")[0] : undefined;
        if (titleEl) {
          chartTitle = elementsByLocal(titleEl, "t")
            .map((t) => t.textContent ?? "")
            .join("")
            .trim();
        }
      }
      const label = chartTitle ? `图表：${chartTitle}` : "嵌入式数据图表";
      const chartFill = theme.colors[colorMap.bg2 ?? "lt2"] ?? DEFAULT_THEME_COLORS.lt2;
      const chartInk = resolveContrastingInk(chartFill, theme.colors[colorMap.tx1 ?? "dk1"]);
      opts.seq.n += 1;
      opts.out.push({
        id: `${idPrefix}-b${opts.seq.n}`,
        kind: "shape",
        text: label,
        decorative: true,
        box: xfrmRes.box,
        shapeKind: "roundRect",
        fill: chartFill,
        borderColor: theme.colors[colorMap.accent1 ?? "accent1"] ?? DEFAULT_THEME_COLORS.accent1,
        borderWidthPt: 1,
        verticalAlign: "middle",
        textAlign: "center",
        paragraphs: [
          {
            align: "center",
            runs: [
              {
                text: label,
                fontSizePt: 14,
                bold: true,
                color: chartInk,
              },
            ],
          },
        ],
      });
    }
  }
}

async function parseMasterOrLayout(
  zip: JSZip,
  partPath: string,
  slideW: number,
  slideH: number,
  tracker: ZipByteTracker,
  budget: ImageBudget,
  themeCache: Map<string, ThemeInfo>,
  masterData?: LayoutOrMasterData,
  snapshot?: SlideSnapshotOptions
): Promise<LayoutOrMasterData | undefined> {
  const entry = findZipEntry(zip, partPath);
  if (!entry) return undefined;
  const root = parseXmlDoc(await readBoundedZipText(entry, tracker));
  if (!root) return undefined;
  const rels = await readPartRelations(zip, partPath, tracker);

  let themePath = masterData?.themePath;
  let masterPath: string | undefined;
  for (const rel of rels.values()) {
    if (/\/theme$/i.test(rel.type) || /theme\/theme\d*\.xml$/i.test(rel.target)) themePath = rel.target;
    if (/\/slideMaster$/i.test(rel.type) || /slideMasters\//i.test(rel.target)) masterPath = rel.target;
  }

  let theme: ThemeInfo = { colors: { ...DEFAULT_THEME_COLORS } };
  if (themePath) {
    const cached = themeCache.get(themePath);
    if (cached) {
      theme = cached;
    } else {
      theme = await parseTheme(zip, themePath, tracker);
      themeCache.set(themePath, theme);
    }
  }

  const baseColorMap = masterData?.colorMap ?? DEFAULT_COLOR_MAP;
  const clrMapEl = directChild(root, "clrMap");
  const colorMap = clrMapEl
    ? parseColorMap(clrMapEl, baseColorMap)
    : parseColorMapOverride(root, baseColorMap);

  const cSld = directChild(root, "cSld");
  const bg = await parseBackground(cSld, theme, colorMap, rels, zip, budget);

  const txStyles = directChild(root, "txStyles");
  const titleStyles = parseListStyles(directChild(txStyles, "titleStyle"), theme, colorMap);
  const bodyStyles = parseListStyles(directChild(txStyles, "bodyStyle"), theme, colorMap);
  const otherStyles = parseListStyles(directChild(txStyles, "otherStyle"), theme, colorMap);

  const placeholders = new Map<string, PlaceholderTemplate>();
  const spTree = directChild(cSld, "spTree");
  if (spTree) {
    for (const sp of directChildren(spTree, "sp")) {
      const nvSpPr = directChild(sp, "nvSpPr");
      const ph = getPlaceholderKey(directChild(directChild(nvSpPr, "nvPr"), "ph"));
      if (!ph) continue;
      const spPr = directChild(sp, "spPr");
      const styleEl = directChild(sp, "style");
      const txBody = directChild(sp, "txBody");
      const bodyPr = directChild(txBody, "bodyPr");
      const { box } = parseXfrm(directChild(spPr, "xfrm"), slideW, slideH);
      const fillRes = await resolveFill(spPr, theme, colorMap, rels, zip, budget);
      const line = parseLineStyle(spPr, styleEl, theme, colorMap);
      const tmpl: PlaceholderTemplate = {
        box,
        verticalAlign: parseVAlign(attrLocal(bodyPr, "anchor")),
        paddingPt: parsePaddingPt(bodyPr),
        fill: fillRes.explicitNone ? undefined : fillRes.fill,
        borderColor: line.borderColor,
        borderWidthPt: line.borderWidthPt,
        levelStyles: parseListStyles(directChild(txBody, "lstStyle"), theme, colorMap),
      };
      placeholders.set(ph.key, tmpl);
      if (!placeholders.has(`${ph.type}:`)) placeholders.set(`${ph.type}:`, tmpl);
    }
  }

  const decorativeBlocks: PptBlockPreview[] = [];
  const warnings: string[] = [];
  await extractSpTreeBlocks({
    snapshot,
    warn: snapshot ? (message) => warnings.push(partPath + " · " + message) : undefined,
    spTree,
    slideW,
    slideH,
    theme,
    colorMap,
    rels,
    zip,
    tracker,
    budget,
    idPrefix: snapshot ? partPath : masterData ? "ly" : "ms",
    slideBg: bg.background ?? masterData?.background,
    decorativeMode: true,
    seq: { n: 0 },
    out: decorativeBlocks,
  });

  return {
    path: partPath,
    colorMap,
    background: bg.background,
    backgroundImageDataUrl: bg.backgroundImageDataUrl,
    placeholders,
    titleStyles,
    bodyStyles,
    otherStyles,
    decorativeBlocks,
    warnings,
    showMasterSp: boolAttr(root, "showMasterSp") ?? true,
    themePath,
    masterPath,
  };
}

function extractPlainNotes(root: Element): string {
  const lines: string[] = [];
  for (const p of elementsByLocal(root, "p")) {
    const text = elementsByLocal(p, "t")
      .map((t) => t.textContent ?? "")
      .join("")
      .trim();
    if (text) lines.push(text);
  }
  return lines.join("\n");
}

export async function parseStyledPptxSlides(
  filePath: string,
  snapshot?: SlideSnapshotOptions
): Promise<{
  pageCount: number;
  slides: PptSlidePreview[];
  aspectRatio: number;
  warnings: string[];
}> {
  const info = await stat(filePath);
  if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
    throw new Error("PowerPoint 文件体积超出 32 MB 预览安全上限");
  }
  const buf = await readFile(filePath, { signal: snapshot?.signal });
  const zip = await loadBoundedOfficeZip(buf);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  const budget: ImageBudget = { totalBytes: 0, cache: new Map() };
  const warnings: string[] = [];

  let slideW = 12192000;
  let slideH = 6858000;
  let slidePaths: string[] = [];

  const presEntry = findZipEntry(zip, "ppt/presentation.xml");
  const presRoot = presEntry ? parseXmlDoc(await readBoundedZipText(presEntry, tracker)) : null;
  if (presRoot) {
    const sldSz = directChild(presRoot, "sldSz") ?? elementsByLocal(presRoot, "sldSz")[0];
    const cx = numAttr(sldSz, "cx");
    const cy = numAttr(sldSz, "cy");
    if (cx && cx > 0) slideW = cx;
    if (cy && cy > 0) slideH = cy;

    const presRels = await readPartRelations(zip, "ppt/presentation.xml", tracker);
    for (const sldId of elementsByLocal(presRoot, "sldId")) {
      const rId = attrRelId(sldId);
      const rel = rId ? presRels.get(rId) : undefined;
      if (rel?.target) slidePaths.push(rel.target);
    }
  }

  if (slidePaths.length === 0) {
    slidePaths = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? 0);
        const nb = Number(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? 0);
        return na - nb;
      });
  }

  const themeCache = new Map<string, ThemeInfo>();
  const masterCache = new Map<string, LayoutOrMasterData>();
  const layoutCache = new Map<string, LayoutOrMasterData>();

  const defaultThemeEntry = findZipEntry(zip, "ppt/theme/theme1.xml");
  const defaultTheme = defaultThemeEntry
    ? await parseTheme(zip, "ppt/theme/theme1.xml", tracker)
    : { colors: { ...DEFAULT_THEME_COLORS } };
  if (defaultThemeEntry) themeCache.set("ppt/theme/theme1.xml", defaultTheme);

  const slideWidthPx = Math.round(slideW / EMU_PER_PX);
  const slideHeightPx = Math.round(slideH / EMU_PER_PX);
  const slides: PptSlidePreview[] = [];

  const selected = snapshot?.pages ? [...new Set(snapshot.pages)] : slidePaths.map((_, i) => i + 1);
  for (const page of selected) {
    snapshot?.signal?.throwIfAborted();
    const i = page - 1;
    const slidePath = slidePaths[i];
    if (!slidePath) continue;
    const warn = (message: string) => snapshot?.onWarning(page, message);
    const slideEntry = findZipEntry(zip, slidePath);
    const slideRoot = slideEntry && parseXmlDoc(await readBoundedZipText(slideEntry, tracker));
    if (!slideRoot) {
      if (snapshot) warnings.push(`第 ${page} 页缺少有效的幻灯片部件，未呈现。`);
      continue;
    }
    if (directChild(slideRoot, "timing")) warn("此页仅呈现静态画面，未播放动画。");

    const slideRels = await readPartRelations(zip, slidePath, tracker);
    let layoutPath: string | undefined;
    let notesPath: string | undefined;
    for (const rel of slideRels.values()) {
      if (/\/slideLayout$/i.test(rel.type) || /slideLayouts\//i.test(rel.target)) layoutPath = rel.target;
      if (/\/notesSlide$/i.test(rel.type) || /notesSlides\//i.test(rel.target)) notesPath = rel.target;
    }

    let layoutData: LayoutOrMasterData | undefined;
    let masterData: LayoutOrMasterData | undefined;
    if (layoutPath) {
      layoutData = layoutCache.get(layoutPath);
      if (!layoutData) {
        const layoutRels = await readPartRelations(zip, layoutPath, tracker);
        const mPath = [...layoutRels.values()].find(
          (r) => /\/slideMaster$/i.test(r.type) || /slideMasters\//i.test(r.target)
        )?.target;
        if (mPath) {
          masterData = masterCache.get(mPath);
          if (!masterData) {
            masterData = await parseMasterOrLayout(
              zip,
              mPath,
              slideW,
              slideH,
              tracker,
              budget,
              themeCache,
              undefined,
              snapshot
            );
            if (masterData) masterCache.set(mPath, masterData);
          }
        }
        layoutData = await parseMasterOrLayout(
          zip,
          layoutPath,
          slideW,
          slideH,
          tracker,
          budget,
          themeCache,
          masterData,
          snapshot
        );
        if (layoutData) layoutCache.set(layoutPath, layoutData);
      } else if (layoutData.masterPath) {
        masterData = masterCache.get(layoutData.masterPath);
      }
    }

    const theme =
      (layoutData?.themePath && themeCache.get(layoutData.themePath)) ||
      (masterData?.themePath && themeCache.get(masterData.themePath)) ||
      defaultTheme;
    const colorMap = parseColorMapOverride(
      slideRoot,
      layoutData?.colorMap ?? masterData?.colorMap ?? DEFAULT_COLOR_MAP
    );

    const cSld = directChild(slideRoot, "cSld");
    const slideBgRes = await parseBackground(cSld, theme, colorMap, slideRels, zip, budget);
    const background =
      slideBgRes.background ??
      layoutData?.background ??
      masterData?.background ??
      theme.colors[colorMap.bg1 ?? "lt1"] ??
      "#FFFFFF";
    const backgroundImageDataUrl =
      slideBgRes.backgroundImageDataUrl ??
      layoutData?.backgroundImageDataUrl ??
      masterData?.backgroundImageDataUrl;

    const blocks: PptBlockPreview[] = [];
    const showMasterSp = (boolAttr(slideRoot, "showMasterSp") ?? true) && (layoutData?.showMasterSp ?? true);
    for (const layer of [showMasterSp && masterData, layoutData]) {
      if (!layer) continue;
      for (const message of layer.warnings) warn(message);
      for (const deco of layer.decorativeBlocks) {
        // The chart callback uses the part-scoped id; reuse it on every inheriting slide.
        blocks.push(snapshot ? deco : { ...deco, id: `s${i + 1}-${deco.id}` });
      }
    }

    let slideTitle = "";
    await extractSpTreeBlocks({
      spTree: directChild(cSld, "spTree"),
      slideW,
      slideH,
      theme,
      colorMap,
      rels: slideRels,
      zip,
      tracker,
      budget,
      idPrefix: `s${i + 1}`,
      snapshot,
      warn,
      slideBg: background,
      layout: layoutData,
      master: masterData,
      seq: { n: 0 },
      out: blocks,
      onTitle: (t) => {
        if (!slideTitle && t.trim()) slideTitle = t.trim();
      },
    });

    let notes = "";
    if (!snapshot && notesPath) {
      const noteEntry = findZipEntry(zip, notesPath);
      if (noteEntry) {
        const noteRoot = parseXmlDoc(await readBoundedZipText(noteEntry, tracker));
        if (noteRoot) notes = extractPlainNotes(noteRoot);
      }
    }

    const firstTextBlock = blocks.find((b) => !b.decorative && b.text.trim());
    const fallbackTitle = firstTextBlock?.text.split("\n")[0];
    slides.push({
      slideNumber: i + 1,
      title:
        slideTitle || (fallbackTitle ? safeSliceUtf16(fallbackTitle, 0, 48) : "") || `第 ${i + 1} 页幻灯片`,
      blocks,
      notes,
      background,
      backgroundImageDataUrl,
      slideWidthPx,
      slideHeightPx,
    });
  }

  return {
    pageCount: slidePaths.length,
    slides,
    aspectRatio: slideH > 0 ? slideW / slideH : 16 / 9,
    warnings,
  };
}
