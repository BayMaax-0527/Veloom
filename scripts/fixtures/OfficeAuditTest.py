"""Exercise native final-file checks with independently authored workbook fixtures."""
import json
import unittest
from datetime import datetime
from pathlib import Path
from zipfile import ZipFile

import xlsxwriter
from lxml import etree as xml
from openpyxl import Workbook
from openpyxl.worksheet.formula import ArrayFormula

from VeloomOffice.Anatomy import inspect_xlsx_anatomy
from VeloomOffice.Audit import audit_xlsx_completeness


def write_formulas(path, *, last=42, replace=False):
    with xlsxwriter.Workbook(path) as book:
        sheet = book.add_worksheet("Facts")
        sheet.write_column("A1", [10, 50, last])
        sheet.write_formula("B2", "=SUM(A1:A3)", None, 102)
        if replace:
            sheet.write_number("C2", 60)
        else:
            sheet.write_formula("C2", "=SUM(A1:A2)", None, 60)
        other = book.add_worksheet("Hidden")
        other.hide()
        other.write_formula("A1", "=Facts!B2*2", None, 204)


def rewrite(path, output, part, edit):
    with ZipFile(path) as source, ZipFile(output, "w") as target:
        for item in source.infolist():
            raw = source.read(item)
            if item.filename == part:
                root = xml.fromstring(raw)
                edit(root)
                raw = xml.tostring(root)
            target.writestr(item, raw)


def write_series(path, n, *, fixed=5, end=None, include=True, unit="万元", protected=True):
    with xlsxwriter.Workbook(path) as book:
        sheet = book.add_worksheet("Source Data")
        columns = ["Key", f"Amount（{unit}）", "Empty", "Double"]
        sheet.add_table(0, 0, n, 3, {"name": "Items", "columns": [{"header": h} for h in columns]})
        if protected:
            sheet.protect()
        unlocked = book.add_format({"locked": False})
        for i in range(n):
            sheet.write(i + 1, 0, f"key{i}")
            sheet.write(i + 1, 1, 5 + i, unlocked)
            sheet.write_formula(i + 1, 3, f"=B{i+2}*2", None, 2 * (5 + i))
        sheet.write_formula(n + 1, 3, f"=SUM(D2:D{n+1})", None, n * (n + 9))
        overview = book.add_worksheet("Overview")
        overview.write_formula("A1", f"='Source Data'!D{n+2}", None, n * (n + 9))
        if not include:
            return
        for index, (start, stop, col) in enumerate([(1, end or n, 1), (1, fixed, 1), (n-11, n, 1), (1, 5, 2)]):
            chart = book.add_chart({"type": "line"})
            chart.add_series(dict(categories=["Source Data", start, 0, stop, 0],
                                  values=["Source Data", start, col, stop, col]))
            overview.insert_chart(index * 20 + 3, 0, chart)


def codes(report, category="issues"):
    return [x["code"] for x in report[category]]


