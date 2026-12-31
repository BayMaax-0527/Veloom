"""Independent delivery failures, overlaid on small native Office fixtures."""
from decimal import Decimal
from pathlib import Path
from unittest import TestCase, main
from zipfile import ZipFile

import xlsxwriter
from lxml import etree as xml
from openpyxl import Workbook, load_workbook
from openpyxl.chart import LineChart, Reference
from openpyxl.worksheet.table import Table, TableColumn

from OfficeAuditTest import rewrite
from OfficePivotTest import fixture, RECORDS, SLICER
from VeloomOffice.Anatomy import inspect_xlsx_anatomy
from VeloomOffice.Audit import audit_xlsx_completeness
from VeloomOffice.AuditFormula import Calculation
from VeloomOffice.Bands import expand_dynamic_band
from VeloomOffice.Formula import write_dual_formula, finalize_xlsx_dual_cache
from VeloomOffice.Pivot import swap_pivot_or_dashboard_source
from VeloomOffice.WorkbookXml import WorkbookXml

SHEET = "xl/worksheets/sheet1.xml"
CHART = "xl/charts/chart1.xml"


def _report(path, *args, **kwargs):
    report = audit_xlsx_completeness(path, *args, **kwargs)
    return {k: [item["code"] for item in report[k]] for k in ("issues", "warnings", "unverified")}


