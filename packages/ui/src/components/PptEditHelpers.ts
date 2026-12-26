import type {
  PdfRegionRect,
  PptBlockPreview,
  PptParagraphPreview,
  PptSlidePreview,
  PptTableCellPreview,
  PptxEditOp,
} from "../../../shared/src/Types.js";

export interface EditablePptBlock {
  id: string;
  kind: PptBlockPreview["kind"];
  text: string;
  baselineText: string;
  rows?: string[][];
  styledRows?: PptTableCellPreview[][];
  colWidths?: number[];
  imageDataUrl?: string;
  objectFit?: "contain" | "cover";
  box?: PdfRegionRect;
  fill?: string;
  borderColor?: string;
  borderWidthPt?: number;
  shapeKind?: PptBlockPreview["shapeKind"];
  rotation?: number;
  paddingPt?: [number, number, number, number];
  verticalAlign?: "top" | "middle" | "bottom";
  textAlign?: "left" | "center" | "right" | "justify";
  paragraphs?: PptParagraphPreview[];
  decorative?: boolean;
  editable?: boolean;
  emittedEmptyOpIndex?: number;
}

export function isEditablePptTextKind(kind: PptBlockPreview["kind"]): boolean {
  return kind === "title" || kind === "text";
}

export interface EditablePptSlide {
  uid: string;
  slideNumber: number;
  title: string;
  notes: string;
  baselineNotes: string;
  background?: string;
  backgroundImageDataUrl?: string;
  slideWidthPx?: number;
  slideHeightPx?: number;
  blocks: EditablePptBlock[];
  addedOpIndex?: number;
}

export interface PptEditSnapshot {
  slides: EditablePptSlide[];
  committedOps: PptxEditOp[];
  activeIndex: number;
}

export interface PptEditHistory {
  current: PptEditSnapshot;
  undoStack: PptEditSnapshot[];
  redoStack: PptEditSnapshot[];
  lastCoalesceKey: string | null;
}

