"""Patch a native dashboard in its original OOXML package, retaining macros, controls and relationships."""

from copy import copy, deepcopy
from decimal import Decimal
from pathlib import Path
from shutil import copyfileobj
from tempfile import TemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile

from openpyxl.formula.tokenizer import Tokenizer, TokenizerError
from openpyxl.utils.cell import absolute_coordinate, coordinate_to_tuple, range_boundaries
from openpyxl.utils.datetime import MAC_EPOCH, WINDOWS_EPOCH

from .AuditFormula import address
from .Bands import BandShift, refresh_chart_caches, series_range
from .FormulaCensus import _parse
from .WorkbookXml import defined_ranges, resolve_name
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


def _charts(parts, paths, sheets, names, report, template_name, output_name, scopes):
    selected, pending = set(), set()
    stale = {title.casefold(): [coordinate_to_tuple(ref) for ref in cells]
             for title, cells in report["recalculate"].items()}
    for path, owner in paths.items():
        chart = parse(parts[path])
        resized = False
        pivot = chart.find(f"{_CHART}pivotSource/{_CHART}name")
        if pivot is not None and pivot.text and template_name != output_name:
            before = f"[{template_name}]"
            if pivot.text.lstrip("'").startswith(before) and any(
                    pivot.text.endswith("!" + p["name"]) for p in report["pivots"]):
                pivot.text = pivot.text.replace(before, f"[{output_name}]", 1)
                resized = True
        policies = {}
        for series in chart.iter(_CHART + "ser"):
            for role in ("val", "yVal"):
                values = series.findtext(f"{_CHART}{role}/{_CHART}numRef/{_CHART}f")
                if values in scopes:
                    policies[series] = scopes[values], _reference(values)
        for formula in chart.iter(_CHART + "f"):
            text = formula.text or ""
            name, bounds = _reference(text)
            indirect = False
            if bounds is None:
                name, bounds = _reference(resolve_name(names, text, owner))
                indirect = True
            if bounds and any(bounds[0] <= c <= bounds[2] and bounds[1] <= r <= bounds[3]
                              for r, c in stale.get(name, ())):
                pending.add(path)
            sheet = sheets.get(name)
            if sheet is None or not bounds:
                continue
            if not any(overlaps(bounds, old) or overlaps(bounds, new) for old, new in sheet.changes):
                continue
            selected.add(path)
            updated = sheet.adjust(bounds)
            role = formula.getparent().getparent()
            scoped = policies.get(role.getparent())
            if scoped and role.tag != _CHART + "tx":
                policy, (value_sheet, values) = scoped
                for old, new in sheet.changes:
                    if overlaps(old, bounds):
                        # A matrix replacement can include column headings. Use the
                        # numeric series to locate the data for both axes, even
                        # when all the category labels are strings.
                        first = old[1]
                        if (name == value_sheet and first < values[1] and
                                isinstance(sheet.read(first, values[0]), str)):
                            first += 1
                        target = series_range(bounds, first, old[3], new[3], policy)
                        if target:
                            updated = target
                            break
            if not indirect and bounds != updated and (bounds[1] != bounds[3] or
                    formula.getparent().getparent().tag in (_CHART + "val", _CHART + "cat",
                                                          _CHART + "xVal", _CHART + "yVal")):
                _resize_formula(formula, updated)
                resized = True
        if resized:
            parts[path] = encode(chart)
    report["pending_charts"] = sorted(pending)
    selected -= pending
    report["warnings"].extend(refresh_chart_caches(parts, only=selected))
    report["charts"] = sorted(selected)