def _sales(path, count, offset=0, footer=False, end=None, stale_col=False):
    with xlsxwriter.Workbook(path) as book:
        ws = book.add_worksheet("Sales")
        x = 3 if offset else 1
        y = x + 1
        cost = "D" if x == 3 else "B"
        label = "E" if x == 3 else "C"
        ws.write_row(offset, 0, ["ID"] + (["Period", "Branch"] if offset else [])
                     + ["Gross", "Net (USD)" if offset else "Net"])
        for i in range(1, count + 1):
            r = offset + i
            ws.write(r, 0, f"R{i}")
            if offset:
                ws.write_row(r, 1, [i, i + 1])
            ws.write(r, x, i + 1)
            ws.write_formula(r, y, f"={cost}{r+1}-1", None, i)
        if footer:
            ws.write(r + 1, 0, "Summary")
            ws.write_formula(r + 1, y, f"=SUM({label}{offset+2}:{label}{r+1})", None, count*(count+1)//2)
        chart = book.add_chart({"type": "line"})
        first, last = offset + 1, offset + (end or count)
        col = 2 if stale_col else y
        chart.add_series(dict(categories=["Sales", first, 0, last, 0], values=["Sales", first, col, last, col]))
        ws.insert_chart("H1", chart)


class ExcelDelivery(TestCase):
    def test_reorder_and_subtotal_without_masking_omitted_rows(self):
        _sales("Original.xlsx", 10)
        census = inspect_xlsx_anatomy("Original.xlsx")
        from copy import deepcopy
        untouched = deepcopy(census)
        for n in (5, 18):
            _sales("Reflow.xlsx", n, offset=2, footer=True)
            result = audit_xlsx_completeness("Reflow.xlsx", census)
            self.assertEqual(result["issues"] + result["unclaimed"], [])
            self.assertEqual(result["coverage"]["formulas"]["covered"], n)
            _sales("Omitted.xlsx", n, offset=2, footer=True, end=n-1)
            self.assertEqual(_report("Omitted.xlsx", census)["issues"].count("chart_reference"), 2)
            _sales("OldColumn.xlsx", n, offset=2, footer=True, stale_col=True)
            self.assertIn("chart_reference", _report("OldColumn.xlsx", census)["issues"])
        self.assertEqual(census, untouched)

    def test_old_caption_cannot_claim_new_detail_at_same_anchor(self):
        def ledger(path, compact, *, shorten=False, static_total=False):
            with xlsxwriter.Workbook(path) as book:
                sheet = book.add_worksheet("Ledger")
                row, col = (0, 1) if compact else (3, 0)
                count = 4 if compact else 3
                if not compact:
                    sheet.write("A1", "Regional ledger")
                    sheet.write("A2", "Sep")
                else:
                    sheet.write("A1", "Period")
                sheet.write_row(row, col, ["Area", "In", "Out", "Closing"])
                cash, spent, net = ("C", "D", "E") if compact else ("B", "C", "D")
                for i in range(1, count + 1):
                    r = row + i
                    if compact:
                        sheet.write(r, 0, "Oct")
                    sheet.write_row(r, col, [f"Location {i}", i+5, i])
                    sheet.write_formula(r, col + 3, f"={cash}{r+1}-{spent}{r+1}", None, 5)
                sheet.write(r+1, col, "Total")
                for x, label, total in zip(range(col+1, col+4), (cash, spent, net),
                        (count*5 + count*(count+1)//2, count*(count+1)//2, count*5)):
                    if static_total and label == net:
                        sheet.write_number(r+1, x, total)
                    else:
                        sheet.write_formula(r+1, x, f"=SUM({label}{row+2}:{label}{r+1})", None, total)
                chart = book.add_chart({"type": "column"})
                chart.add_series(dict(categories=["Ledger", row+1, col, r-int(shorten), col],
                                      values=["Ledger", row+1, col+3, r-int(shorten), col+3]))
                sheet.insert_chart("G1", chart)
        ledger("Prior.xlsx", False)
        base = inspect_xlsx_anatomy("Prior.xlsx")
        ledger("Now.xlsx", True)
        current = audit_xlsx_completeness("Now.xlsx", base)
        self.assertEqual(current["issues"], [])
        self.assertEqual(current["coverage"]["formulas"]["covered"], 7)
        self.assertFalse([e for e in current["unclaimed"] if e["kind"] == "formulas"])
        ledger("Truncated.xlsx", True, shorten=True)
        self.assertEqual(_report("Truncated.xlsx", base)["issues"].count("chart_reference"), 2)
        ledger("Constant.xlsx", True, static_total=True)
        result = audit_xlsx_completeness("Constant.xlsx", base)
        self.assertEqual([e["cell"] for e in result["unclaimed"] if e["kind"]=="formulas"], ["E6"])

    def test_spill_collision_before_edits_and_replacement(self):
        book = Workbook()
        s = book.active
        s["A1"], s["A2"], s["C2"] = 5, 6, "=A2+1"
        for other in ("=A2+1", "Entered", 0, False):
            s["C2"] = other
            with self.assertRaisesRegex(ValueError, "C2"):
                write_dual_formula(s, "C1", "=UNIQUE(A1:A2)", [5, 6], "0.00")
            self.assertEqual((s["C1"].value, s["C1"].number_format, s["C2"].value), (None, "General", other))
        s["C2"] = None
        values = write_dual_formula(s, "C1", "=UNIQUE(A1:A2)", [5, 6])
        values.update(write_dual_formula(s, "C1", "=UNIQUE(A1:A1)", [5]))
        book.save("Spill.xlsx")
        finalize_xlsx_dual_cache("Spill.xlsx", values)
        read = load_workbook("Spill.xlsx", data_only=True).active
        self.assertEqual((read["C1"].value, read["C2"].value), (5, None))

    def test_formula_chain_recalculate_and_recheck(self):
        with xlsxwriter.Workbook("Input.xlsx") as book:
            data = book.add_worksheet("Inputs")
            data.write_row("A1", [120, 12, "West"])
            data.write_formula("D1", "=A1-B1", None, 108)
            data.write_formula("E1", "=B1*2", None, 24)
            summary = book.add_worksheet("Total")
            summary.write_formula("A1", '=SUMIFS(Inputs!D1:D1,Inputs!C1:C1,"West")', None, 108)
            summary.write_formula("B1", "=A1+1", None, 109)
            chart = book.add_chart({"type": "column"})
            chart.add_series({"values": "=Total!$B$1"})
            summary.insert_chart("A4", chart)
        result = swap_pivot_or_dashboard_source("Input.xlsx", "Output.xlsx", {"Inputs": {"A1": 130}})
        self.assertEqual(result["recalculate"], {"Inputs": ["D1"], "Total": ["A1", "B1"]})
        self.assertTrue(result["warnings"])
        self.assertEqual(result["pending_charts"], [CHART])
        self.assertEqual(_report("Output.xlsx")["issues"].count("cache_mismatch"), 3)
        finalize_xlsx_dual_cache("Output.xlsx", {("Inputs", "D1"): 118, ("Total", "A1"): 118, ("Total", "B1"): 119})
        self.assertFalse(_report("Output.xlsx", require_full_calc=True)["issues"])
        with ZipFile("Output.xlsx") as z:
            self.assertEqual(xml.fromstring(z.read(CHART)).findtext(".//{*}val//{*}pt/{*}v"), "119")

    def test_visible_subtotal_uses_function_number(self):
        for code, expected in ((9, 35), (109, 15), (102, 1), (None, 35)):
            book = Workbook()
            sheet = book.active
            for row in [("Team", "Amount"), ("A", 10), ("B", 20),
                        ("Total", f"=SUBTOTAL({code},Ledger[Amount])" if code else "=SUM(Ledger[Amount])")]:
                sheet.append(row)
            sheet.row_dimensions[3].hidden = True
            t = Table(displayName="Ledger", ref="A1:B4", totalsRowCount=1)
            t.tableColumns = [TableColumn(id=1, name="Team", totalsRowLabel="Total"),
                              TableColumn(id=2, name="Amount", totalsRowFunction="sum")]
            sheet.add_table(t)
            book.save("Totals.xlsx")
            swap_pivot_or_dashboard_source("Totals.xlsx", "Visible.xlsx", {"Sheet": {"B2": 15}})
            self.assertEqual(load_workbook("Visible.xlsx", data_only=True).active["B4"].value, expected)

    def test_chart_caches_follow_native_drawing_relationships(self):
        _sales("Raw.xlsx", 3)
        for part in ("xl/drawings/charts/chart1.xml", "xl/visuals/amount.xml"):
            with ZipFile("Raw.xlsx") as src, ZipFile("Moved.xlsx", "w") as out:
                for info in src.infolist():
                    name = info.filename
                    data = src.read(info)
                    if name == CHART:
                        node = xml.fromstring(data)
                        node.find(".//{*}numCache/{*}pt/{*}v").text = "999"
                        node.find(".//{*}strCache/{*}pt/{*}v").text = "Old key"
                        data = xml.tostring(node)
                        name = part
                    elif name == "xl/drawings/_rels/drawing1.xml.rels":
                        node = xml.fromstring(data)
                        next(r for r in node if r.get("Type").endswith("/chart")).set("Target", "/" + part)
                        data = xml.tostring(node)
                    elif name == "[Content_Types].xml":
                        data = data.replace(CHART.encode(), part.encode())
                    out.writestr(name, data)
            self.assertEqual(_report("Moved.xlsx")["issues"].count("chart_cache_value"), 2)
            self.assertEqual(finalize_xlsx_dual_cache("Moved.xlsx", {}), [])
            self.assertFalse(_report("Moved.xlsx")["issues"])
            with ZipFile("Moved.xlsx") as archive:
                self.assertNotIn(CHART, archive.namelist())
                chart = xml.fromstring(archive.read(part))
                self.assertEqual(chart.findtext(".//{*}numCache/{*}pt/{*}v"), "1")
                self.assertEqual(chart.findtext(".//{*}strCache/{*}pt/{*}v"), "R1")

    def test_named_series_scope_and_global_fallback(self):
        for local in (True, False):
            with xlsxwriter.Workbook("Names.xlsx") as book:
                sheet = book.add_worksheet("Current")
                book.add_worksheet("Second")
                sheet.write_column("B1", [108, 33])
                sheet.write_column("C1", [120, 40])
                book.define_name("Current!Amount" if local else "Amount", "=Current!$B$1:$B$2")
                book.define_name("Second!Amount", "=Current!$C$1:$C$2")
                chart = book.add_chart({"type": "line"})
                chart.add_series({"values": "=Current!$B$1:$B$2"})
                sheet.insert_chart("F1", chart)
            def named(root):
                root.find(".//{*}val//{*}f").text = "'Current'!Amount"
            rewrite("Names.xlsx", "Named.xlsx", CHART, named)
            result = swap_pivot_or_dashboard_source("Named.xlsx", "NamedUpdated.xlsx", {"Current": {"B1": 112}})
            self.assertEqual(result["charts"], [CHART])
            finalize_xlsx_dual_cache("NamedUpdated.xlsx", {})
            with ZipFile("NamedUpdated.xlsx") as z:
                self.assertEqual(xml.fromstring(z.read(CHART)).findtext(".//{*}val//{*}pt/{*}v"), "112")
            report = _report("NamedUpdated.xlsx")
            self.assertFalse(report["issues"])
            self.assertNotIn("chart_reference", report["unverified"])

    def test_rolling_and_fixed_series(self):
        for scope in ("rolling", "fixed", "full"):
            book = Workbook()
            sheet = book.active
            for r in range(4, 22):
                sheet.cell(r, 1).value = r
                sheet.cell(r, 2).value = r + 1
            chart = LineChart()
            chart.add_data(Reference(sheet, min_row=10, max_row=21, min_col=2))
            chart.set_categories(Reference(sheet, min_row=10, max_row=21, min_col=1))
            sheet.add_chart(chart, "E2")
            book.save("Window.xlsx")
            series = chart.series[0]
            scopes = {series.val.numRef.f: scope}
            expand_dynamic_band(sheet, 4, 18, 21, series_scopes=scopes)
            start, stop = {"full": (4, 24), "rolling": (13, 24), "fixed": (10, 21)}[scope]
            self.assertEqual(series.val.numRef.f, f"'Sheet'!$B${start}:$B${stop}")
            self.assertTrue(series.cat.numRef.f.endswith(f"$A${start}:$A${stop}"))
            swap_pivot_or_dashboard_source("Window.xlsx", "Resized.xlsx",
                {"Sheet": {"range": "A4:B21", "rows": [[i, i+1] for i in range(21)]}}, series_scopes=scopes)
            with ZipFile("Resized.xlsx") as z:
                self.assertEqual(xml.fromstring(z.read(CHART)).findtext(".//{*}val//{*}f"), series.val.numRef.f)
            if scope == "rolling":
                expand_dynamic_band(sheet, 4, 21, 5, series_scopes={series.val.numRef.f: scope})
                self.assertEqual(series.val.numRef.f, "'Sheet'!$B$4:$B$8")
                self.assertEqual(series.cat.numRef.f, "'Sheet'!$A$4:$A$8")

    def test_series_scope_on_a_full_sheet_does_not_chart_the_header(self):
        with xlsxwriter.Workbook("Headed.xlsx") as book:
            sheet = book.add_worksheet("Data")
            for i, row in enumerate([["Dept", "Amount"], ["A", 3], ["B", 4]]):
                sheet.write_row(i, 0, row)
            chart = book.add_chart({"type": "line"})
            chart.add_series({"name": "=Data!$B$1", "categories": "=Data!$A$2:$A$3",
                              "values": "=Data!$B$2:$B$3"})
            sheet.insert_chart("D1", chart)
        for scope, count in [("full", 3), ("rolling", 1)]:
            rows = [["Dept", "Amount"]] + [[label, n * 10] for n, label in enumerate("ABC"[:count], 1)]
            result = swap_pivot_or_dashboard_source("Headed.xlsx", "Out.xlsx", {"Data": rows},
                                                     series_scopes={"Data!$B$2:$B$3": scope})
            with ZipFile("Out.xlsx") as z:
                series = xml.fromstring(z.read(CHART)).find(".//{*}ser")
                self.assertEqual(series.findtext("{*}tx//{*}f"), "Data!$B$1")
                for role, column in [("cat", "A"), ("val", "B")]:
                    self.assertEqual(series.findtext(f"{{*}}{role}//{{*}}f"),
                                     f"Data!${column}$2:${column}${count + 1}")
                    self.assertEqual(len(series.findall(f"{{*}}{role}//{{*}}pt")), count)
            self.assertEqual(result["warnings"], [])

    def test_cached_and_visible_pivot_are_verified_separately(self):
        fixture(Path("Template.xlsx"))
        swap_pivot_or_dashboard_source("Template.xlsx", "Current.xlsx",
            {"Journal": {"range": "C4:D5", "rows": [["New", 15], ["Kept", 12]]}})
        census = inspect_xlsx_anatomy("Current.xlsx")
        self.assertFalse(_report("Current.xlsx", census)["issues"])
        def change_source(root):
            root.find(".//{*}c[@r='D4']/{*}v").text = "22"
        rewrite("Current.xlsx", "Changed.xlsx", SHEET, change_source)
        stale = audit_xlsx_completeness("Changed.xlsx", census)
        self.assertEqual(stale["coverage"]["pivots"]["covered"], 1)
        self.assertIn(("pivot_cache_value", "D4"), [(x["code"], x.get("cell")) for x in stale["issues"]])
        self.assertIn(("pivot_visible_value", "34"), [(x["code"], x.get("expected")) for x in stale["issues"]])
        def change_visible(root):
            root.find(".//{*}c[@r='B6']/{*}v").text = "900"
        rewrite("Current.xlsx", "Visible.xlsx", "xl/worksheets/sheet2.xml", change_visible)
        changed = _report("Visible.xlsx", census)
        self.assertIn("pivot_visible_value", changed["issues"])
        self.assertNotIn("pivot_cache_value", changed["issues"])
        def change_cache(root):
            root.find("{*}r/{*}n").set("v", "120")
        rewrite("Current.xlsx", "Cache.xlsx", RECORDS, change_cache)
        changed = _report("Cache.xlsx", census)
        self.assertIn("pivot_cache_value", changed["issues"])
        self.assertNotIn("pivot_visible_value", changed["issues"])

    def test_slicer_cache_is_not_proved_by_binding_alone(self):
        fixture(Path("Departments.xlsx"))
        swap_pivot_or_dashboard_source("Departments.xlsx", "Dashboard.xlsx",
            {"Journal": {"range": "C4:D5", "rows": [["Entered", 20], ["Kept", 5]]}})
        before = inspect_xlsx_anatomy("Dashboard.xlsx")
        def omit(root):
            nodes = root.find(".//{*}items")
            nodes.remove(nodes[-1])
            nodes.set("count", str(len(nodes)))
        rewrite("Dashboard.xlsx", "Lost.xlsx", SLICER, omit)
        result = _report("Lost.xlsx", before)
        self.assertIn("slicer_items", result["issues"])
        self.assertIn("slicer_interaction", result["unverified"])

    def test_protection_and_explicit_delivery_calc(self):
        book = Workbook()
        sheet = book.active
        sheet.protection.sheet = True
        sheet["A1"] = "=1+1"
        book.save("Lock.xlsx")
        finalize_xlsx_dual_cache("Lock.xlsx", {("Sheet","A1"): 2})
        base = inspect_xlsx_anatomy("Lock.xlsx")
        def change(root):
            lock = root.find("{*}sheetProtection")
            lock.set("selectUnlockedCells", "1")
            lock.set("deleteRows", "0")
        rewrite("Lock.xlsx", "Permissions.xlsx", SHEET, change)
        self.assertEqual(_report("Permissions.xlsx", base)["issues"].count("sheet_permission"), 2)
        def defaults(root):
            lock = root.find("{*}sheetProtection")
            lock.attrib.pop("selectUnlockedCells")
            lock.attrib.pop("deleteRows")
            lock.set("password", "D9BB")
        rewrite("Lock.xlsx", "Defaults.xlsx", SHEET, defaults)
        self.assertFalse(_report("Defaults.xlsx", base)["issues"])
        def no_recalc(root):
            root.find("{*}calcPr").set("fullCalcOnLoad", "0")
        rewrite("Lock.xlsx", "Manual.xlsx", "xl/workbook.xml", no_recalc)
        self.assertNotIn("full_calc_on_load", _report("Manual.xlsx")["issues"])
        self.assertIn("full_calc_on_load", _report("Manual.xlsx", require_full_calc=True)["issues"])

    def test_running_sum_visits_each_input_once(self):
        class Count(Calculation):
            reads = 0
            def result(self, sheet, key):
                self.reads += key[1] == 1
                return super().result(sheet, key)
        wb = Workbook()
        wb.save("Cumulative.xlsx")
        with ZipFile("Cumulative.xlsx") as archive:
            calc = Count(WorkbookXml(archive))
            for i in range(1, 801):
                calc.values["Sheet"][i, 1] = Decimal(i)
                calc.formulas["Sheet"][i, 2] = f"=SUM($A$1:A{i})"
            for i in range(1, 801):
                self.assertEqual(calc.result("Sheet", (i, 2)), i*(i+1)//2)
            self.assertEqual(calc.reads, 800)
            calc.formulas["Sheet"][801, 2] = "=SUM(A1:A4)"
            self.assertEqual(calc.result("Sheet", (801, 2)), 10)

    def test_sparse_criteria_use_actual_rows_and_leave_blank_sensitive_ranges_unverified(self):
        with xlsxwriter.Workbook("Sparse.xlsx") as book:
            facts = book.add_worksheet("Line items")
            facts.write_row("A1", ["Month", "Unit", "Amount"])
            for row, month, value in ((2, "Oct", 8), (99, "Nov", 9), (32770, "Oct", 12)):
                facts.write_row(row - 1, 0, [month, "South", value])
            result = book.add_worksheet("Rollup")
            result.write("A1", "Oct")
            result.write("B1", "South")
            result.write_formula("C1", "=COUNTIFS('Line items'!$A:$A,A1,'Line items'!$B:$B,B1)", None, 2)
            result.write_formula("C2", "=SUMIFS('Line items'!$C:$C,'Line items'!$A:$A,A1,'Line items'!$B:$B,B1)", None, 8)
            result.write_formula("C3", "=COUNTIF('Line items'!$A:$A,\"\")", None, 1048572)
            result.write_formula("C4", "=COUNTIF('Line items'!$A:$A,0)", None, 0)
        report = audit_xlsx_completeness("Sparse.xlsx")
        self.assertEqual([(i["cell"], i["expected"]) for i in report["issues"]], [("C2", "20")])
        self.assertEqual([e["cell"] for e in report["unverified"]], ["C3", "C4"])
        self.assertEqual(report["sheets"][1]["matched"], 1)

    def test_conditional_aggregates_with_deleted_inputs(self):
        with xlsxwriter.Workbook("Periods.xlsx") as book:
            sheet = book.add_worksheet("Time")
            sheet.write_column("A1", ["A", "B", "A", "C"])
            sheet.write_column("B1", [10, 20, 35, 100])
            sheet.write_column("C1", ["X", "return", "X", "return duplicate"])
            sheet.write_formula("D1", '=COUNTIF(C1:C4,"*duplicate*")', None, 1)
            sheet.write_formula("D2", '=SUMIFS(B1:B4,A1:A4,"A",C1:C4,"x")', None, 45)
            sheet.write_formula("D3", '=COUNTIFS(A1:A4,"<>A",B1:B4,">=20")', None, 2)
            sheet.write_formula("D4", '=COUNTA(B1:B4)', None, 4)
            sheet.write_formula("D5", '=SUMIF(A1:A4,"A",B1:B4)', None, 45)
            sheet.write_formula("D6", '=SUMIF(A1:A4,"B",B1:B4)', None, 45)
        report = audit_xlsx_completeness("Periods.xlsx")
        self.assertEqual(report["unverified"], [])
        self.assertEqual([(e["cell"], e["expected"]) for e in report["issues"]], [("D6", "20")])


if __name__ == "__main__":
    main()