class OfficeAuditTest(unittest.TestCase):
    def test_same_cache_different_references_and_source_change(self):
        write_formulas("Reference.xlsx")
        census = inspect_xlsx_anatomy("Reference.xlsx")
        Path("Census.json").write_text(json.dumps(census), encoding="utf-8")
        clean = audit_xlsx_completeness("Reference.xlsx", "Census.json")
        self.assertFalse(clean["issues"] + clean["unclaimed"] + clean["unverified"])
        self.assertEqual(clean["coverage"]["formulas"]["covered"], 3)

        def forge(root):
            root.find(".//{*}c[@r='C2']/{*}v").text = "102"
        rewrite("Reference.xlsx", "Forged.xlsx", "xl/worksheets/sheet1.xml", forge)
        forged = audit_xlsx_completeness("Forged.xlsx")
        self.assertEqual([(x["cell"], x["code"], x["expected"], x["actual"]) for x in forged["issues"]],
                         [("C2", "cache_mismatch", "60", "102")])
        def different_rule(root):
            root.find(".//{*}c[@r='B2']/{*}f").text = "SUM(A1:A2)"
            root.find(".//{*}c[@r='B2']/{*}v").text = "60"
        rewrite("Reference.xlsx", "Altered.xlsx", "xl/worksheets/sheet1.xml", different_rule)
        altered = audit_xlsx_completeness("Altered.xlsx", census)
        self.assertIn(("B2", "formula_rule"), [(x["cell"], x["code"]) for x in altered["issues"]])
        write_formulas("Stale.xlsx", last=52)
        stale = audit_xlsx_completeness("Stale.xlsx")
        self.assertEqual([(x["sheet"], x["cell"], x["expected"]) for x in stale["issues"]],
                         [("Facts", "B2", "112"), ("Hidden", "A1", "224")])
        write_formulas("Constant.xlsx", replace=True)
        result = audit_xlsx_completeness("Constant.xlsx", census)
        self.assertEqual([x["cell"] for x in result["unclaimed"] if x["kind"] == "formulas"], ["C2"])

    def test_types_errors_and_unknowns_are_separate(self):
        with xlsxwriter.Workbook("Types.xlsx") as book:
            sheet = book.add_worksheet("Types")
            sheet.write_formula("A1", '=IF(TRUE,"ok","bad")', None, "ok")
            sheet.write_formula("A2", "=1=1", None, True)
            sheet.write_formula("A3", "=1=1", None, 1)
            sheet.write_formula("A4", "=DATE(2025,1,1)", None, 45658)
            sheet.write_formula("A5", "=NA()", None, "#N/A")
            sheet.write_formula("A6", "=1/0", None, "#DIV/0!")
            sheet.write_formula("A7", "=Missing!A1", None, "#N/A")
            sheet.write_formula("A8", "=INDIRECT(A1)", None, 1)
            sheet.write_formula("A9", "=#REF!", None, "#REF!")
            sheet.write_formula("A10", "=IF(A2,NA(),0)", None, "#N/A")
            sheet.write_formula("B1", "=B2", None, 1)
            sheet.write_formula("B2", "=B1", None, 1)
            sheet.write_formula("B3", '=ROUND(1.005,2)', None, 1.01)
            sheet.write_formula("B4", '=""', None, "")
        # XlsxWriter writes an untyped empty <v/>. The empty string cache
        # must explicitly set t="str" to distinguish it from a missing number.
        self.assertEqual(audit_xlsx_completeness("Types.xlsx")["sheets"][0]["missing_cache"], 1)

        def type_text(root):
            root.find(".//{*}c[@r='B4']").set("t", "str")
        rewrite("Types.xlsx", "Typed.xlsx", "xl/worksheets/sheet1.xml", type_text)
        baseline = inspect_xlsx_anatomy("Typed.xlsx")
        result = audit_xlsx_completeness("Typed.xlsx", baseline)
        json.dumps(result)
        self.assertEqual([x["cell"] for x in result["issues"] if x["code"] == "cache_mismatch"], ["A3"])
        self.assertEqual([x["cell"] for x in result["issues"] if x["code"] == "cell_error"], ["A6", "A7", "A9"])
        self.assertIn("broken_link", codes(result))
        self.assertEqual({x["cell"] for x in result["unverified"]}, {"A7", "A8", "B1", "B2"})
        self.assertEqual(result["sheets"][0]["intentional_errors"], [{"cell": "A5", "value": "#N/A"},
                                                                       {"cell": "A10", "value": "#N/A"}])
        self.assertEqual(result["sheets"][0]["missing_cache"], 0)
        baseline["sheets"][0]["allowed_errors"] = [{"cell": "A7", "value": "#N/A"}]
        result = audit_xlsx_completeness("Typed.xlsx", baseline)
        self.assertEqual([x["cell"] for x in result["issues"] if x["code"] == "cell_error"], ["A6", "A9"])

    def test_missing_caches_and_spills(self):
        wb = Workbook()
        sheet = wb.active
        sheet["A1"] = "=1+2"
        sheet["A2"] = ArrayFormula(ref="A2:A3", text="=_xlfn.UNIQUE(B1:B2)")
        sheet["B1"], sheet["B2"] = 1, 2
        wb.save("Uncached.xlsx")
        result = audit_xlsx_completeness("Uncached.xlsx")
        self.assertEqual(result["sheets"][0]["missing_cache"], 2)
        self.assertEqual([x["missing"] for x in result["issues"] if x["code"] == "array_cache_missing"], ["A3"])
        self.assertIn("array_formula", codes(result, "unverified"))

    def test_series_scope_caches_and_structural_coverage(self):
        write_series("Base.xlsx", 14)
        census = inspect_xlsx_anatomy("Base.xlsx")
        charts = census["sheets"][1]["charts"]
        charts[1]["series"][0]["scope"] = "fixed"
        charts[2]["series"][0]["scope"] = "rolling"
        write_series("Expanded.xlsx", 18)
        correct = audit_xlsx_completeness("Expanded.xlsx", census)
        self.assertFalse(correct["issues"] + correct["unclaimed"] + correct["unverified"])
        self.assertEqual(correct["coverage"]["series"]["covered"], 4)
        self.assertEqual(correct["coverage"]["formulas"], dict(expected=16, required=20, actual=20, covered=20))
        self.assertEqual([s["values"]["length"] for s in correct["sheets"][1]["series"]], [18, 5, 12, 5])
        self.assertEqual(correct["sheets"][0]["unlocked_cells"], 18)
        write_series("Short.xlsx", 18, end=14)
        short = audit_xlsx_completeness("Short.xlsx", census)
        self.assertEqual(codes(short), ["chart_reference", "chart_reference"])
        self.assertEqual(short["issues"][1]["expected"], "'Source Data'!B2:B19")
        unscoped = audit_xlsx_completeness("Short.xlsx")
        self.assertFalse(unscoped["issues"])
        self.assertIn("chart_scope", codes(unscoped, "unverified"))

        def wrong_cache(root):
            root.find(".//{*}numCache/{*}pt/{*}v").text = "900"
            cache = root.find(".//{*}strCache")
            cache.remove(cache.find("{*}pt[@idx='3']"))
        rewrite("Expanded.xlsx", "WrongCache.xlsx", "xl/charts/chart1.xml", wrong_cache)
        result = audit_xlsx_completeness("WrongCache.xlsx", census)
        self.assertEqual({(x["code"], x["source"]) for x in result["issues"]},
                         {("chart_cache_value", "B2"), ("chart_cache_missing_point", "A5")})
        write_series("Overgrown.xlsx", 18, fixed=18)
        wrong_fixed = audit_xlsx_completeness("Overgrown.xlsx", census)
        self.assertEqual([x["expected"] for x in wrong_fixed["issues"]],
                         ["'Source Data'!A2:A6", "'Source Data'!B2:B6"])
        write_series("Incomplete.xlsx", 12, include=False, unit="元", protected=False)
        reduced = audit_xlsx_completeness("Incomplete.xlsx", census)
        self.assertIn("sheet_protection", codes(reduced))
        self.assertIn("metric_unit", codes(reduced))
        self.assertEqual([i["series"] for i in reduced["unclaimed"] if i["kind"] == "series"], [1, 1, 1, 1])
        self.assertEqual(reduced["coverage"]["formulas"]["covered"], 14)

    def test_missing_blocks_and_protection_really_changed(self):
        for full in (True, False):
            with xlsxwriter.Workbook("Full.xlsx" if full else "Partial.xlsx") as book:
                sheet = book.add_worksheet("Protected")
                sheet.protect()
                sheet.write_row("A1", ["Name", "Gross"])
                sheet.write("A2", "A")
                sheet.write("B2", 500, None if full else book.add_format({"locked": False}))
                if full:
                    sheet.write_row("A6", ["Name", "Net"])
                    sheet.write_row("A7", ["A", 320])
                    book.add_worksheet("Notes").write("A1", "Notes")
        report = audit_xlsx_completeness("Partial.xlsx", inspect_xlsx_anatomy("Full.xlsx"))
        self.assertIn("locked_ranges", codes(report))
        self.assertIn(("Protected", "A6:B7"), [(x["sheet"], x["range"]) for x in report["unclaimed"]
                                              if x["kind"] == "blocks"])
        self.assertEqual([x["sheet"] for x in report["unclaimed"] if x["kind"] == "sheets"], ["Notes"])

    def test_display_uses_native_number_formats_and_geometry(self):
        with xlsxwriter.Workbook("Widths.xlsx") as book:
            sheet = book.add_worksheet()
            sheet.set_column("A:F", 4)
            sheet.set_column("E:E", 3, None, {"hidden": True})
            money = book.add_format({"num_format": '#,##0.00"元"'})
            percent = book.add_format({"num_format": "0.00%"})
            date = book.add_format({"num_format": "yyyy-mm-dd"})
            shrink = book.add_format({"num_format": '#,##0.00', "shrink": True})
            sheet.write_number("A1", 1234567.89, money)
            sheet.write_number("B1", 1.234, percent)
            sheet.write_datetime("C1", datetime(2025, 1, 1), date)
            sheet.write_number("D1", 1234567.89, shrink)
            sheet.write_number("E1", 1234567.89, money)
            sheet.merge_range("A2:F2", 1234567.89, money)
            sheet.write_number("A3", 1000)
        report = audit_xlsx_completeness("Widths.xlsx")
        self.assertEqual([(x["cell"], x["formatted"]) for x in report["warnings"]],
                         [("A1", "1,234,567.89元"), ("B1", "123.40%"), ("C1", "2025-01-01")])


if __name__ == "__main__":
    unittest.main()