def _subtotal(sheet, table, column, col, first, last, formula):
    tokens = [t for t in Tokenizer("=" + formula).items if t.type != "WHITE-SPACE"]
    operations = ("average", "countNums", "count", "max", "min", "product", "stdDev", "stdDevP", "sum", "var", "varP")
    number = None
    if len(tokens) == 5 and tokens[0].value.upper() == "SUBTOTAL(" and tokens[3].subtype == "RANGE":
        number = int(tokens[1].value)
        code = number - 100 if number > 100 else number
        if not 1 <= code <= len(operations):
            raise ValueError("unknown SUBTOTAL operation")
        kind = operations[code - 1]
        ref = tokens[3].value
    elif len(tokens) == 3 and tokens[1].subtype == "RANGE":
        name = tokens[0].value.upper().removesuffix("(")
        kind = {"SUM": "sum", "AVERAGE": "average", "COUNT": "countNums", "COUNTA": "count",
                "MAX": "max", "MIN": "min", "PRODUCT": "product"}.get(name)
        if kind is None:
            raise ValueError("custom total")
        ref = tokens[1].value
    else:
        raise ValueError("custom total")
    structured = "[" + column.get("name") + "]"
    if ref not in (structured, table.get("displayName", "") + structured):
        if range_boundaries(ref) != (col, first, col, last):
            raise ValueError("different total range")
    filtered = (table.find(f"{MAIN}autoFilter/{MAIN}filterColumn") is not None or
                sheet.root.find(f"{MAIN}autoFilter/{MAIN}filterColumn") is not None)
    values = []
    for i in range(first, last + 1):
        if number and (number >= 100 or filtered) and i in sheet.rows and flag(sheet.rows[i], "hidden"):
            continue
        body = sheet.cells.get((i, col))
        if body is not None:
            if body.get("t") == "e":
                raise ValueError("error in total range")
            if number and "SUBTOTAL(" in body.findtext(MAIN + "f", "").upper():
                continue
        values.append(sheet.read(i, col))
    if kind == "count":
        return sum(v is not None for v in values)
    total = aggregate_numbers([v for v in values if isinstance(v, Decimal)], kind)
    if total is None and kind in ("average", "stdDev", "stdDevP", "var", "varP"):
        raise ValueError("undefined total")
    return total or 0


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
            try:
                value = _subtotal(sheet, table, item, col, top + 1, last, fn.text)
            except (ValueError, TokenizerError, IndexError) as exc:
                value = None
                report["warnings"].append(f"{sheet.name}: verify total {fn.text} ({exc})")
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
        return tables.get(name.casefold(), _reference(resolve_name(names, name, source.get("sheet"))))
    if source.get("ref") and source.get("sheet"):
        return source.get("sheet").casefold(), range_boundaries(source.get("ref"))
    return None, None


def _dependent_formulas(parts, paths, sheets, tabs, names, report):
    """Identify dependent cells after source edits. A literal edit is not a recalc."""
    changed = {name: [area for pair in sheet.changes for area in pair] for name, sheet in sheets.items()}
    remaining = {}
    for name, path in paths.items():
        if b"<f" not in parts[path] and b":f" not in parts[path]:
            continue
        root = sheets[name].root if name in sheets else parse(parts[path])
        for formula in root.iter(MAIN + "f"):
            cell = formula.getparent().get("r")
            if not cell or not formula.text:
                continue
            row, col = coordinate_to_tuple(cell)
            _, refs, _, _ = _parse("=" + formula.text, row, col)
            sources = []
            for _, _, _, token, _ in refs:
                try:
                    owner, bounds = address(resolve_name(names, token, name) or token, name)
                    sources.append((owner.casefold(), bounds))
                except ValueError:
                    continue
            if sources:
                remaining[name, cell] = (col, row, sources)
    pending = {}
    # Each new dependency layer becomes the frontier for the next sweep.
    while changed and remaining:
        frontier = {}
        for key, (x, y, refs) in list(remaining.items()):
            if any(overlaps(box, source) for owner, box in refs for source in changed.get(owner, ())):
                name, cell = key
                pending.setdefault(tabs[name].get("name"), []).append(cell)
                frontier.setdefault(name, []).append((x, y, x, y))
                del remaining[key]
        changed = frontier
    report["recalculate"] = pending
    if pending:
        report["warnings"].append("Recalculate dependent formulas listed in recalculate, then use "
                                  "finalize_xlsx_dual_cache to refresh dependent chart caches and audit the final file.")


