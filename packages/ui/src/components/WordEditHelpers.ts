import type { DocxEditOp, WordBlockPreview } from "../../../shared/src/Types.js";

export type WordHeadingLevel = 0 | 1 | 2 | 3;

export interface WordListOriginItem {
  origCleanText: string;
  origOccurrence: number;
  orderIndex: number;
}

export type WordDraftOrigin =
  | {
      kind: "para";
      origText: string;
      origLevel: WordHeadingLevel;
      origOccurrence: number;
      orderIndex: number;
    }
  | {
      kind: "list";
      items: WordListOriginItem[];
    }
  | {
      kind: "table";
      tableIndex: number;
      orderIndex: number;
      origRows: string[][];
    }
  | {
      kind: "inserted";
    };

export interface WordInsertAnchorDescriptor {
  op: "insert_paragraph_after";
  text: string;
  headingLevel?: 1 | 2 | 3;
  afterMatchText?: string;
  occurrence?: number;
  afterTableIndex?: number;
  atStart?: boolean;
}

export type CompiledWordDraftOp = DocxEditOp | WordInsertAnchorDescriptor;

export function buildWordInsertDescriptor(
  anchor:
    | { kind: "para"; origText: string; origOccurrence: number }
    | { kind: "table"; tableIndex: number }
    | { kind: "start" },
  text: string,
  headingLevel?: WordHeadingLevel
): WordInsertAnchorDescriptor {
  const lvl = headingLevel === 1 || headingLevel === 2 || headingLevel === 3 ? headingLevel : undefined;
  if (anchor.kind === "para") {
    return {
      op: "insert_paragraph_after",
      afterMatchText: anchor.origText,
      occurrence: anchor.origOccurrence,
      text,
      ...(lvl ? { headingLevel: lvl } : {}),
    };
  }
  if (anchor.kind === "table") {
    return {
      op: "insert_paragraph_after",
      afterTableIndex: anchor.tableIndex,
      text,
      ...(lvl ? { headingLevel: lvl } : {}),
    };
  }
  return {
    op: "insert_paragraph_after",
    atStart: true,
    text,
    ...(lvl ? { headingLevel: lvl } : {}),
  };
}

export interface WordDraftBlock {
  uid: string;
  type: WordBlockPreview["type"];
  level: WordHeadingLevel;
  text: string;
  rows?: string[][];
  origin: WordDraftOrigin;
}

export interface WordDraftState {
  blocks: WordDraftBlock[];
  deletedOrigins: Array<{ origText: string; origOccurrence: number; orderIndex: number }>;
}

export interface WordDraftHistory {
  current: WordDraftState;
  undoStack: WordDraftState[];
  redoStack: WordDraftState[];
  lastCoalesceKey?: string | null;
}

function normalizeMatchText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

export function stripListBulletPrefix(line: string): string {
  return line.replace(/^[ \t]*(?:•|[-*]|\d+\.)\s+/, "").trim();
}

function clampHeadingLevel(raw?: number): WordHeadingLevel {
  if (raw === 1 || raw === 2 || raw === 3) return raw;
  if (raw && raw > 3) return 3;
  return 0;
}

let draftUidSeq = 0;
export function nextWordDraftUid(): string {
  draftUidSeq += 1;
  return `wd-draft-${draftUidSeq}`;
}

export function cloneWordDraftState(state: WordDraftState): WordDraftState {
  return {
    blocks: state.blocks.map((b) => ({
      ...b,
      rows: b.rows ? b.rows.map((r) => [...r]) : undefined,
    })),
    deletedOrigins: state.deletedOrigins.map((d) => ({ ...d })),
  };
}

export function buildInitialWordDraft(blocks: WordBlockPreview[]): WordDraftHistory {
  const seenCounts = new Map<string, number>();
  let orderIndex = 0;
  let tableIndex = 0;

  const takeOcc = (raw: string): { occ: number; order: number } => {
    const key = normalizeMatchText(raw);
    const occ = seenCounts.get(key) ?? 0;
    seenCounts.set(key, occ + 1);
    const curOrder = orderIndex;
    orderIndex += 1;
    return { occ, order: curOrder };
  };

  const draftBlocks: WordDraftBlock[] = blocks.map((b) => {
    if (b.type === "table") {
      const idx = tableIndex;
      tableIndex += 1;
      const tblOrder = orderIndex;
      orderIndex += 1;
      const rows = (b.rows ?? []).map((r) => [...r]);
      return {
        uid: b.id,
        type: "table",
        level: 0,
        text: b.text,
        rows,
        origin: {
          kind: "table",
          tableIndex: idx,
          orderIndex: tblOrder,
          origRows: rows.map((r) => [...r]),
        },
      };
    }

    if (b.type === "list") {
      const rawLines = b.text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => stripListBulletPrefix(line))
        .filter(Boolean);
      const items: WordListOriginItem[] = rawLines.map((clean) => {
        const { occ, order } = takeOcc(clean);
        return { origCleanText: clean, origOccurrence: occ, orderIndex: order };
      });
      return {
        uid: b.id,
        type: "list",
        level: 0,
        text: rawLines.join("\n"),
        origin: { kind: "list", items },
      };
    }

    const level = b.type === "heading" ? clampHeadingLevel(b.level) : 0;
    const { occ, order } = takeOcc(b.text);
    return {
      uid: b.id,
      type: b.type,
      level,
      text: b.text,
      origin: {
        kind: "para",
        origText: b.text,
        origLevel: level,
        origOccurrence: occ,
        orderIndex: order,
      },
    };
  });

  return {
    current: { blocks: draftBlocks, deletedOrigins: [] },
    undoStack: [],
    redoStack: [],
    lastCoalesceKey: null,
  };
}

