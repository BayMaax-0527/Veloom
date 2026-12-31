"""Synthetic OOXML regressions. Run in the caller's isolated temporary working directory."""
from decimal import Decimal
from pathlib import Path
from unittest import TestCase, main
from zipfile import ZipFile

from lxml import etree as xml
from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, LineChart, Reference
from openpyxl.formatting.rule import FormulaRule
from openpyxl.styles import Border, Font, PatternFill, Protection, Side
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.formula import ArrayFormula
from openpyxl.worksheet.table import Table

from VeloomOffice.Bands import BandShift, expand_dynamic_band, refresh_chart_caches
from VeloomOffice.Formula import finalize_xlsx_dual_cache, write_dual_formula


def shared_template():
    wb = Workbook()
    detail = wb.active
    detail.title = "North'23"
    cover = wb.create_sheet("Cover")
    detail.append(["Inventory"])
    detail.merge_cells("A1:C1")
    detail.append(["Source"])
    detail.append(["Key", "Units", "Value"])
    for i, units in enumerate((8, 14, 17), 4):
        detail.append([f"OLD{i}", units, f"=B{i}*3"])
        detail.row_dimensions[i].height = 24
        entry = detail[f"B{i}"]
        entry.font = Font(name="Arial", bold=True, size=12)
        entry.border = Border(bottom=Side(style="thin"))
        entry.fill = PatternFill("solid", fgColor="A7CDF2")
        entry.number_format = "#,##0.00"
        entry.protection = Protection(locked=False)
        detail[f"C{i}"].protection = Protection(locked=True, hidden=True)
    detail.protection.sheet = True
    detail["A7"] = "Sign here"
    detail["C7"] = "=SUM(C4:C6)"
    detail.merge_cells("A7:B7")
    detail.row_dimensions[7].height = 32
    detail["E10"] = "Annex"
    detail["E10"].hyperlink = "#Cover!B1"
    detail.row_dimensions[10].hidden = True
    detail.print_area = ["A1:C7", "E10:F11"]
    detail.print_title_rows = "1:3"
    detail.add_table(Table(displayName="Stock", ref="A3:C6"))
    detail.conditional_formatting.add("B4:B6 E10:E11", FormulaRule(formula=["B4>$C$7"]))
    valid = DataValidation(type="decimal", operator="lessThan", formula1="$C$7")
    valid.add("B4:B6")
    detail.add_data_validation(valid)
    wb.defined_names.add(DefinedName("Units", attr_text="'North''23'!$B$4:$B$6"))
    detail.defined_names.add(DefinedName("LineTotal", attr_text="$C$7"))
    cover["B1"] = "='North''23'!$C$7"
    cover["C1"] = "=SUM('North''23'!$C$4:$C$6)"
    cover["D1"] = '=IF(B1>0,"North!B7",0)'
    cover["E1"] = "=SUM('North''23'!$B$4:$B$5)"
    trend = LineChart()
    trend.add_data(Reference(detail, min_col=3, min_row=4, max_row=6))
    trend.set_categories(Reference(detail, min_col=1, min_row=4, max_row=6))
    cover.add_chart(trend, "A3")
    fixed = BarChart()
    fixed.add_data(Reference(detail, min_col=2, min_row=4, max_row=5))
    cover.add_chart(fixed, "H3")
    wb.save("Stock.xlsx")

    # A real shared formula group has one expression and empty follower nodes.
    with ZipFile("Stock.xlsx") as original, ZipFile("SharedStock.xlsx", "w") as out:
        for part in original.namelist():
            data = original.read(part)
            if part == "xl/worksheets/sheet1.xml":
                root = xml.fromstring(data)
                for i in range(4, 7):
                    f = root.find(f".//{{*}}c[@r='C{i}']/{{*}}f")
                    f.set("t", "shared")
                    f.set("si", "3")
                    if i == 4:
                        f.set("ref", "C4:C6")
                    else:
                        f.text = None
                data = xml.tostring(root)
            out.writestr(part, data)
    return load_workbook("SharedStock.xlsx")


