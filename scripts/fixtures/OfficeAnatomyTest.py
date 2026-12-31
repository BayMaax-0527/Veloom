"""Offline, byte-preserving workbook census tests. All files live in the caller's scratch cwd."""
from pathlib import Path
import json
import unittest
from zipfile import ZipFile

from lxml import etree as xml
from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.styles import Border, Font, PatternFill, Protection, Side
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.table import Table
from openpyxl.worksheet.formula import ArrayFormula

from VeloomOffice.Anatomy import inspect_xlsx_anatomy
from VeloomOffice.FormulaCensus import formula_pattern
from VeloomOffice.WorkbookXml import WorkbookXml


def save(book, name):
    path = Path(name)
    book.save(path)
    before = path.read_bytes()
    result = inspect_xlsx_anatomy(path)
    assert path.read_bytes() == before
    return json.loads(json.dumps(result, allow_nan=False))


class AnatomyTest(unittest.TestCase):
    def test_separated_regions_header_coordinates_visibility_and_aggregate_style(self):
        wb = Workbook()
        sheet = wb.active
        sheet.title = "Ledger"
        sheet.merge_cells("A1:A2")
        sheet.merge_cells("B1:C1")
        sheet.merge_cells("D1:E1")
        sheet["A1"], sheet["B1"], sheet["D1"] = "地区", "本期", "2026年4月"
        sheet["B2"], sheet["C2"], sheet["D2"], sheet["E2"] = "含税金额", "完成量（件）", "税额", "预估值"
        sheet["G1"], sheet["H1"] = "Key", "Score"
        sheet["G2"], sheet["H2"] = "Control", 90
        for i in range(3, 9):
            sheet.cell(i, 1, "North")
            sheet.cell(i, 2, i*10).number_format = '#,##0"万元"'
            sheet.cell(i, 3, i)
            sheet.cell(i, 4, f"=B{i}*0.05")
            sheet.cell(i, 5, f"=B{i}+$H$2")
        sheet["D5"] = "=B5*0.07"
        sheet["E6"] = 150
        sheet["B9"] = "=SUBTOTAL(9,B3:B8)"
        sheet["B9"].font = Font(bold=True)
        sheet["B9"].border = Border(top=Side(style="double"))
        sheet["B9"].fill = PatternFill(patternType="solid", fgColor="E5A013")
        sheet.row_dimensions.group(4, 5, outline_level=2, hidden=True)
        sheet.column_dimensions.group("C", "D", outline_level=1, hidden=True)
        sheet.auto_filter.ref = "A2:E8"
        sheet.auto_filter.add_filter_column(0, ["South"])
        sheet.sheet_properties.filterMode = True
        sheet.protection.sheet = True
        sheet["B4"].protection = Protection(locked=False, hidden=True)
        sheet["A11"], sheet["B11"] = "单位：元", "期间：2026-05"
        sheet["A12"], sheet["B12"] = "门店", "收入"
        sheet["A13"], sheet["B13"] = "West", 34
        census = save(wb, "Layout.xlsx")
        result = census["sheets"][0]
        blocks = {block["range"]: block for block in result["blocks"]}
        self.assertEqual(set(blocks), {"A1:E9", "G1:H2", "A11:B13"})
        labels = blocks["A1:E9"]["metrics"]
        self.assertEqual(labels[1]["path"], "本期__含税金额")
        self.assertEqual(labels[1]["sources"], ["B1", "B2"])
        self.assertEqual(labels[1]["unit"], "万元")
        self.assertEqual(labels[2]["unit"], "件")
        self.assertEqual(labels[3]["period"], "2026年4月")
        self.assertEqual(blocks["A11:B13"]["metrics"][1]["unit"], "元")
        self.assertEqual(blocks["A11:B13"]["metrics"][1]["period"], "2026-05")
        self.assertEqual(result["hidden_rows"], [{"start": 4, "end": 5}])
        self.assertEqual(result["hidden_columns"], ["C:D"])
        self.assertEqual(result["row_groups"][0]["level"], 2)
        self.assertEqual(result["column_groups"][0]["level"], 1)
        self.assertTrue(result["filter_mode"] and result["auto_filters"][0]["active"])
        self.assertTrue(result["default_locked"])
        self.assertIn({"range":"B4", "locked":False, "hidden":True}, result["locked_ranges"])
        self.assertEqual(result["formula_count"], 12)
        rule = next(r for r in result["formula_rules"] if r["anchor"] == "D3")
        self.assertEqual(rule["ranges"], ["D3:D4", "D6:D8"])
        self.assertIn("D5", {e["cell"] for e in result["formula_exceptions"]})
        self.assertEqual(result["formula_gaps"][0]["cell"], "E6")
        subtotal = result["summaries"][0]
        self.assertEqual(subtotal["cell"], "B9")
        self.assertTrue(subtotal["bold"] and subtotal["fill"])
        self.assertEqual(subtotal["borders"]["top"], "double")

    def test_dependencies_and_exact_cycles_are_not_sheet_loops(self):
        wb = Workbook()
        wb.calculation.iterate = True
        source = wb.active
        source.title = "O'Brien"
        source.sheet_state = "veryHidden"
        source.append(["Code", "Amount"])
        source.append(["A", 12])
        source.append(["B", 21])
        source.add_table(Table(displayName="Sales", ref="A1:B3"))
        stage = wb.create_sheet("Stage")
        stage.sheet_state = "hidden"
        stage["B1"] = "=SUM(Sales[Amount])"
        stage["B2"] = "='O''Brien'!$B$2"
        wb.defined_names.add(DefinedName("Revenue", attr_text="'Stage'!$B$1:$B$2"))
        out = wb.create_sheet("Report")
        out["A1"] = "=SUM(Revenue)"
        out["A2"] = '=INDIRECT("A1")'
        out["A3"] = "='[1]External'!$B$2"
        out["A4"] = "=Absent!B2"
        out["A5"] = "=#REF!"
        out["A6"] = "=UnknownName"
        out["A7"] = '="A1!#REF!"'
        out["A8"] = "=SUM('O''Brien:Stage'!B2)"
        out["A9"] = ArrayFormula("A9:A11", "=_xlfn.UNIQUE(Stage!B1:B2)")
        out["C1"] = "=A9#"
        out["D2"] = "#N/A"
        out["G3"] = "=OFFSET(G3,1,0)"
        wb.defined_names.add(DefinedName("LeftSide", attr_text="RightSide"))
        wb.defined_names.add(DefinedName("RightSide", attr_text="LeftSide"))
        out["H2"] = "=LeftSide"
        alpha, beta = wb.create_sheet("Alpha"), wb.create_sheet("Beta")
        alpha["A1"] = "=Beta!B1"
        beta["A1"] = "=Alpha!B1"
        alpha["B1"], beta["B1"] = 1, 2
        alpha["D1"] = "=Beta!D2"
        beta["D2"] = "=Alpha!D1"
        beta["E1"] = "=E1+1"
        result = save(wb, "Dependencies.xlsx")
        self.assertEqual([s["state"] for s in result["sheets"][:2]], ["veryHidden", "hidden"])
        self.assertTrue(result["iterative"])
        deps = result["dependencies"]
        order = deps["order"]
        self.assertLess(order.index("O'Brien"), order.index("Stage"))
        self.assertLess(order.index("Stage"), order.index("Report"))
        self.assertEqual({e["cell"] for e in deps["dynamic"]}, {"A2", "G3"})
        self.assertEqual(deps["name_cycles"][0]["chain"], ["leftside", "rightside", "leftside"])
        self.assertEqual({e["cell"] for e in deps["external"]}, {"A3"})
        self.assertEqual({e["cell"] for e in result["broken_links"]}, {"A3", "A4", "A5"})
        self.assertEqual([e["reference"] for e in deps["unresolved"]], ["UnknownName"])
        self.assertEqual({(n["sheet"],n["cell"]) for loop in deps["cycles"] for n in loop},
                         {("Beta","E1"),("Alpha","D1"),("Beta","D2")})
        self.assertEqual(result["sheets"][2]["arrays"][0]["range"], "A9:A11")
        self.assertEqual(result["sheets"][2]["errors"], [{"cell":"D2","value":"#N/A"}])
        self.assertEqual(formula_pattern("=SUM(C3,$B3,C$2,$A$1)", "D3"),
                         formula_pattern("=SUM(E7,$B7,E$2,$A$1)", "F7"))

    def test_side_by_side_under_one_caption_and_successive_tables_without_a_blank_row(self):
        wb = Workbook()
        ws = wb.active
        ws.merge_cells("A1:E1")
        ws["A1"] = "Meeting"
        ws.append(["Town", "Qty", None, "Region", "Value"])
        ws.append(["Town 1", 20, None, "North", 10])
        ws.append(["Team", "Cases", None, "West", 30])
        ws.append(["Staff", 3, None, "South", 5])
        for key in ("A2", "B2", "A4", "B4"):
            ws[key].font = Font(bold=True)
        sheet = save(wb, "Blocks.xlsx")["sheets"][0]
        self.assertEqual([b["range"] for b in sheet["blocks"]], ["A1:E1", "A2:B3", "D2:E5", "A4:B5"])
        self.assertEqual(sheet["blocks"][0]["metrics"], [])
        self.assertEqual(sheet["blocks"][-1]["metrics"][1]["path"], "Cases")

    def test_package_relocation_and_shared_formula_expansion(self):
        wb = Workbook()
        ws = wb.active
        ws.append(["Month", "Units", "Tax"])
        ws.append(["Jan", 11, "=B2*2"])
        ws.append(["Feb", 15, "=B3*2"])
        chart = BarChart()
        chart.title = "Orders"
        chart.add_data(Reference(ws, min_col=2, max_col=3, min_row=1, max_row=3), titles_from_data=True)
        chart.set_categories(Reference(ws, min_col=1, min_row=2, max_row=3))
        ws.add_chart(chart, "E2")
        census = save(wb, "Chart.xlsx")
        chart = census["sheets"][0]["charts"][0]
        self.assertEqual(chart["title"], "Orders")
        self.assertEqual(chart["anchor"]["from"], "E2")
        self.assertEqual(len(chart["series"]), 2)
        self.assertIn("$A$2:$A$3", chart["series"][0]["categories"])
        self.assertIn("$C$2:$C$3", chart["series"][1]["values"])

        def rewrite(part, data):
            if part == "xl/worksheets/sheet1.xml":
                root = xml.fromstring(data)
                for coord in ("C2", "C3"):
                    formula = root.find(f".//{{*}}c[@r='{coord}']/{{*}}f")
                    formula.attrib.update({"t":"shared","si":"7"})
                    if coord == "C2":
                        formula.set("ref", "C2:C3")
                    else:
                        formula.text = None
                return xml.tostring(root)
            if part.endswith("/chart1.xml"):
                return data.replace(b"Sheet'!", b"Lost'!")
            return data

        with ZipFile("Chart.xlsx") as src, ZipFile("Shared.xlsx", "w") as dst:
            for part in src.namelist():
                data = rewrite(part, src.read(part))
                if part in ("xl/_rels/workbook.xml.rels", "[Content_Types].xml"):
                    data = data.replace(b"sheet1.xml", b"April%20Data.xml")
                dst.writestr(part.replace("sheet1.xml", "April Data.xml"), data)
        with ZipFile("Shared.xlsx") as ar:
            book = WorkbookXml(ar)
            self.assertEqual(book.sheets[0]["part"], "xl/worksheets/April Data.xml")
            cells = [c for _, _, row in book.iter_rows(book.sheets[0]["part"]) for c in row]
            self.assertEqual(next(c for c in cells if c["cell"]=="C3")["formula"], "=B3*2")
        scanned = inspect_xlsx_anatomy("Shared.xlsx")
        self.assertEqual(scanned["sheets"][0]["formula_rules"][0]["ranges"], ["C2:C3"])
        self.assertTrue(any("Lost" in e["reference"] for e in scanned["broken_links"]))


if __name__ == "__main__":
    unittest.main()
