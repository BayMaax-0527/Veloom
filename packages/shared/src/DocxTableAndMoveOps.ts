import { XMLSerializer } from "@xmldom/xmldom";
import {
  collectTopLevelTables,
  createTextRuns,
  createWordElement,
  directChildren,
  extractDirectRunRPr,
  findBodyElement,
  findMatchingParagraphElement,
  firstDirectChild,
  getWordAttr,
  isCellVMergeContinuation,
  isElementNode,
  parseWordXml,
} from "./DocxBlockOps.js";

const serializer = new XMLSerializer();

function rowHasActiveVMerge(rowEl: Element, mode: "continuation" | "restart" | "any"): boolean {
  for (const tc of directChildren(rowEl, "tc")) {
    const tcPr = firstDirectChild(tc, "tcPr");
    const vm = tcPr ? firstDirectChild(tcPr, "vMerge") : null;
    if (!vm) continue;
    const val = (getWordAttr(vm, "val") ?? "").trim().toLowerCase();
    const isRestart = val === "restart";
    const isCont = val === "" || val === "continue";
    if (mode === "any" && (isRestart || isCont)) return true;
    if (mode === "restart" && isRestart) return true;
    if (mode === "continuation" && isCont) return true;
  }
  return false;
}

function stripParagraphSpecialContent(pEl: Element): void {
  const pPr = firstDirectChild(pEl, "pPr");
  for (const child of Array.from(pEl.childNodes)) {
    if (child !== pPr) pEl.removeChild(child);
  }
  if (pPr) {
    for (const sect of directChildren(pPr, "sectPr")) pPr.removeChild(sect);
  }
}

export function insertDocxTableRow(
  docXml: string,
  tableIndex: number,
  opts?: { afterRowIndex?: number; beforeRowIndex?: number; cells?: string[] }
): { xml: string; changed: boolean; warning?: string } {
  const doc = parseWordXml(docXml);
  const { body, wNs } = findBodyElement(doc);
  const tables: Element[] = [];
  collectTopLevelTables(body, tables);
  const tbl = tables[Math.floor(tableIndex)];
  if (!tbl) {
    return { xml: docXml, changed: false, warning: `未找到表格 #${tableIndex + 1}` };
  }
  const rows = directChildren(tbl, "tr");
  if (rows.length === 0) {
    return { xml: docXml, changed: false, warning: "目标表格没有可用行模板，无法插入新行" };
  }

  let insertBeforeIdx: number;
  if (typeof opts?.beforeRowIndex === "number" && Number.isFinite(opts.beforeRowIndex)) {
    insertBeforeIdx = Math.max(0, Math.min(rows.length, Math.floor(opts.beforeRowIndex)));
  } else if (typeof opts?.afterRowIndex === "number" && Number.isFinite(opts.afterRowIndex)) {
    insertBeforeIdx = Math.max(0, Math.min(rows.length, Math.floor(opts.afterRowIndex) + 1));
  } else {
    insertBeforeIdx = rows.length;
  }

  // Refuse if inserting would bisect a vertically merged cell spanning across the boundary.
  if (insertBeforeIdx < rows.length && rowHasActiveVMerge(rows[insertBeforeIdx]!, "continuation")) {
    return {
      xml: docXml,
      changed: false,
      warning: "插入位置处于纵向合并单元格内部，已跳过以免破坏表格结构",
    };
  }

  // Prefer cloning a body row over header row 0 so formatting matches data rows.
  const templateRow =
    rows.length > 1
      ? insertBeforeIdx > 1
        ? rows[insertBeforeIdx - 1]!
        : insertBeforeIdx === 0 && rows.length > 1
          ? rows[1]!
          : rows[rows.length - 1]!
      : rows[0]!;
  const clonedRow = templateRow.cloneNode(true) as Element;

  // Strip tblHeader flag if cloned from a header row.
  const trPr = firstDirectChild(clonedRow, "trPr");
  if (trPr) {
    for (const hdr of directChildren(trPr, "tblHeader")) trPr.removeChild(hdr);
    if (directChildren(trPr).length === 0) clonedRow.removeChild(trPr);
  }

  const cells = directChildren(clonedRow, "tc");
  cells.forEach((tc, colIdx) => {
    const tcPr = firstDirectChild(tc, "tcPr");
    if (tcPr) {
      for (const vm of directChildren(tcPr, "vMerge")) tcPr.removeChild(vm);
    }
    const existingParas = directChildren(tc, "p");
    const firstPara = existingParas[0];
    const rPrTemplate = firstPara ? extractDirectRunRPr(firstPara) : null;
    for (let i = 1; i < existingParas.length; i += 1) {
      tc.removeChild(existingParas[i]!);
    }
    // Remove nested tables or stray block nodes inside cloned cell.
    for (const child of Array.from(tc.childNodes)) {
      if (child !== tcPr && child !== firstPara) tc.removeChild(child);
    }
    const targetPara = firstPara ?? createWordElement(doc, wNs, "p");
    if (!firstPara) tc.appendChild(targetPara);
    stripParagraphSpecialContent(targetPara);

    const cellText = opts?.cells?.[colIdx] ?? "";
    if (cellText.length > 0) {
      for (const run of createTextRuns(doc, wNs, cellText, rPrTemplate)) {
        targetPara.appendChild(run);
      }
    } else if (rPrTemplate) {
      const pPr = firstDirectChild(targetPara, "pPr") ?? createWordElement(doc, wNs, "pPr");
      if (!pPr.parentNode) targetPara.insertBefore(pPr, targetPara.firstChild);
      const existingRPr = firstDirectChild(pPr, "rPr");
      if (existingRPr) pPr.removeChild(existingRPr);
      pPr.appendChild(rPrTemplate.cloneNode(true));
    }
  });

  const refNode = insertBeforeIdx < rows.length ? rows[insertBeforeIdx]! : null;
  tbl.insertBefore(clonedRow, refNode);
  return { xml: serializer.serializeToString(doc), changed: true };
}