def _update(parts, replacements, template_name, output_name, series_scopes=None):
    report = {"pivots": [], "slicers": [], "warnings": [], "charts": [], "unverified": []}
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

    sheet_tables = {}
    for title, tab in tabs.items():
        path = links[tab.get(RID)]
        entries = []
        for tbl_path in targets(parts, path, "table").values():
            tbl_root = parse(parts[tbl_path])
            if tbl_root.get("ref"):
                entries.append((
                    range_boundaries(tbl_root.get("ref")),
                    int(tbl_root.get("totalsRowCount", "0")),
                ))
        if entries:
            sheet_tables[title] = entries

    for name, replacement in replacements.items():
        key_name = name.casefold()
        edit(key_name).replace(replacement, tables=sheet_tables.get(key_name, ()))
    tables, names, pivots = {}, defined_ranges(book), {}
    charts = {}
    for title, tab in tabs.items():
        path = links[tab.get(RID)]
        for drawing in targets(parts, path, "drawing").values():
            charts.update({chart: title for chart in targets(parts, drawing, "chart").values()})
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
    if changed_book:
        parts[book_path] = encode(book)

    slicers = targets(parts, book_path, "slicerCache").values()
    for node in book.iter(MAIN + "pivotCache"):
        path = links[node.get(RID)]
        cache = parse(parts[path])
        source = cache.find(f"{MAIN}cacheSource/{MAIN}worksheetSource")
        if source is None or source.get(RID):
            report["unverified"].append(dict(part=path, reason="External or data-model cache preserved"))
            continue
        title, bounds = _cache_source(source, tables, names)
        if not bounds:
            report["unverified"].append(dict(part=path, reason="Unresolved pivot source"))
            continue
        if title not in sheets:
            continue
        sheet = sheets[title]
        if not any(overlaps(old, bounds) or overlaps(new, bounds) for old, new in sheet.changes):
            continue
        fields = cache.find(MAIN + "cacheFields")
        if any(n.find(MAIN + "fieldGroup") is not None or n.get("formula") for n in fields):
            report["unverified"].append(dict(part=path, reason="Grouped or calculated pivot fields preserved"))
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
            if view.find(MAIN + "filters") is not None:
                report["unverified"].append(dict(part=part, reason="Validate value, date or label filters"))
            render_view(edit(title), view, fields, records, filters.get(id_, {}), report)
            parts[part] = encode(view)
    for title, sheet in sheets.items():
        parts[paths[title]] = sheet.finish()
    clean_strings(parts, strings_path, strings, worksheets.values(), retired)
    _dependent_formulas(parts, paths, sheets, tabs, names, report)
    _charts(parts, charts, sheets, names, report, template_name, output_name, series_scopes or {})
    return report


def swap_pivot_or_dashboard_source(template_xlsx_path, output_xlsx_path, sheet_replacements, *, series_scopes=None):
    """Update a native .xlsx/.xlsm template copy without executing VBA or external connections.

    Map each worksheet name to either a row matrix (replace from A1 with original column
    order, including any headers), a mapping of A1 addresses to literal values (point edits),
    or {"range": "C4:G20", "rows": matrix} (replace that rectangle, resizing its height).
    series_scopes uses the same values references and policies as expand_dynamic_band.
    Use numbers for numeric cells and None for blanks. Return a JSON-ready report of changed
    parts, PivotTable ranges, slicers, chart parts and unresolved chart references.
    Recompute cells listed under recalculate and call finalize_xlsx_dual_cache to update
    pending_charts. Audit the saved file. unverified identifies preserved but unsupported parts.
    """
    path = Path(output_xlsx_path)
    with TemporaryFile(dir=path.parent) as stage:
        with ZipFile(template_xlsx_path) as src, ZipFile(stage, "w", ZIP_DEFLATED) as out:
            data = {name: src.read(name) for name in src.namelist() if name.endswith((".xml", ".rels"))}
            parts = dict(data)
            report = _update(parts, sheet_replacements, Path(template_xlsx_path).name, path.name, series_scopes)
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