export function pushWordDraftState(
  history: WordDraftHistory,
  nextState: WordDraftState,
  recordUndo = true,
  coalesceKey: string | null = null
): WordDraftHistory {
  if (!recordUndo) {
    return { ...history, current: nextState, redoStack: [], lastCoalesceKey: coalesceKey };
  }
  return {
    current: nextState,
    undoStack: [...history.undoStack.slice(-49), cloneWordDraftState(history.current)],
    redoStack: [],
    lastCoalesceKey: coalesceKey,
  };
}

export function undoWordDraft(history: WordDraftHistory): WordDraftHistory {
  if (history.undoStack.length === 0) return history;
  const previous = history.undoStack[history.undoStack.length - 1]!;
  return {
    current: previous,
    undoStack: history.undoStack.slice(0, -1),
    redoStack: [...history.redoStack, history.current],
    lastCoalesceKey: null,
  };
}

export function redoWordDraft(history: WordDraftHistory): WordDraftHistory {
  if (history.redoStack.length === 0) return history;
  const next = history.redoStack[history.redoStack.length - 1]!;
  return {
    current: next,
    undoStack: [...history.undoStack, history.current],
    redoStack: history.redoStack.slice(0, -1),
    lastCoalesceKey: null,
  };
}

export function isWordBlockDirty(block: WordDraftBlock): boolean {
  if (block.origin.kind === "inserted") return block.text.trim().length > 0;
  if (block.origin.kind === "para") {
    return block.text !== block.origin.origText || block.level !== block.origin.origLevel;
  }
  if (block.origin.kind === "list") {
    const origJoined = block.origin.items.map((it) => it.origCleanText).join("\n");
    const nextJoined = block.text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => stripListBulletPrefix(l))
      .filter(Boolean)
      .join("\n");
    return nextJoined !== origJoined;
  }
  if (block.origin.kind === "table") {
    const rows = block.rows ?? [];
    for (let r = 0; r < rows.length; r += 1) {
      for (let c = 0; c < (rows[r]?.length ?? 0); c += 1) {
        if ((rows[r]?.[c] ?? "") !== (block.origin.origRows[r]?.[c] ?? "")) return true;
      }
    }
  }
  return false;
}

/**
 * Compiles the current draft state into lossless, occurrence-safe detailed ops including
 * table-anchored (`afterTableIndex`) and document-start (`atStart`) paragraph insertions.
 * All anchored operations are emitted in strictly DESCENDING original document order so
 * earlier paragraph occurrence indices never drift.
 */
