"""Independent raw ZIP and workbook checks for cached live formulas."""
from datetime import date
from decimal import Decimal
from pathlib import Path
from zipfile import ZipFile
from lxml import etree as xml
from openpyxl import Workbook, load_workbook
from VeloomOffice.Formula import write_dual_formula, finalize_xlsx_dual_cache

ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
book = Workbook()
sheet = book.active
sheet.title = "原始数据"
for n in [10, 50, 42]:
    sheet.append([n])
values = {}


def put(coord, text, value, fmt=None):
    values.update(write_dual_formula(sheet, coord, text, value, fmt))


put("B1", "=SUM(A1:A3)", Decimal(102), "#,##0.00")
put("B2", "=SUM(A1:A2)", Decimal(102))
put("B3", '=IF(A3>0,"完成","")', "完成")
put("B4", "=AND(A1>0,A2<0)", False)
put("B5", "=DATE(2026,2,1)", date(2026, 2, 1), "yyyy-mm-dd")
put("B6", '=IF(A1<0,"X","")', "")
put("B7", "=A1-A1", 0)
put("B8", "=1/10+2/10", Decimal("0.30"), "0.00")
put("C1", "=XLOOKUP(A1,A1:A3,A1:A3)", 10)
put("C2", "=IFS(A1>5,1,TRUE,0)", 1)
put("C3", '=MAXIFS(A1:A3,A1:A3,">0")', 50)
put("C4", '=MINIFS(A1:A3,A1:A3,">0")', 10)
put("C5", '=SWITCH(A1,10,"FILTER(","")', "FILTER(")
put("D1", "=_xlfn.UNIQUE(A1:A3)", [10, 50, 42])
put("E1", "=FILTER(A1:A3,A1:A3>10)", [[50], [42]])
put("F1", "=_xlfn._xlws.FILTER(A1:A3,A1:A3>10)", [50, 42])
put("G1", "=SEQUENCE(2,2)", [[1, 2], [3, 4]])
sheet["I1"] = "=A3"
values[(sheet.title, "I1")] = 42
sheet["I2"] = "=A1"
book.create_sheet("汇总")
values.update(write_dual_formula(book["汇总"], "C2", "='原始数据'!B1", 102))
path = Path("Dual.xlsx")
book.save(path)
original = path.read_bytes()
try:
    finalize_xlsx_dual_cache(path, {**values, (sheet.title, "B1"): ("SUM(A1:A2)", 102)})
    raise AssertionError("A stale entry overwrote a different formula")
except ValueError as error:
    assert "B1" in str(error)
assert path.read_bytes() == original
for _ in range(2):
    assert finalize_xlsx_dual_cache(path, values) == []
    with ZipFile(path) as z:
        assert z.testzip() is None
        root = xml.fromstring(z.read("xl/worksheets/sheet1.xml"))
        cells = {cell.get("r"): cell for cell in root.findall(".//s:c", ns)}
        assert cells["B8"].find("s:v", ns).text == "0.30"
        assert cells["B6"].get("t") == "str" and cells["B6"].find("s:v", ns) is not None
        for a, ref in (("D1", "D1:D3"), ("E1", "E1:E2"), ("F1", "F1:F2"), ("G1", "G1:H2")):
            assert cells[a].get("cm") == "1"
            assert cells[a].find("s:f", ns).get("ref") == ref
        assert cells["E1"].find("s:f", ns).text == cells["F1"].find("s:f", ns).text == "_xlfn._xlws.FILTER(A1:A3,A1:A3>10)"
        assert cells["D1"].find("s:f", ns).text == "_xlfn.UNIQUE(A1:A3)"
        for coord, name in zip(("C1", "C2", "C3", "C4", "C5"), ("XLOOKUP", "IFS", "MAXIFS", "MINIFS", "SWITCH")):
            assert cells[coord].find("s:f", ns).text.startswith("_xlfn." + name + "(")
        assert '"FILTER("' in cells["C5"].find("s:f", ns).text
        assert xml.fromstring(z.read("xl/workbook.xml")).find("s:calcPr", ns).get("fullCalcOnLoad") == "1"
        assert z.read("xl/metadata.xml").count(b"dynamicArrayProperties") == 1
        assert z.read("xl/_rels/workbook.xml.rels").count(b"sheetMetadata") == 1
        assert z.read("[Content_Types].xml").count(b"/xl/metadata.xml") == 1

cached = load_workbook(path, data_only=True)
assert cached.active["B4"].value is False and cached.active["B7"].value == 0
assert cached.active["B5"].value.date() == date(2026, 2, 1)
assert cached.active["G2"].value == 3 and cached.active["H2"].value == 4
assert cached["汇总"]["C2"].value == 102
assert load_workbook(path).active["B1"].number_format == "#,##0.00"