function normalizeMatch(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

let pptUidSeq = 0;
export function nextPptUid(): string {
  pptUidSeq += 1;
  return `ppt-ed-${pptUidSeq}`;
}

export function clonePptSnapshot(snap: PptEditSnapshot): PptEditSnapshot {
  return {
    activeIndex: snap.activeIndex,
    committedOps: snap.committedOps.map((op) =>
      op.op === "add_slide" ? { ...op, bullets: op.bullets ? [...op.bullets] : undefined } : { ...op }
    ),
    slides: snap.slides.map((s) => ({
      ...s,
      blocks: s.blocks.map((b) => ({
        ...b,
        box: b.box ? { ...b.box } : undefined,
        paddingPt: b.paddingPt ? ([...b.paddingPt] as [number, number, number, number]) : undefined,
        colWidths: b.colWidths ? [...b.colWidths] : undefined,
        rows: b.rows ? b.rows.map((r) => [...r]) : undefined,
        styledRows: b.styledRows ? b.styledRows.map((r) => r.map((c) => ({ ...c }))) : undefined,
        paragraphs: b.paragraphs
          ? b.paragraphs.map((p) => ({ ...p, runs: p.runs.map((run) => ({ ...run })) }))
          : undefined,
      })),
    })),
  };
}

export function createInitialPptHistory(slides: PptSlidePreview[], initialIndex: number): PptEditHistory {
  const mapped: EditablePptSlide[] = slides.map((s, idx) => ({
    uid: `slide-orig-${idx}-${s.slideNumber}`,
    slideNumber: idx + 1,
    title: s.title,
    notes: s.notes ?? "",
    baselineNotes: s.notes ?? "",
    background: s.background,
    backgroundImageDataUrl: s.backgroundImageDataUrl,
    slideWidthPx: s.slideWidthPx,
    slideHeightPx: s.slideHeightPx,
    blocks: s.blocks.map((b) => ({
      id: b.id,
      kind: b.kind,
      text: b.text,
      baselineText: b.text,
      rows: b.rows ? b.rows.map((r) => [...r]) : undefined,
      styledRows: b.styledRows ? b.styledRows.map((r) => r.map((c) => ({ ...c }))) : undefined,
      colWidths: b.colWidths ? [...b.colWidths] : undefined,
      imageDataUrl: b.imageDataUrl,
      objectFit: b.objectFit,
      box: b.box ? { ...b.box } : undefined,
      fill: b.fill,
      borderColor: b.borderColor,
      borderWidthPt: b.borderWidthPt,
      shapeKind: b.shapeKind,
      rotation: b.rotation,
      paddingPt: b.paddingPt ? ([...b.paddingPt] as [number, number, number, number]) : undefined,
      verticalAlign: b.verticalAlign,
      textAlign: b.textAlign,
      paragraphs: b.paragraphs
        ? b.paragraphs.map((p) => ({ ...p, runs: p.runs.map((run) => ({ ...run })) }))
        : undefined,
      decorative: b.decorative,
      editable: !b.decorative && isEditablePptTextKind(b.kind) && Boolean(b.text.trim()),
    })),
  }));
  return {
    current: {
      slides: mapped,
      committedOps: [],
      activeIndex: Math.max(0, Math.min(mapped.length - 1, initialIndex)),
    },
    undoStack: [],
    redoStack: [],
    lastCoalesceKey: null,
  };
}

/**
 * Converts an EditablePptSlide into a PptSlidePreview suitable for rendering
 * in PptSlideCanvas (both the main WYSIWYG stage and live miniature thumbnails).
 * If a block's text was edited from its baseline, synthesizes clean paragraphs
 * inheriting the original block's primary run typography so thumbnails reflect live edits.
 */
export function editableSlideToPreview(slide: EditablePptSlide): PptSlidePreview {
  return {
    slideNumber: slide.slideNumber,
    title: slide.title,
    notes: slide.notes,
    background: slide.background,
    backgroundImageDataUrl: slide.backgroundImageDataUrl,
    slideWidthPx: slide.slideWidthPx,
    slideHeightPx: slide.slideHeightPx,
    blocks: slide.blocks.map((b) => {
      const edited = b.text !== b.baselineText;
      let paragraphs = b.paragraphs;
      if (edited && isEditablePptTextKind(b.kind)) {
        const firstPara = b.paragraphs?.[0];
        const firstRun = firstPara?.runs?.[0];
        const lines = b.text.replace(/\r\n?/g, "\n").split("\n");
        paragraphs = lines.map((line, li) => {
          const refPara = b.paragraphs?.[li] ?? firstPara;
          const refRun = refPara?.runs?.[0] ?? firstRun;
          return {
            align: refPara?.align ?? b.textAlign,
            bullet: refPara?.bullet,
            level: refPara?.level,
            lineHeight: refPara?.lineHeight,
            spaceBeforePt: refPara?.spaceBeforePt,
            spaceAfterPt: refPara?.spaceAfterPt,
            runs: [
              {
                text: line,
                fontSizePt: refRun?.fontSizePt ?? (b.kind === "title" ? 32 : 18),
                bold: refRun?.bold ?? b.kind === "title",
                italic: refRun?.italic,
                underline: refRun?.underline,
                strike: refRun?.strike,
                color: refRun?.color,
                fontFamily: refRun?.fontFamily,
              },
            ],
          };
        });
      }
      return {
        id: b.id,
        kind: b.kind,
        text: b.text,
        rows: b.rows,
        styledRows: b.styledRows,
        colWidths: b.colWidths,
        imageDataUrl: b.imageDataUrl,
        objectFit: b.objectFit,
        box: b.box,
        fill: b.fill,
        borderColor: b.borderColor,
        borderWidthPt: b.borderWidthPt,
        shapeKind: b.shapeKind,
        rotation: b.rotation,
        paddingPt: b.paddingPt,
        verticalAlign: b.verticalAlign,
        textAlign: b.textAlign,
        paragraphs,
        decorative: b.decorative,
      };
    }),
  };
}

function mergeAddedSlideIntoOp(
  op: Extract<PptxEditOp, { op: "add_slide" }>,
  slide: EditablePptSlide
): Extract<PptxEditOp, { op: "add_slide" }> {
  const titleBlock = slide.blocks.find((b) => !b.decorative && b.kind === "title");
  const bodyBlock = slide.blocks.find((b) => !b.decorative && b.kind === "text");
  const nextTitle = titleBlock ? titleBlock.text : slide.title;
  const nextBullets = bodyBlock
    ? bodyBlock.text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : op.bullets;
  const nextNotes = slide.notes.trim() ? slide.notes : undefined;
  const merged: Extract<PptxEditOp, { op: "add_slide" }> = {
    ...op,
    title: nextTitle,
    bullets: nextBullets,
  };
  if (nextNotes !== undefined) {
    merged.notes = nextNotes;
  } else {
    delete merged.notes;
  }
  return merged;
}

function collectPendingTextAndNotesEntries(
  slides: EditablePptSlide[],
  skipSlideUids?: ReadonlySet<string>,
  baselineOverrides?: ReadonlyMap<EditablePptBlock, string>
): Array<{ op: PptxEditOp; block?: EditablePptBlock }> {
  const entries: Array<{ op: PptxEditOp; block?: EditablePptBlock }> = [];
  for (let sIdx = 0; sIdx < slides.length; sIdx += 1) {
    const slide = slides[sIdx]!;
    if (skipSlideUids?.has(slide.uid)) continue;
    const slideNumber = sIdx + 1;
    const getBase = (b: EditablePptBlock) => baselineOverrides?.get(b) ?? b.baselineText;
    const editableBlocks = slide.blocks.filter(
      (b) => !b.decorative && isEditablePptTextKind(b.kind) && getBase(b).trim()
    );
    const seenCounts = new Map<string, number>();
    const withOcc = editableBlocks.map((b) => {
      const norm = normalizeMatch(getBase(b));
      const occ = seenCounts.get(norm) ?? 0;
      seenCounts.set(norm, occ + 1);
      return { block: b, occ, base: getBase(b) };
    });
    for (let i = withOcc.length - 1; i >= 0; i -= 1) {
      const { block, occ, base } = withOcc[i]!;
      if (block.text !== base) {
        entries.push({
          block,
          op: { op: "update_shape_text", slideNumber, matchText: base, occurrence: occ, newText: block.text },
        });
      }
    }
    if (slide.notes !== slide.baselineNotes) {
      entries.push({ op: { op: "update_notes", slideNumber, notes: slide.notes } });
    }
  }
  return entries;
}

export function compilePptSnapshotOps(snap: PptEditSnapshot): PptxEditOp[] {
  const mergedCommitted: PptxEditOp[] = snap.committedOps.map((op) =>
    op.op === "add_slide" ? { ...op, bullets: op.bullets ? [...op.bullets] : undefined } : { ...op }
  );
  const mergedSlideUids = new Set<string>();
  const baselineOverrides = new Map<EditablePptBlock, string>();
  for (const slide of snap.slides) {
    if (typeof slide.addedOpIndex === "number") {
      const existingOp = mergedCommitted[slide.addedOpIndex];
      if (existingOp?.op === "add_slide") {
        mergedCommitted[slide.addedOpIndex] = mergeAddedSlideIntoOp(existingOp, slide);
        mergedSlideUids.add(slide.uid);
        continue;
      }
    }
    for (const b of slide.blocks) {
      if (typeof b.emittedEmptyOpIndex !== "number") continue;
      const prevOp = mergedCommitted[b.emittedEmptyOpIndex];
      if (prevOp?.op === "update_shape_text" && b.text !== b.baselineText) {
        mergedCommitted[b.emittedEmptyOpIndex] = { ...prevOp, newText: b.text };
        baselineOverrides.set(b, b.text);
      }
    }
  }
  return [
    ...mergedCommitted,
    ...collectPendingTextAndNotesEntries(snap.slides, mergedSlideUids, baselineOverrides).map((e) => e.op),
  ];
}

export function flushPptTextEditsIntoSnapshot(
  snap: PptEditSnapshot,
  freezeSlideUid?: string
): PptEditSnapshot {
  const next = clonePptSnapshot(snap);
  const skipUids = new Set<string>();
  for (const s of next.slides) {
    if (typeof s.addedOpIndex === "number") {
      const existingOp = next.committedOps[s.addedOpIndex];
      if (existingOp?.op === "add_slide") {
        const mergedOp = mergeAddedSlideIntoOp(existingOp, s);
        next.committedOps[s.addedOpIndex] = mergedOp;
        skipUids.add(s.uid);
        if (freezeSlideUid === s.uid) {
          s.baselineNotes = s.notes;
          for (const b of s.blocks) {
            b.baselineText =
              !b.decorative && b.kind === "text" ? (mergedOp.bullets ?? []).join("\n") : b.text;
          }
          s.addedOpIndex = undefined;
        }
        continue;
      }
    }
    for (const b of s.blocks) {
      if (typeof b.emittedEmptyOpIndex !== "number") continue;
      const prevOp = next.committedOps[b.emittedEmptyOpIndex];
      if (prevOp?.op === "update_shape_text" && b.text !== b.baselineText) {
        next.committedOps[b.emittedEmptyOpIndex] = { ...prevOp, newText: b.text };
        b.baselineText = b.text;
        if (b.text.trim()) b.emittedEmptyOpIndex = undefined;
      }
      if (freezeSlideUid === s.uid) b.emittedEmptyOpIndex = undefined;
    }
  }
  const pending = collectPendingTextAndNotesEntries(next.slides, skipUids);
  if (pending.length > 0) {
    for (const item of pending) {
      const opIndex = next.committedOps.length;
      next.committedOps.push(item.op);
      if (item.block && item.op.op === "update_shape_text") {
        item.block.emittedEmptyOpIndex = !item.op.newText.trim() ? opIndex : undefined;
      }
    }
    for (const s of next.slides) {
      if (skipUids.has(s.uid)) continue;
      s.baselineNotes = s.notes;
      for (const b of s.blocks) {
        b.baselineText = b.text;
        if (freezeSlideUid === s.uid) b.emittedEmptyOpIndex = undefined;
      }
    }
  }
  return next;
}

export function renumberPptSlides(slides: EditablePptSlide[]): void {
  slides.forEach((s, idx) => {
    s.slideNumber = idx + 1;
  });
}