export function compileWordDraftDetailedOps(state: WordDraftState): CompiledWordDraftOp[] {
  interface AnchoredAction {
    orderIndex: number;
    ops: CompiledWordDraftOp[];
  }

  type InsertAnchor =
    | { kind: "para"; origText: string; origOccurrence: number; orderIndex: number }
    | { kind: "table"; tableIndex: number; orderIndex: number };

  const anchored: AnchoredAction[] = [];
  const trailingAppends: CompiledWordDraftOp[] = [];
  const tableOps: CompiledWordDraftOp[] = [];

  // Track whether each block index is followed by at least one surviving original block.
  const hasFollowingOriginal = new Array<boolean>(state.blocks.length).fill(false);
  let seenOriginalAfter = false;
  for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
    hasFollowingOriginal[i] = seenOriginalAfter;
    if (state.blocks[i]!.origin.kind !== "inserted") {
      seenOriginalAfter = true;
    }
  }

  let lastAnchor: InsertAnchor | null = null;
  const insertsByParaOrder = new Map<
    number,
    { anchor: { origText: string; origOccurrence: number }; items: WordDraftBlock[] }
  >();
  const insertsByTableOrder = new Map<number, { tableIndex: number; items: WordDraftBlock[] }>();
  const leadingAtStartInserts: WordDraftBlock[] = [];

  for (let idx = 0; idx < state.blocks.length; idx += 1) {
    const block = state.blocks[idx]!;
    if (block.origin.kind === "para") {
      if (normalizeMatchText(block.origin.origText).length > 0) {
        lastAnchor = {
          kind: "para",
          origText: block.origin.origText,
          origOccurrence: block.origin.origOccurrence,
          orderIndex: block.origin.orderIndex,
        };
      }
      continue;
    }
    if (block.origin.kind === "list" && block.origin.items.length > 0) {
      const tail = block.origin.items[block.origin.items.length - 1]!;
      if (normalizeMatchText(tail.origCleanText).length > 0) {
        lastAnchor = {
          kind: "para",
          origText: tail.origCleanText,
          origOccurrence: tail.origOccurrence,
          orderIndex: tail.orderIndex,
        };
      }
      continue;
    }
    if (block.origin.kind === "table") {
      lastAnchor = {
        kind: "table",
        tableIndex: block.origin.tableIndex,
        orderIndex: block.origin.orderIndex,
      };
      continue;
    }
    if (block.origin.kind === "inserted") {
      const cleaned = block.text.trim();
      if (!cleaned) continue;
      if (lastAnchor?.kind === "para") {
        const entry = insertsByParaOrder.get(lastAnchor.orderIndex) ?? {
          anchor: { origText: lastAnchor.origText, origOccurrence: lastAnchor.origOccurrence },
          items: [],
        };
        entry.items.push(block);
        insertsByParaOrder.set(lastAnchor.orderIndex, entry);
      } else if (lastAnchor?.kind === "table" && hasFollowingOriginal[idx]) {
        const entry = insertsByTableOrder.get(lastAnchor.orderIndex) ?? {
          tableIndex: lastAnchor.tableIndex,
          items: [],
        };
        entry.items.push(block);
        insertsByTableOrder.set(lastAnchor.orderIndex, entry);
      } else if (!lastAnchor && hasFollowingOriginal[idx]) {
        leadingAtStartInserts.push(block);
      } else if (block.level === 1 || block.level === 2 || block.level === 3) {
        trailingAppends.push({ op: "append_paragraph", text: cleaned, headingLevel: block.level });
      } else {
        trailingAppends.push({ op: "append_paragraph", text: cleaned });
      }
    }
  }

  // 1. Deleted original paragraphs (and list items)
  for (const del of state.deletedOrigins) {
    anchored.push({
      orderIndex: del.orderIndex,
      ops: [{ op: "delete_paragraph", matchText: del.origText, occurrence: del.origOccurrence }],
    });
  }

  // 2. Existing paragraphs, lists, and tables
  for (const block of state.blocks) {
    if (block.origin.kind === "para") {
      const ops: CompiledWordDraftOp[] = [];
      const insertedAfter = insertsByParaOrder.get(block.origin.orderIndex);
      if (insertedAfter) {
        // Insert in reverse so the first inserted block lands right after this anchor
        for (let i = insertedAfter.items.length - 1; i >= 0; i -= 1) {
          const ins = insertedAfter.items[i]!;
          ops.push(
            buildWordInsertDescriptor(
              {
                kind: "para",
                origText: insertedAfter.anchor.origText,
                origOccurrence: insertedAfter.anchor.origOccurrence,
              },
              ins.text.trim(),
              ins.level
            )
          );
        }
      }
      const textChanged = block.text !== block.origin.origText;
      const levelChanged = block.level !== block.origin.origLevel;
      if (textChanged || levelChanged) {
        if (!block.text.trim()) {
          ops.push({
            op: "delete_paragraph",
            matchText: block.origin.origText,
            occurrence: block.origin.origOccurrence,
          });
        } else {
          ops.push({
            op: "replace_block_text",
            matchText: block.origin.origText,
            occurrence: block.origin.origOccurrence,
            newText: block.text,
            ...(levelChanged ? { headingLevel: block.level } : {}),
          });
        }
      }
      if (ops.length > 0) {
        anchored.push({ orderIndex: block.origin.orderIndex, ops });
      }
      continue;
    }

    if (block.origin.kind === "list") {
      const origItems = block.origin.items;
      const nextLines = block.text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => stripListBulletPrefix(line))
        .filter(Boolean);
      const tailOrigin = origItems[origItems.length - 1];
      if (tailOrigin) {
        const tailOps: CompiledWordDraftOp[] = [];
        const insertedAfter = insertsByParaOrder.get(tailOrigin.orderIndex);
        if (insertedAfter) {
          for (let i = insertedAfter.items.length - 1; i >= 0; i -= 1) {
            const ins = insertedAfter.items[i]!;
            tailOps.push(
              buildWordInsertDescriptor(
                {
                  kind: "para",
                  origText: insertedAfter.anchor.origText,
                  origOccurrence: insertedAfter.anchor.origOccurrence,
                },
                ins.text.trim(),
                ins.level
              )
            );
          }
        }
        // Any extra lines appended to the list go after the last original item
        if (nextLines.length > origItems.length) {
          for (let i = nextLines.length - 1; i >= origItems.length; i -= 1) {
            tailOps.push(
              buildWordInsertDescriptor(
                {
                  kind: "para",
                  origText: tailOrigin.origCleanText,
                  origOccurrence: tailOrigin.origOccurrence,
                },
                nextLines[i]!
              )
            );
          }
        }
        if (tailOps.length > 0) {
          anchored.push({ orderIndex: tailOrigin.orderIndex + 0.5, ops: tailOps });
        }
      }
      // Update or delete existing list item lines
      for (let i = 0; i < origItems.length; i += 1) {
        const orig = origItems[i]!;
        const nextText = nextLines[i];
        if (nextText === undefined) {
          anchored.push({
            orderIndex: orig.orderIndex,
            ops: [{ op: "delete_paragraph", matchText: orig.origCleanText, occurrence: orig.origOccurrence }],
          });
        } else if (nextText !== orig.origCleanText) {
          anchored.push({
            orderIndex: orig.orderIndex,
            ops: [
              {
                op: "replace_block_text",
                matchText: orig.origCleanText,
                occurrence: orig.origOccurrence,
                newText: nextText,
              },
            ],
          });
        }
      }
      continue;
    }

    if (block.origin.kind === "table") {
      const insertedAfterTable = insertsByTableOrder.get(block.origin.orderIndex);
      if (insertedAfterTable) {
        const tableInsertOps: CompiledWordDraftOp[] = [];
        for (let i = insertedAfterTable.items.length - 1; i >= 0; i -= 1) {
          const ins = insertedAfterTable.items[i]!;
          tableInsertOps.push(
            buildWordInsertDescriptor(
              { kind: "table", tableIndex: insertedAfterTable.tableIndex },
              ins.text.trim(),
              ins.level
            )
          );
        }
        if (tableInsertOps.length > 0) {
          anchored.push({ orderIndex: block.origin.orderIndex, ops: tableInsertOps });
        }
      }
      const rows = block.rows ?? [];
      for (let r = 0; r < rows.length; r += 1) {
        const row = rows[r] ?? [];
        for (let c = 0; c < row.length; c += 1) {
          const val = row[c] ?? "";
          const origVal = block.origin.origRows[r]?.[c] ?? "";
          if (val !== origVal) {
            tableOps.push({
              op: "update_table_cell",
              tableIndex: block.origin.tableIndex,
              rowIndex: r,
              colIndex: c,
              text: val,
            });
          }
        }
      }
    }
  }

  // 3. Leading insertions at the very start of the document (run after all original-block deletes/edits)
  if (leadingAtStartInserts.length > 0) {
    const startOps: CompiledWordDraftOp[] = [];
    for (let i = leadingAtStartInserts.length - 1; i >= 0; i -= 1) {
      const ins = leadingAtStartInserts[i]!;
      startOps.push(buildWordInsertDescriptor({ kind: "start" }, ins.text.trim(), ins.level));
    }
    anchored.push({ orderIndex: -1, ops: startOps });
  }

  // Sort strictly descending by orderIndex so bottom-to-top edits never shift earlier occurrences
  anchored.sort((a, b) => b.orderIndex - a.orderIndex);
  const compiled: CompiledWordDraftOp[] = [];
  for (const item of anchored) {
    compiled.push(...item.ops);
  }
  compiled.push(...trailingAppends, ...tableOps);
  return compiled;
}

/**
 * Compiles the current draft state into lossless, occurrence-safe `DocxEditOp[]`.
 * NOTE (R1-P1-14 post-merge 1-line wire for b2-integrator):
 * Once `b2-office-be` lands `afterTableIndex?: number` and `atStart?: boolean` on
 * `DocxEditOp`'s `insert_paragraph_after` variant in `OfficeEditTypes.ts`, replace the
 * projection below with `return compileWordDraftDetailedOps(state);`.
 */
export function compileWordDraftOps(state: WordDraftState): DocxEditOp[] {
  return compileWordDraftDetailedOps(state).map((op): DocxEditOp => {
    if (op.op === "insert_paragraph_after") {
      return {
        op: "insert_paragraph_after",
        text: op.text,
        ...(op.afterMatchText !== undefined ? { afterMatchText: op.afterMatchText } : {}),
        ...(op.occurrence !== undefined ? { occurrence: op.occurrence } : {}),
        ...(op.headingLevel ? { headingLevel: op.headingLevel } : {}),
      };
    }
    return op;
  });
}
