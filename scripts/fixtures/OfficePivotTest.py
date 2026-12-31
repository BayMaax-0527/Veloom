"""Independent OOXML fixture: one shared PivotTable source, native chart and tabular slicer."""

from io import BytesIO
from pathlib import Path
from unittest import TestCase, main
from warnings import catch_warnings, simplefilter
from zipfile import ZipFile

from lxml import etree as xml
from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.worksheet.table import Table, TableColumn

from VeloomOffice.Pivot import swap_pivot_or_dashboard_source


X = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
P = "http://schemas.openxmlformats.org/package/2006/relationships"
S = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"
XR = "http://schemas.microsoft.com/office/2007/relationships"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
XD = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
SL = "http://schemas.microsoft.com/office/drawing/2010/slicer"
C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
CACHE = "xl/pivotCache/definition.xml"
RECORDS = "xl/pivotCache/store.xml"
VIEW = "xl/pivotTables/sales.xml"
SLICER = "xl/slicerCaches/dept.xml"
CONTROL = "xl/slicers/dept.xml"
CHART = "xl/charts/chart1.xml"


def fixture(path, filtered=False):
    book = Workbook()
    data = book.active
    data.title = "Journal"
    report = book.create_sheet("Report")
    for i, row in enumerate([("Dept", "Revenue"), ("Legacy", 88), ("Kept", 11)], 3):
        data.cell(i, 3, row[0])
        data.cell(i, 4, row[1])
    data.add_table(Table(displayName="Events", ref="C3:D5"))
    data["F6"] = "unrelated"
    for i, row in enumerate([("Dept", "Sales"), ("Legacy", 88), ("Kept", 11), ("Total", 99)], 3):
        report.cell(i, 1, row[0])
        report.cell(i, 2, row[1])
    chart = BarChart()
    chart.add_data(Reference(report, min_col=2, min_row=3, max_row=5), titles_from_data=True)
    chart.set_categories(Reference(report, min_col=1, min_row=4, max_row=5))
    report.add_chart(chart, "F3")
    book.create_sheet("Unrelated")["A1"] = 55
    stream = BytesIO()
    book.save(stream)
    with ZipFile(stream) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}

    def add(path, body, before=None):
        root = xml.fromstring(parts[path])
        node = xml.fromstring(body)
        if before:
            root.find("{*}" + before).addprevious(node)
        else:
            root.append(node)
        parts[path] = xml.tostring(root)

    def rel(owner, rid, kind, target, base=R):
        parts.setdefault(owner, f'<Relationships xmlns="{P}"/>'.encode())
        add(owner, f'<Relationship xmlns="{P}" Id="{rid}" Type="{base}/{kind}" Target="{target}"/>')

    rel("xl/_rels/workbook.xml.rels", "pv", "pivotCacheDefinition", "pivotCache/definition.xml")
    rel("xl/_rels/workbook.xml.rels", "sc", "slicerCache", "slicerCaches/dept.xml", XR)
    rel("xl/worksheets/_rels/sheet2.xml.rels", "sl", "slicer", "../slicers/dept.xml", XR)
    rel("xl/worksheets/_rels/sheet2.xml.rels", "pt", "pivotTable", "../pivotTables/sales.xml")
    rel("xl/pivotTables/_rels/sales.xml.rels", "pc", "pivotCacheDefinition", "../pivotCache/definition.xml")
    rel("xl/pivotCache/_rels/definition.xml.rels", "rec", "pivotCacheRecords", "store.xml")
    add("xl/workbook.xml", f'<pivotCaches xmlns="{X}" xmlns:r="{R}"><pivotCache cacheId="7" r:id="pv"/></pivotCaches>')
    add("xl/workbook.xml", f'''<extLst xmlns="{X}" xmlns:x14="{S}" xmlns:r="{R}">
        <ext uri="{{BBE1A952-AA13-448e-AADC-164F8A28A991}}"><x14:slicerCaches>
        <x14:slicerCache r:id="sc"/></x14:slicerCaches></ext></extLst>''')
    add("xl/worksheets/sheet2.xml", f'''<extLst xmlns="{X}" xmlns:x14="{S}" xmlns:r="{R}">
        <ext uri="{{A8765BA9-456A-4dab-B4F3-ACF838C121DE}}"><x14:slicerList>
        <x14:slicer r:id="sl"/></x14:slicerList></ext></extLst>''')
    add("xl/drawings/drawing1.xml", f'''<oneCellAnchor xmlns="{XD}" xmlns:a="{A}">
        <from><col>15</col><colOff>0</colOff><row>2</row><rowOff>0</rowOff></from>
        <ext cx="1500000" cy="2500000"/><graphicFrame><nvGraphicFramePr>
        <cNvPr id="8" name="Departments"/><cNvGraphicFramePr/></nvGraphicFramePr><xfrm/>
        <a:graphic><a:graphicData uri="{SL}"><slicer xmlns="{SL}" name="Departments"/>
        </a:graphicData></a:graphic></graphicFrame><clientData/></oneCellAnchor>''')
    add(CHART, f'''<pivotSource xmlns="{C}"><name>[{path.name}]Report!ByDept</name>
        <fmtId val="0"/></pivotSource>''', "chart")
    parts[CACHE] = f'''<pivotCacheDefinition xmlns="{X}" xmlns:r="{R}" r:id="rec" recordCount="2">
        <cacheSource type="worksheet"><worksheetSource name="Events"/></cacheSource>
        <cacheFields count="2"><cacheField name="Dept"><sharedItems count="2">
        <s v="Legacy"/><s v="Kept"/></sharedItems></cacheField>
        <cacheField name="Revenue"><sharedItems containsNumber="1"/></cacheField></cacheFields>
        <extLst><ext uri="{{725AE2AE-9491-48be-B2B4-4EB974FC3084}}">
        <pivotCacheDefinition xmlns="{S}" pivotCacheId="73"/></ext></extLst></pivotCacheDefinition>'''.encode()
    parts[RECORDS] = f'''<pivotCacheRecords xmlns="{X}" count="2"><r><x v="0"/><n v="88"/></r>
        <r><x v="1"/><n v="11"/></r></pivotCacheRecords>'''.encode()
    parts[VIEW] = f'''<pivotTableDefinition xmlns="{X}" cacheId="7" name="ByDept" createdVersion="6"
        dataCaption="Values"><location ref="A3:B6" firstDataRow="1" firstDataCol="1" firstHeaderRow="1"/>
        <pivotFields count="2"><pivotField axis="axisRow" sortType="ascending"><items count="3">
        <item x="1"/><item x="0"/><item t="default"/></items></pivotField>
        <pivotField dataField="1"/></pivotFields><rowFields count="1"><field x="0"/></rowFields>
        <rowItems count="3"><i><x/></i><i><x v="1"/></i><i t="grand"><x/></i></rowItems>
        <colItems count="1"><i/></colItems><dataFields count="1">
        <dataField name="Sales" fld="1"/></dataFields></pivotTableDefinition>'''.encode()
    parts[CONTROL] = f'''<slicers xmlns="{S}"><slicer name="Departments" cache="ByDepartment"
        caption="Department" rowHeight="245000"/></slicers>'''.encode()
    parts[SLICER] = f'''<slicerCacheDefinition xmlns="{S}" name="ByDepartment" sourceName="Dept">
        <pivotTables><pivotTable tabId="2" name="ByDept"/></pivotTables>
        <data><tabular pivotCacheId="73"><items count="2"><i x="1" s="1"/>
        <i x="0" s="{int(not filtered)}"/></items></tabular></data></slicerCacheDefinition>'''.encode()
    for part, kind in [(CACHE, "pivotCacheDefinition"), (RECORDS, "pivotCacheRecords"), (VIEW, "pivotTable"),
                       (SLICER, "slicerCache"), (CONTROL, "slicer")]:
        domain = "ms-excel" if kind.startswith("slicer") else "openxmlformats-officedocument.spreadsheetml"
        add("[Content_Types].xml", f'''<Override xmlns="http://schemas.openxmlformats.org/package/2006/content-types"
            PartName="/{part}" ContentType="application/vnd.{domain}.{kind}+xml"/>''')
    with ZipFile(path, "w") as output:
        for name, data in parts.items():
            output.writestr(name, data)


