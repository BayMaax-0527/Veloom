import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomically } from "@veloom/shared/StateFiles.js";
import { PORTABLE_PYTHON_VERSION, type PortableRuntimePaths } from "./PortableRuntimeManifest.js";

// Included in the desktop bundle. Keep cached values outside openpyxl until its final save:
// a subsequent Workbook.save discards every existing formula cache.
const officeKit = `"""Veloom Office helpers for generated workbooks."""
from datetime import date, time, timedelta
from decimal import Decimal
from pathlib import Path
from posixpath import normpath
from shutil import copyfileobj
from tempfile import TemporaryFile
from zipfile import ZipFile
from lxml import etree as xml
from openpyxl.utils.datetime import to_excel

_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def write_dual_formula(ws, coord, formula, cached_decimal_value, number_format=None):
    """Accumulate with values.update(write_dual_formula(...)) before saving."""
    if not isinstance(formula, str) or not formula.startswith("=") or len(formula) < 2:
        raise ValueError("Expected an Excel formula starting with =")
    cell = ws[coord]
    cell.value = formula
    if number_format is not None:
        cell.number_format = number_format
    value = cached_decimal_value
    if isinstance(value, (date, time, timedelta)):
        value = to_excel(value, ws.parent.epoch)
    return {(ws.title, cell.coordinate): (formula[1:], value)}


def _cache(cell, expected, value):
    formula = cell.find(_MAIN + "f")
    if formula is None or formula.text != expected:
        raise ValueError("Formula changed at " + cell.get("r"))
    if isinstance(value, bool):
        kind, text = "b", "1" if value else "0"
    elif isinstance(value, str):
        kind, text = "str", value
    elif isinstance(value, (int, float, Decimal)) and Decimal(str(value)).is_finite():
        kind, text = "n", str(value)
    else:
        raise ValueError("Unsupported formula cache at " + cell.get("r"))
    cell.set("t", kind)
    result = cell.find(_MAIN + "v")
    if result is None:
        result = xml.Element(_MAIN + "v")
        formula.addnext(result)
    result.text = text


def finalize_xlsx_dual_cache(xlsx_path, value_map):
    """After Workbook.save, write matching caches into the generated output only."""
    pending = dict(value_map)
    path = Path(xlsx_path)
    parser = xml.XMLParser(resolve_entities=False, no_network=True)
    with TemporaryFile(dir=path.parent) as staged:
        with ZipFile(path) as src, ZipFile(staged, "w") as out:
            book = xml.fromstring(src.read("xl/workbook.xml"), parser)
            rels = xml.fromstring(src.read("xl/_rels/workbook.xml.rels"), parser)
            targets = {r.get("Id"): normpath("xl/" + r.get("Target")).lstrip("/")
                       if not r.get("Target").startswith("/") else r.get("Target").lstrip("/")
                       for r in rels if r.get("TargetMode") != "External"}
            names = {key[0] for key in pending}
            sheets = {targets[s.get(_RID)]: s.get("name") for s in book.iter(_MAIN + "sheet")
                      if s.get("name") in names}
            calc = book.find(_MAIN + "calcPr")
            if calc is None:
                calc = xml.SubElement(book, _MAIN + "calcPr")
            calc.set("fullCalcOnLoad", "1")
            for part in src.infolist():
                name = part.filename
                if name == "xl/workbook.xml":
                    out.writestr(part, xml.tostring(book, encoding="UTF-8"))
                elif name in sheets:
                    sheet = xml.fromstring(src.read(part), parser)
                    for cell in sheet.iter(_MAIN + "c"):
                        key = (sheets[name], cell.get("r"))
                        if key in pending:
                            _cache(cell, *pending.pop(key))
                    out.writestr(part, xml.tostring(sheet, encoding="UTF-8"))
                else:
                    with src.open(part) as original, out.open(part, "w") as target:
                        copyfileobj(original, target)
            if pending:
                raise ValueError("Missing formula cells: " + repr(list(pending)))
        staged.seek(0)
        with path.open("wb") as output:
            copyfileobj(staged, output)
`;

export async function syncPortableOfficeKit(
  paths: PortableRuntimePaths,
  platform: NodeJS.Platform = process.platform
) {
  const lib = platform === "win32" ? "Lib" : join("lib", "python" + PORTABLE_PYTHON_VERSION);
  const site = join(paths.venvDir, lib, "site-packages");
  const target = join(site, "veloom_office_kit.py");
  if ((await readFile(target, "utf8").catch(() => null)) === officeKit) return;
  await writeFileAtomically(target, officeKit);
}
