"""Patch a native dashboard in its original OOXML package, retaining macros, controls and relationships."""

from copy import copy, deepcopy
from decimal import Decimal
from pathlib import Path
from shutil import copyfileobj
from tempfile import TemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile

from openpyxl.utils.cell import absolute_coordinate, range_boundaries
from openpyxl.utils.datetime import MAC_EPOCH, WINDOWS_EPOCH

from .Bands import BandShift, refresh_chart_caches
from .PivotCache import flag, slicers_for_cache, update_cache, update_slicers
from .PivotSheet import MAIN, RID, Sheet, area, clean_strings, encode, overlaps, parse, rich_text, targets
from .PivotView import aggregate_numbers, render_view


_CHART = "{http://schemas.openxmlformats.org/drawingml/2006/chart}"


def _reference(text):
    owner, sep, ref = (text or "").removeprefix("=").rpartition("!")
    if sep:
        try:
            bounds = range_boundaries(ref)
            if all(bounds):
                return owner.strip("'").replace("''", "'").casefold(), bounds
        except ValueError:
            pass
    return None, None


def _resize_formula(node, bounds):
    prefix, _, old = node.text.rpartition("!")
    ref = area(bounds)
    node.text = prefix + "!" + (absolute_coordinate(ref) if "$" in old else ref)


def _charts(parts, paths, sheets, names, report, template_name, output_name):
    selected = set()
    for path in paths:
        chart = parse(parts[path])
        resized = False
        pivot = chart.find(f"{_CHART}pivotSource/{_CHART}name")
        if pivot is not None and pivot.text and template_name != output_name:
            before = f"[{template_name}]"
            if pivot.text.lstrip("'").startswith(before) and any(
                    pivot.text.endswith("!" + p["name"]) for p in report["pivots"]):
                pivot.text = pivot.text.replace(before, f"[{output_name}]", 1)
                resized = True
        for formula in chart.iter(_CHART + "f"):
            text = formula.text or ""
            name, bounds = _reference(text)
            indirect = False
            if bounds is None:
                name, bounds = names.get(text.split("!")[-1].casefold(), (None, None))
                indirect = True
            sheet = sheets.get(name)
            if sheet is None or not bounds:
                continue
            if not any(overlaps(bounds, old) or overlaps(bounds, new) for old, new in sheet.changes):
                continue
            selected.add(path)
            updated = sheet.adjust(bounds)
            if not indirect and bounds != updated and (bounds[1] != bounds[3] or
                    formula.getparent().getparent().tag in (_CHART + "val", _CHART + "cat",
                                                          _CHART + "xVal", _CHART + "yVal")):
                _resize_formula(formula, updated)
                resized = True
        if resized:
            parts[path] = encode(chart)
    report["warnings"].extend(refresh_chart_caches(parts, only=selected))
    report["charts"] = sorted(selected)


def _totals(parts, sheet_path, sheet, table, source, current, report):
    # Read the original totals before a growing band can replace them.
    old = Sheet(sheet.name, parse(parts[sheet_path]), sheet.shared, set(), sheet.epoch)
    left, top, right, end = source
    last = current[3]
    shift = BandShift(sheet.name, top + 1, end - top, last - top)
    for col, item in enumerate(table.find(MAIN + "tableColumns"), left):
        previous = old.cells.get((end + 1, col))
        if previous is None:
            continue
        if last < end:
            sheet.write(end + 1, col, None)
        elif last > end:
            body = sheet.cells.get((end + 1, col))
            if body is not None:
                body.set("s", old.style(end, col) or "0")
        fn = previous.find(MAIN + "f")
        value = old.read(end + 1, col)
        if fn is not None:
            fn = deepcopy(fn)
            fn.text = shift.formula(fn.text or "", sheet.name)
            kind = item.get("totalsRowFunction")
            if kind in (None, "none", "custom"):
                value = None
                report["warnings"].append(f"{sheet.name}: verify custom total {fn.text}")
            else:
                data = [sheet.read(i, col) for i in range(top + 1, last + 1)]
                if kind == "count":
                    value = sum(v is not None for v in data)
                else:
                    numbers = [v for v in data if isinstance(v, Decimal)]
                    value = aggregate_numbers(numbers, kind)
                    if value is None and kind in ("countNums", "sum"):
                        value = 0
        sheet.write(last + 1, col, value, previous.get("s", "0"))
        if fn is not None:
            sheet.cells[last + 1, col].insert(0, fn)


def _table(parts, path, title, sheet, sheet_path, report):
    table = parse(parts[path])
    bounds = range_boundaries(table.get("ref"))
    left, top, right, bottom = bounds
    totals = int(table.get("totalsRowCount", "0"))
    source = left, top, right, bottom - totals
    if sheet is not None:
        current = sheet.adjust(source)
        if totals and any(overlaps(old, source) for old, _ in sheet.changes):
            if any(old == bounds for old, _ in sheet.changes):
                current = sheet.adjust(bounds)
                sheet.changes.append((source, current))
            _totals(parts, sheet_path, sheet, table, source, current, report)
        if current != source:
            table.set("ref", area((*current[:3], current[3] + totals)))
            auto = table.find(MAIN + "autoFilter")
            if auto is not None:
                auto.set("ref", area(current))
            parts[path] = encode(table)
    return table.get("displayName", table.get("name")).casefold(), (title, source)


def _cache_source(source, tables, names):
    name = source.get("name")
    if name:
        return tables.get(name.casefold(), names.get(name.casefold(), (None, None)))
    if source.get("ref") and source.get("sheet"):
        return source.get("sheet").casefold(), range_boundaries(source.get("ref"))
    return None, None