def visible(path):
    with catch_warnings():
        simplefilter("ignore", UserWarning)
        book = load_workbook(path, read_only=True, data_only=True)
        try:
            return list(book["Report"].iter_rows(min_row=4, values_only=True))
        finally:
            book.close()


class NativeDashboard(TestCase):
    def test_turnover(self):
        source = Path("Departments.xlsx")
        fixture(source)
        original = source.read_bytes()
        new = Path("Current.xlsx")
        first = [["South", 30], ["Kept", 12], ["North", 31], ["kept", 4]]
        report = swap_pivot_or_dashboard_source(source, new, {"Journal": {"range": "C4:D5", "rows": first}})
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(report["warnings"], [])
        self.assertEqual(visible(new), [("Kept", 16), ("North", 31), ("South", 30), ("Total", 77)])
        with ZipFile(new) as archive, ZipFile(source) as old:
            def root(path):
                return xml.fromstring(archive.read(path))
            for path in (CONTROL, "xl/worksheets/sheet3.xml", "xl/drawings/drawing1.xml",
                         "xl/_rels/workbook.xml.rels", "xl/pivotTables/_rels/sales.xml.rels"):
                self.assertEqual(archive.read(path), old.read(path))
            self.assertEqual(root(CACHE).get("refreshOnLoad"), "1")
            self.assertEqual(root(CACHE).get("recordCount"), "4")
            self.assertEqual(root("xl/tables/table1.xml").get("ref"), "C3:D7")
            labels = [x.get("v") for x in root(CACHE).find(".//{*}sharedItems")]
            self.assertEqual([[labels[int(r[0].get("v"))], int(r[1].get("v"))] for r in root(RECORDS)],
                             [*first[:3], ["Kept", 4]])
            items = root(SLICER).find(".//{*}items")
            self.assertEqual([labels[int(i.get("x"))] for i in items if i.get("s") == "1"],
                             ["Kept", "North", "South"])
            self.assertEqual(root(VIEW).find("{*}location").get("ref"), "A3:B7")
            self.assertEqual([n.text for n in root(CHART).findall(".//{*}val//{*}v")], ["16", "31", "30"])
            self.assertEqual([n.text for n in root(CHART).findall(".//{*}cat//{*}v")], ["Kept", "North", "South"])
            self.assertEqual(root(CHART).findtext("{*}pivotSource/{*}name"), "[Current.xlsx]Report!ByDept")
            self.assertIn("$B$4:$B$6", root(CHART).findtext(".//{*}val//{*}f"))
        last = Path("Smaller.xlsx")
        swap_pivot_or_dashboard_source(new, last, {"Journal": {"range": "C4:D7", "rows": [["North", 9]]}})
        self.assertEqual(visible(last), [("North", 9), ("Total", 9)])
        with ZipFile(last) as archive:
            self.assertIn(b"F6", archive.read("xl/worksheets/sheet1.xml"))
            self.assertNotIn(b"South", archive.read(CACHE))
            self.assertIn(b"$B$4:$B$4", archive.read(CHART))
            self.assertIn(b'C3:D4', archive.read("xl/tables/table1.xml"))

    def test_structured_total_moves_and_keeps_formula_and_cache(self):
        book = Workbook()
        sheet = book.active
        for row in [("Team", "Amount"), ("A", 10), ("B", 20), ("Total", "=SUBTOTAL(109,Ledger[Amount])")]:
            sheet.append(row)
        ledger = Table(displayName="Ledger", ref="A1:B4", totalsRowCount=1)
        ledger.tableColumns = [TableColumn(id=1, name="Team", totalsRowLabel="Total"),
                               TableColumn(id=2, name="Amount", totalsRowFunction="sum")]
        sheet.add_table(ledger)
        book.save("Totals.xlsx")
        for src, dst, old, values in [("Totals.xlsx", "AddRows.xlsx", 3, [2, 3, 4]),
                                      ("AddRows.xlsx", "RemoveRows.xlsx", 4, [8])]:
            rows = [[str(i), n] for i, n in enumerate(values)]
            result = swap_pivot_or_dashboard_source(src, dst, {"Sheet": {"range": f"A2:B{old}", "rows": rows}})
            self.assertEqual(result["warnings"], [])
            total = len(values) + 2
            with ZipFile(dst) as archive:
                self.assertEqual(xml.fromstring(archive.read("xl/tables/table1.xml")).get("ref"), f"A1:B{total}")
            self.assertEqual(load_workbook(dst).active[f"B{total}"].value, "=SUBTOTAL(109,Ledger[Amount])")
            sheet = load_workbook(dst, data_only=True).active
            self.assertEqual(sheet[f"A{total}"].value, "Total")
            self.assertEqual(sheet[f"B{total}"].value, sum(values))

    def test_current_selection_tracks_value_not_position(self):
        source = Path("Subset.xlsx")
        fixture(source, filtered=True)
        output = Path("Filtered.xlsx")
        changes = {"Journal": {"C4": "Kept", "C5": "New", "D4": 5, "D5": 30}}
        result = swap_pivot_or_dashboard_source(source, output, changes)
        self.assertEqual(result["slicers"][0]["selected"], 1)
        self.assertEqual(visible(output), [("Kept", 5), ("Total", 5)])
        with ZipFile(output) as result:
            self.assertEqual([n.get("x") for n in xml.fromstring(result.read(SLICER)).findall(".//{*}i")
                              if n.get("s") == "1"], ["0"])


if __name__ == "__main__":
    main()
