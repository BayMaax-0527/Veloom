import { colLettersToIndex, indexToColLetters, type StructureChange } from "./OfficeFormulaReferences.js";
import { remove, type OfficeWorkbookPackage, type SheetPart } from "./OfficeWorkbookPackage.js";

// The comments part stores one-based A1 addresses. Its VML note shapes store zero-based anchors.
export async function moveComments(
  book: OfficeWorkbookPackage,
  sheet: SheetPart,
  change: Extract<StructureChange, { count: number }>
) {
  const rows = "startRow" in change || "insertBeforeRow" in change;
  const deletion = "startRow" in change || "startCol" in change;
  const first =
    "startRow" in change
      ? change.startRow
      : "startCol" in change
        ? change.startCol
        : "insertBeforeRow" in change
          ? change.insertBeforeRow
          : change.insertBeforeCol;
  const shift = (n: number) => {
    if (n < first) return n;
    if (deletion && n < first + change.count) return undefined;
    const value = n + (deletion ? -change.count : change.count);
    if (value > (rows ? 1048576 : 16384)) throw new Error("批注位置超出工作表范围");
    return value;
  };
  for (const path of new Set(await book.sheetAnnotations(sheet.path))) {
    const root = await book.xml(path);
    for (const kind of ["comment", "ThreadedComment", "threadedComment"]) {
      for (const node of Array.from(root.getElementsByTagNameNS("*", kind))) {
        const ref = node.getAttribute("ref");
        if (!ref) continue;
        const match = /^([A-Z]+)(\d+)$/i.exec(ref);
        if (!match) throw new Error("批注位置无效");
        const old = rows ? Number(match[2]) : colLettersToIndex(match[1]);
        const next = shift(old);
        if (next === old) continue;
        if (next === undefined) remove(node);
        else
          node.setAttribute(
            "ref",
            rows ? match[1]!.toUpperCase() + String(next) : indexToColLetters(next) + match[2]
          );
        book.changed(path);
      }
    }
    for (const data of Array.from(root.getElementsByTagNameNS("*", "ClientData"))) {
      if (data.getAttribute("ObjectType") !== "Note") continue;
      const pos = data.getElementsByTagNameNS("*", rows ? "Row" : "Column").item(0);
      const rawPos = pos?.textContent?.trim() ?? "";
      if (!pos || !/^\d+$/.test(rawPos)) continue;
      const old = Number(rawPos) + 1;
      const next = shift(old);
      if (next === old) continue;
      if (next === undefined) {
        if (data.parentNode) remove(data.parentNode);
      } else {
        pos.textContent = String(next - 1);
        const anchor = data.getElementsByTagNameNS("*", "Anchor").item(0);
        if (anchor?.textContent) {
          const coords = anchor.textContent.split(",").map(Number);
          if (coords.length === 8 && coords.every(Number.isFinite)) {
            for (const i of rows ? [2, 6] : [0, 4]) coords[i] = Math.max(0, coords[i] + next - old);
            anchor.textContent = coords.join(", ");
          }
        }
      }
      book.changed(path);
    }
  }
}