def _update(parts, replacements, template_name, output_name):
    report = {"pivots": [], "slicers": [], "warnings": [], "charts": []}
    book_path = next(iter(targets(parts, "", "officeDocument").values()), "xl/workbook.xml")
    book = parse(parts[book_path])
    props = book.find(MAIN + "workbookPr")
    epoch = MAC_EPOCH if props is not None and flag(props, "date1904") else WINDOWS_EPOCH
    strings_path = next(iter(targets(parts, book_path, "sharedStrings").values()), None)
    strings = parse(parts[strings_path]) if strings_path else []
    shared = [rich_text(s) for s in strings]
    sheets, retired = {}, set()
    tabs = {s.get("name").casefold(): s for s in book.iter(MAIN + "sheet")}
    links = targets(parts, book_path)
    worksheets = targets(parts, book_path, "worksheet")
    paths = {k: worksheets[tab.get(RID)] for k, tab in tabs.items() if tab.get(RID) in worksheets}

    def edit(title):
        if title not in sheets:
            if title not in paths:
                raise ValueError("Unknown worksheet: " + title)
            sheets[title] = Sheet(tabs[title].get("name"), parse(parts[paths[title]]), shared, retired, epoch)
        return sheets[title]

    for name, replacement in replacements.items():
        edit(name.casefold()).replace(replacement)
    tables, names, pivots = {}, {}, {}
    charts = set()
    for title, tab in tabs.items():
        path = links[tab.get(RID)]
        for drawing in targets(parts, path, "drawing").values():
            charts.update(targets(parts, drawing, "chart").values())
        for table in targets(parts, path, "table").values():
            key, source = _table(parts, table, title, sheets.get(title), path, report)
            tables[key] = source
        for pivot in targets(parts, path, "pivotTable").values():
            root = parse(parts[pivot])
            id_ = (tab.get("sheetId"), root.get("name"))
            pivots.setdefault(root.get("cacheId"), {})[id_] = (title, pivot, root)
    changed_book = False
    for dn in book.iter(MAIN + "definedName"):
        name, bounds = _reference(dn.text)
        if not bounds:
            continue
        if name in sheets:
            updated = sheets[name].adjust(bounds)
            if bounds != updated:
                _resize_formula(dn, updated)
                changed_book = True
        names[dn.get("name").casefold()] = (name, bounds)
    if changed_book:
        parts[book_path] = encode(book)

    slicers = targets(parts, book_path, "slicerCache").values()
    for node in book.iter(MAIN + "pivotCache"):
        path = links[node.get(RID)]
        cache = parse(parts[path])
        source = cache.find(f"{MAIN}cacheSource/{MAIN}worksheetSource")
        if source is None or source.get(RID):
            continue  # External and data-model caches are not worksheet-backed.
        title, bounds = _cache_source(source, tables, names)
        if title not in sheets or not bounds:
            continue
        sheet = sheets[title]
        if not any(overlaps(old, bounds) or overlaps(new, bounds) for old, new in sheet.changes):
            continue
        bounds = sheet.adjust(bounds)
        if source.get("ref"):
            source.set("ref", area(bounds))
        views = pivots.get(node.get("cacheId"), {})
        linked = slicers_for_cache(parts, slicers, cache, views)
        indexed = {col for _, _, _, col, _ in linked}
        for _, _, view in views.values():
            indexed.update(i for i, col in enumerate(view.find(MAIN + "pivotFields"))
                           if col.get("axis") or col.find(MAIN + "items") is not None)
        fields, records = update_cache(parts, path, cache, sheet, bounds, indexed)
        filters = update_slicers(parts, linked, fields, records, report)
        for id_, (title, part, view) in views.items():
            render_view(edit(title), view, fields, records, filters.get(id_, {}), report)
            parts[part] = encode(view)
    for title, sheet in sheets.items():
        parts[paths[title]] = sheet.finish()
    clean_strings(parts, strings_path, strings, worksheets.values(), retired)
    _charts(parts, charts, sheets, names, report, template_name, output_name)
    return report


def swap_pivot_or_dashboard_source(template_xlsx_path, output_xlsx_path, sheet_replacements):
    """Update a native .xlsx/.xlsm template copy without executing VBA or external connections.

    Map each worksheet name to either a row matrix (replace from A1 with original column
    order, including any headers), a mapping of A1 addresses to literal values (point edits),
    or {"range": "C4:G20", "rows": matrix} (replace that rectangle, resizing its height).
    Use numbers for numeric cells and None for blanks. Return a JSON-ready report of changed
    parts, PivotTable ranges, slicers, chart parts and unresolved chart references.
    """
    path = Path(output_xlsx_path)
    with TemporaryFile(dir=path.parent) as stage:
        with ZipFile(template_xlsx_path) as src, ZipFile(stage, "w", ZIP_DEFLATED) as out:
            data = {name: src.read(name) for name in src.namelist() if name.endswith((".xml", ".rels"))}
            parts = dict(data)
            report = _update(parts, sheet_replacements, Path(template_xlsx_path).name, path.name)
            changed = {name for name, contents in parts.items() if data.get(name) != contents}
            out.comment = src.comment
            for entry in src.infolist():
                if entry.filename in changed:
                    out.writestr(copy(entry), parts[entry.filename])
                else:
                    with src.open(entry) as original, out.open(copy(entry), "w") as dest:
                        copyfileobj(original, dest)
            for name in sorted(changed - set(data)):
                out.writestr(name, parts[name])
        stage.seek(0)
        with path.open("wb") as dest:
            copyfileobj(stage, dest)
    report["changed_parts"] = sorted(changed)
    return report