class BandsTest(TestCase):
    def test_resize_save_reopen_and_shrink(self):
        wb = shared_template()
        for old, values in [(3, [9, 11, 17, 19, 23, 29]), (6, [7, 13])]:
            ws = wb.active
            current = len(values)
            last, footer = 3 + current, 4 + current
            moved = 7 + current
            changes = expand_dynamic_band(ws, 4, old, current)
            self.assertEqual(changes["warnings"], [])
            caches = {}
            names = [f"N{i}" for i in range(current)]
            for i, units in enumerate(values, 4):
                if i >= 4 + old:
                    self.assertIsNone(ws[f"B{i}"].value, "new inputs must not repeat old amounts")
                ws[f"A{i}"] = names[i - 4]
                ws[f"B{i}"] = units
                caches[ws.title, f"C{i}"] = units * 3
            total = sum(values) * 3
            caches.update({(ws.title, f"C{footer}"): total, ("Cover", "B1"): total,
                           ("Cover", "C1"): total, ("Cover", "D1"): "North!B7",
                           ("Cover", "E1"): sum(values[:2])})
            path = Path(f"Stock{current}.xlsx")
            wb.save(path)
            self.assertEqual(finalize_xlsx_dual_cache(path, caches), [])
            wb = load_workbook(path)
            cached = load_workbook(path, data_only=True)
            for (title, coord), expected in caches.items():
                self.assertEqual(cached[title][coord].value, expected)
            ws = wb.active
            self.assertTrue(ws.protection.sheet)
            self.assertEqual(ws.max_row, moved)
            self.assertEqual(ws[f"E{moved}"].value, "Annex")
            self.assertEqual(ws[f"E{moved}"].hyperlink.ref, f"E{moved}")
            self.assertTrue(ws.row_dimensions[moved].hidden)
            self.assertEqual(ws.row_dimensions[footer].height, 32)
            self.assertEqual(ws[f"A{footer}"].value, "Sign here")
            self.assertEqual(set(map(str, ws.merged_cells)), {"A1:C1", f"A{footer}:B{footer}"})
            self.assertEqual(ws[f"C{footer}"].value, f"=SUM(C4:C{last})")
            self.assertEqual(ws.tables["Stock"].ref, f"A3:C{last}")
            self.assertEqual(ws.tables["Stock"].autoFilter.ref, f"A3:C{last}")
            self.assertEqual(ws.print_title_rows, "$1:$3")
            self.assertIn(f"$A$1:$C${footer}", ws.print_area)
            self.assertIn(f"$E${moved}:$F${moved+1}", ws.print_area)
            self.assertEqual(wb.defined_names["Units"].attr_text, f"'North''23'!$B$4:$B${last}")
            self.assertEqual(ws.defined_names["LineTotal"].attr_text, f"$C${footer}")
            self.assertEqual(wb["Cover"]["B1"].value, f"='North''23'!$C${footer}")
            self.assertEqual(wb["Cover"]["C1"].value, f"=SUM('North''23'!$C$4:$C${last})")
            self.assertEqual(wb["Cover"]["D1"].value, '=IF(B1>0,"North!B7",0)')
            self.assertEqual(wb["Cover"]["E1"].value, "=SUM('North''23'!$B$4:$B$5)")
            cf = next(iter(ws.conditional_formatting))
            self.assertEqual(str(cf.sqref), f"B4:B{last} E{moved}:E{moved+1}")
            self.assertEqual(ws.conditional_formatting[cf][0].formula, [f"B4>$C${footer}"])
            dv = ws.data_validations.dataValidation[0]
            self.assertEqual(str(dv.sqref), f"B4:B{last}")
            self.assertEqual(dv.formula1, f"$C${footer}")
            for row in range(4, last + 1):
                entry = ws[f"B{row}"]
                formula = ws[f"C{row}"]
                self.assertTrue(entry.font.bold)
                self.assertEqual(entry.fill.fgColor.rgb[-6:], "A7CDF2")
                self.assertEqual(entry.border.bottom.style, "thin")
                self.assertEqual(entry.number_format, "#,##0.00")
                self.assertEqual(ws.row_dimensions[row].height, 24)
                self.assertFalse(entry.protection.locked)
                self.assertEqual(formula.value, f"=B{row}*3")
                self.assertTrue(formula.protection.locked and formula.protection.hidden)
            trend, fixed = [chart.series[0] for chart in wb["Cover"]._charts]
            self.assertEqual(trend.cat.strRef.f, f"'North''23'!$A$4:$A${last}")
            self.assertEqual(trend.val.numRef.f, f"'North''23'!$C$4:$C${last}")
            self.assertEqual([p.v for p in trend.cat.strRef.strCache.pt], names)
            self.assertEqual([p.v for p in trend.val.numRef.numCache.pt], [v * 3 for v in values])
            self.assertEqual(fixed.val.numRef.f, "'North''23'!$B$4:$B$5")
            self.assertEqual([p.v for p in fixed.val.numRef.numCache.pt], values[:2])

    def test_array_anchor_copy_spill_and_formula_text(self):
        wb = Workbook()
        ws = wb.active
        for row in (4, 5, 6):
            ws[f"A{row}"] = row
            ws[f"B{row}"] = f"=SUM($A$4:A{row})"
            ws[f"D{row}"] = f"=@A{row}+G{row}#"
            ws[f"E{row}"] = f"=A{row}/SUM($A$4:$A$6)"
        ws["C4"] = ArrayFormula(ref="C4:C6", text="=A4:A6*2")
        ws["F7"] = ArrayFormula(ref="F7:F8", text="=A7:A8*2")
        self.assertEqual(expand_dynamic_band(ws, 4, 3, 5)["warnings"], [])
        self.assertEqual(ws["C4"].value.ref, "C4:C8")
        self.assertEqual(ws["C4"].value.text, "=A4:A8*2")
        self.assertEqual(ws["F9"].value.ref, "F9:F10")
        self.assertEqual(ws["F9"].value.text, "=A9:A10*2")
        self.assertIsNone(ws["C7"].value)
        self.assertEqual(ws["B6"].value, "=SUM($A$4:A6)")
        self.assertEqual(ws["B8"].value, "=SUM($A$4:A8)")
        self.assertEqual(ws["D8"].value, "=@A8+G8#")
        self.assertEqual(ws["E8"].value, "=A8/SUM($A$4:$A$8)")
        expand_dynamic_band(ws, 4, 5, 2)
        self.assertEqual(ws["C4"].value.ref, "C4:C5")
        self.assertEqual(ws["C4"].value.text, "=A4:A5*2")
        values = write_dual_formula(ws, "C4", ws["C4"].value.text, [Decimal("8"), Decimal("10")])
        wb.save("Array.xlsx")
        finalize_xlsx_dual_cache("Array.xlsx", values)
        reopened = load_workbook("Array.xlsx", data_only=True).active
        self.assertEqual([reopened["C4"].value, reopened["C5"].value], [8, 10])

    def test_single_row_and_sparse_chart_caches(self):
        wb = Workbook()
        ws = wb.active
        ws.append(["Key", "Qty"])
        ws.append(["001", 11])
        ws.append(["Total", "=SUM(B2:B2)"])
        ws.auto_filter.ref = "A1:B2"
        ws.auto_filter.add_sort_condition("B2:B2")
        ws.conditional_formatting.add("A2", FormulaRule(formula=["$B$3>0"]))
        for position in ("D5", "D20"):
            chart = LineChart()
            chart.add_data(Reference(ws, min_col=2, min_row=1, max_row=2), titles_from_data=True)
            chart.set_categories(Reference(ws, min_col=1, min_row=2, max_row=2))
            ws.add_chart(chart, position)
        original_title = ws._charts[0].series[0].tx.strRef.f
        expand_dynamic_band(ws, 2, 1, 4)
        self.assertEqual(ws.auto_filter.ref, "A1:B5")
        self.assertEqual(ws.auto_filter.sortState.sortCondition[0].ref, "B2:B5")
        self.assertEqual(str(next(iter(ws.conditional_formatting)).sqref), "A2:A5")
        self.assertEqual(ws["B6"].value, "=SUM(B2:B5)")
        self.assertEqual(ws._charts[0].anchor, "D8")
        ws["A5"], ws["B5"] = "004", 17
        wb.save("Single.xlsx")
        with ZipFile("Single.xlsx") as source:
            parts = {name: source.read(name) for name in source.namelist()}
        first, second = "xl/charts/chart1.xml", "xl/charts/chart2.xml"
        untouched = parts[second]
        self.assertEqual(refresh_chart_caches(parts, only={first}), [])
        self.assertEqual(untouched, parts[second])
        ser = xml.fromstring(parts[first]).find(".//{*}ser")
        self.assertEqual(ser.findtext("{*}tx/{*}strRef/{*}f"), original_title)
        self.assertEqual(ser.findtext("{*}cat/{*}strRef/{*}f"), "'Sheet'!$A$2:$A$5")
        self.assertEqual(ser.findtext("{*}val/{*}numRef/{*}f"), "'Sheet'!$B$2:$B$5")
        for key, expected in (("cat", ["001", "004"]), ("val", ["11", "17"])):
            series = ser.find("{*}" + key)
            self.assertEqual(series.find(".//{*}ptCount").get("val"), "4")
            points = series.findall(".//{*}pt")
            self.assertEqual([p.get("idx") for p in points], ["0", "3"])
            self.assertEqual([p.findtext("{*}v") for p in points], expected)

    def test_sparse_and_fixed_references(self):
        edit = BandShift("Sheet 1", 4, 10, 18)
        self.assertEqual(edit.ref("$D$13:$D$4"), "$D$21:$D$4")
        self.assertEqual(edit.ref("$4:$13"), "$4:$21")
        self.assertEqual(edit.ref("D4:D8"), "D4:D8")
        self.assertEqual(edit.formula("=SUM('[file.xlsx]Sheet 1'!D4:D13)", "Other"),
                         "=SUM('[file.xlsx]Sheet 1'!D4:D13)")
        self.assertEqual(edit.formula("=SUM('Sheet 1'!A4:'Sheet 1'!A13)", "Other"),
                         "=SUM('Sheet 1'!A4:'Sheet 1'!A21)")
        self.assertEqual(edit.formula("=Other!A14+Sheet2!D14+A14", "Sheet 1"),
                         "=Other!A14+Sheet2!D14+A22")
        shrinking = BandShift("Sheet 1", 4, 18, 5)
        self.assertIsNone(shrinking.ref("D12:D19"))
        self.assertEqual(shrinking.ref("D6:D19"), "D6:D8")
        self.assertEqual(shrinking.ref("A15:B24"), "A9:B11")
        self.assertEqual(shrinking.formula("=D19", "Sheet 1"), "=#REF!")
        self.assertTrue(shrinking.warnings)
        self.assertEqual(refresh_chart_caches({}, only=set()), [])


if __name__ == "__main__":
    main()
