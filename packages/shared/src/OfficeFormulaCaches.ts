import { formulaAreas } from "./OfficeFormulaReferences.js";
import {
  children,
  elements,
  type OfficeWorkbookPackage,
  remove,
  type SheetPart,
} from "./OfficeWorkbookPackage.js";
import { address } from "./OfficeWorksheetCells.js";

type Position = ReturnType<typeof address>;
type Area = ReturnType<typeof formulaAreas>[number];

// Only invalidate dependent results. Excel's fullCalcOnLoad handles formulas
// requiring a calculation engine, including dynamic references.
export async function clearDependentCaches(book: OfficeWorkbookPackage): Promise<number> {
  if (!book.changedCells.size) return 0;
  const names = new Map<string, Area[]>();
  for (const def of elements(await book.xml(book.path), "definedName")) {
    const name = def.getAttribute("name")?.toLowerCase();
    if (!name) continue;
    const scope = def.hasAttribute("localSheetId")
      ? book.sheets[Number(def.getAttribute("localSheetId"))]?.name
      : undefined;
    const areas = formulaAreas(def.textContent ?? "", scope ?? book.sheets[0]?.name ?? "");
    names.set(scope ? scope.toLowerCase() + "!" + name : name, areas);
  }
  const changes = new Map<string, Map<number, Set<number>>>();
  const mark = (sheet: SheetPart, pos: Position) => {
    const name = sheet.name.toLowerCase();
    let rows = changes.get(name);
    if (!rows) changes.set(name, (rows = new Map()));
    let columns = rows.get(pos.row);
    if (!columns) rows.set(pos.row, (columns = new Set()));
    columns.add(pos.column);
  };
  const changed = ({ sheet, left, right, top, bottom }: Area) => {
    const rows = changes.get(sheet);
    if (!rows) return false;
    if (top === bottom && left === right) return rows.get(top)?.has(left);
    for (const [r, columns] of rows) {
      if (r < top || r > bottom) continue;
      for (const c of columns) if (c >= left && c <= right) return true;
    }
    return false;
  };
  const formulas = new Map<Element, { sheet: SheetPart; pos: Position; areas: Area[] }>();
  for (const sheet of book.sheets) {
    const root = await book.xml(sheet.path);
    const masters = new Map<string, { text: string; pos: Position }>();
    for (const cell of elements(root, "c")) {
      const ref = cell.getAttribute("r");
      if (!ref) continue;
      if (book.changedCells.has(cell)) mark(sheet, address(ref));
      const f = children(cell, "f")[0];
      if (!f) continue;
      const pos = address(ref);
      const text = f.textContent ?? "";
      const group = f.getAttribute("si");
      if (group && text) masters.set(group, { text, pos });
      const master = group ? masters.get(group) : undefined;
      const areas = master
        ? formulaAreas(
            master.text,
            sheet.name,
            pos.column - master.pos.column,
            pos.row - master.pos.row,
            names
          )
        : formulaAreas(text, sheet.name, 0, 0, names);
      formulas.set(cell, { sheet, pos, areas });
    }
  }
  let count = 0;
  // A dependent can precede its source or live on another sheet. Each affected
  // formula is visited for removal once, including members of a circular group.
  let progress: boolean;
  do {
    progress = false;
    for (const [cell, { sheet, pos, areas }] of formulas) {
      if (!areas.some(changed)) continue;
      formulas.delete(cell);
      mark(sheet, pos);
      progress = true;
      const cached = children(cell, "v")[0];
      if (!cached) continue;
      remove(cached);
      cell.removeAttribute("t");
      book.changed(sheet.path);
      count++;
    }
  } while (progress);
  return count;
}