export function deleteDocxTableRow(
  docXml: string,
  tableIndex: number,
  rowIndex: number
): { xml: string; changed: boolean; warning?: string } {
  const doc = parseWordXml(docXml);
  const { body } = findBodyElement(doc);
  const tables: Element[] = [];
  collectTopLevelTables(body, tables);
  const tbl = tables[Math.floor(tableIndex)];
  if (!tbl) {
    return { xml: docXml, changed: false, warning: `未找到表格 #${tableIndex + 1}` };
  }
  const rows = directChildren(tbl, "tr");
  if (rows.length <= 1) {
    return { xml: docXml, changed: false, warning: "表格至少需保留 1 行，无法删除最后一行" };
  }
  const idx = Math.floor(rowIndex);
  const targetRow = rows[idx];
  if (!targetRow) {
    return { xml: docXml, changed: false, warning: `未找到表格第 ${rowIndex + 1} 行` };
  }
  const nextRow = rows[idx + 1];
  const hasVMergeCont = directChildren(targetRow, "tc").some((tc) => isCellVMergeContinuation(tc));
  const hasVMergeRestartSpilling =
    rowHasActiveVMerge(targetRow, "restart") &&
    Boolean(nextRow && rowHasActiveVMerge(nextRow, "continuation"));
  if (hasVMergeCont || hasVMergeRestartSpilling) {
    return {
      xml: docXml,
      changed: false,
      warning: "目标行包含跨行纵向合并单元格，已跳过删除以免破坏表格结构",
    };
  }
  tbl.removeChild(targetRow);
  return { xml: serializer.serializeToString(doc), changed: true };
}

function paragraphHasSectPr(el: Element): boolean {
  if (el.localName !== "p") return false;
  const pPr = firstDirectChild(el, "pPr");
  return Boolean(pPr && firstDirectChild(pPr, "sectPr"));
}

function findAdjacentElement(el: Element, direction: "up" | "down"): Element | null {
  let cursor = direction === "up" ? el.previousSibling : el.nextSibling;
  while (cursor) {
    if (isElementNode(cursor) && cursor.localName !== "sectPr") {
      return cursor;
    }
    cursor = direction === "up" ? cursor.previousSibling : cursor.nextSibling;
  }
  return null;
}

export function moveDocxParagraph(
  docXml: string,
  matchText: string,
  direction: "up" | "down",
  occurrence = 0
): { xml: string; changed: boolean; warning?: string } {
  const doc = parseWordXml(docXml);
  const { body } = findBodyElement(doc);
  const found = findMatchingParagraphElement(body, matchText, occurrence);
  if (!found || !found.parentNode) {
    return { xml: docXml, changed: false, warning: `未找到待移动段落：「${matchText.slice(0, 48)}」` };
  }
  if (paragraphHasSectPr(found)) {
    return {
      xml: docXml,
      changed: false,
      warning: "目标段落承载分节属性，已跳过移动以免破坏页面版式",
    };
  }
  const sibling = findAdjacentElement(found, direction);
  if (!sibling) {
    return { xml: docXml, changed: false, warning: direction === "up" ? "已在文档最前" : "已在文档末尾" };
  }
  if (paragraphHasSectPr(sibling)) {
    return {
      xml: docXml,
      changed: false,
      warning: "相邻段落承载分节属性，已跳过移动以免破坏页面版式",
    };
  }
  const parent = found.parentNode;
  if (direction === "up") {
    parent.insertBefore(found, sibling);
  } else {
    parent.insertBefore(found, sibling.nextSibling);
  }
  return { xml: serializer.serializeToString(doc), changed: true };
}
