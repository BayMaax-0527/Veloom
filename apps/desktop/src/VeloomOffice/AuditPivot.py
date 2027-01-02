"""Check native object bindings, worksheet-backed records and visible PivotTable data."""

from decimal import Decimal
from lxml import etree as xml

from .AuditFormula import Error, Unknown, bounds, display, equal
from .PivotCache import Field, _key
from .PivotSheet import MAIN, Sheet, address
from .PivotView import render_view
from .WorkbookXml import children, discard, first, local


def _source(cache, sheets, calc):
    area = cache["worksheet"]
    if not area or cache["source"].get("type") != "worksheet":
        raise Unknown("External or data-model cache")
    name = area.get("name")
    if name:
        for title, sheet in sheets.items():
            for table in sheet["tables"]:
                if table["name"].casefold() == name.casefold():
                    a, b, c, d = bounds(table["range"])
                    return title, (a, b, c, d - table.get("total_rows", 0))
        return calc.resolve(name, area.get("sheet", ""))
    return calc.sheets[area["sheet"].casefold()], bounds(area["ref"])


def _record(node, field):
    kind, value = local(node.tag), node.get("v")
    if kind == "x":
        return field.old[int(value)]
    return _key(kind, value)


def _verify_cache(book, cache, title, box, fields, calc, report):
    left, top, right, bottom = box
    part = cache["records"]
    where = dict(sheet=title, cache=cache["part"])
    if not part or part not in book.parts:
        report["issues"].append(dict(where, code="pivot_cache_missing"))
        raise Unknown("No pivot records available")
    if len(fields) != right - left + 1:
        raise Unknown("Calculated fields or changed source layout")
    if not cache["refresh_on_load"]:
        report["warnings"].append(dict(where, code="pivot_refresh_on_load", actual=False))
    with book.archive.open(part) as stream:
        actual = xml.iterparse(stream, tag=MAIN + "r", resolve_entities=False, no_network=True)
        records = []
        count = 0
        for row in range(top + 1, bottom + 1):
            source = []
            for index, field in enumerate(fields):
                col = left + index
                value = calc.result(title, (row, col))
                if isinstance(value, Error):
                    raise Unknown(f"Error in source {title}!{address(col, row)}")
                source.append(field.collect(value, calc.epoch))
            records.append(tuple(source))
            item = next(actual, None)
            if item is None:
                continue
            count += 1
            node = item[1]
            if len(node) != len(fields):
                report["issues"].append(dict(where, code="pivot_cache_columns", row=row,
                                             expected=len(fields), actual=len(node)))
            for offset, (cell, field, expected) in enumerate(zip(node, fields, source)):
                try:
                    stored = _record(cell, field)
                except (ValueError, IndexError, TypeError, ArithmeticError):
                    stored = ("invalid", cell.get("v"))
                if stored[0] != expected[0] or not equal(stored[1], expected[1]):
                    report["issues"].append(dict(where, cell=address(left + offset, row), code="pivot_cache_value",
                                                 expected=display(expected[1]), actual=display(stored[1])))
            discard(node)
        # Compare physical and declared cardinality independently.
        for _, node in actual:
            discard(node)
            count += 1
        declared = cache.get("record_count")
        declared_rows = actual.root.get("count")
        if count != len(records) or any(v is not None and int(v) != count for v in (declared, declared_rows)):
            report["issues"].append(dict(where, code="pivot_cache_records", expected=len(records),
                                         actual=count, declared=declared))
    for field in fields:
        field.finish()
    return records


def _selections(book, source, view, fields, report):
    selections = {}
    for slicer in source.get("slicer_caches", ()):
        if view["name"] not in slicer["pivots"] or slicer["olap"]:
            continue
        index = next((i for i, field in enumerate(fields) if field.name == slicer["source"]), None)
        if index is None:
            raise Unknown("Slicer source field is missing")
        field = fields[index]
        tabular = first(first(book.read(slicer["part"]), "data"), "tabular")
        items = children(first(tabular, "items"), "i")
        keys = {field.old[int(item.get("x"))] for item in items}
        if keys != set(field.index) or len(items) != len(keys):
            report["issues"].append(dict(code="slicer_items", name=slicer["name"],
                                         actual=len(items), expected=len(field.index)))
        selected = {field.old[int(i)] for i in slicer["selections"]}
        if selected and selected != keys:
            selections[index] = selected
    return selections


def _visible(book, source, sheet, view, fields, records, calc, report):
    # Render into a detached tree from source records, never from cache values.
    root = book.read(view["part"])
    if first(root, "filters") is not None:
        raise Unknown("Value, date or label filter")
    title = sheet["name"]
    copy = Sheet(title, book.read(sheet["part"]), book.shared_strings, set(), calc.epoch)
    choices = _selections(book, source, view, fields, report)
    render_view(copy, root, fields, records, choices, {"pivots": []})
    where = dict(sheet=title, pivot=view["name"])
    if view["range"] != first(root, "location").get("ref"):
        report["issues"].append(dict(where, code="pivot_visible_range", actual=view["range"],
                                     expected=first(root, "location").get("ref")))
    left, top, right, end = bounds(first(root, "location").get("ref"))
    checked = 0
    for row in range(top, end + 1):
        for col in range(left, right + 1):
            expected = copy.read(row, col)
            actual = calc.values[title].get((row, col))
            if isinstance(expected, Decimal) or isinstance(actual, Decimal):
                checked += 1
                if not equal(expected, actual):
                    report["issues"].append(dict(where, cell=address(col, row), code="pivot_visible_value",
                                                 expected=display(expected), actual=display(actual)))
    return dict(where, source_records=len(records), numeric_cells=checked)


def audit_native(book, source, baseline, sheets, calc, report):
    report["pivot_checks"] = []
    for cache in source.get("pivot_caches", ()):
        try:
            title, box = _source(cache, sheets, calc)
            nodes = children(first(book.read(cache["part"]), "cacheFields"), "cacheField")
            if any(first(n, "fieldGroup") is not None or n.get("formula") for n in nodes):
                raise Unknown("Grouped or calculated pivot fields")
            fields = [Field(n, True) for n in nodes]
            records = _verify_cache(book, cache, title, box, fields, calc, report)
        except (ValueError, KeyError, IndexError, ArithmeticError, TypeError, RecursionError) as exc:
            report["unverified"].append(dict(code="pivot_cache", part=cache["part"], reason=str(exc)))
            continue
        for sheet in sheets.values():
            for view in sheet["pivots"]:
                if view["cache"] != cache["part"]:
                    continue
                try:
                    report["pivot_checks"].append(_visible(book, source, sheet, view, fields, records, calc, report))
                except (ValueError, KeyError, IndexError, ArithmeticError, TypeError) as exc:
                    report["unverified"].append(dict(code="pivot_visible", sheet=sheet["name"],
                                                     pivot=view["name"], reason=str(exc)))
    for sheet in sheets.values():
        for view in sheet["pivots"]:
            if not view["cache"]:
                report["unverified"].append(dict(code="pivot_binding", sheet=sheet["name"], pivot=view["name"]))
    for item in source.get("slicer_caches", ()):
        report["unverified"].append(dict(code="slicer_interaction", name=item["name"], olap=item["olap"]))
    for part in source.get("data_models", ()):
        report["unverified"].append(dict(code="model_refresh", part=part))
    if source.get("macros"):
        report["unverified"].append(dict(code="macro_execution", reason="VBA was not executed"))
    for key, attr in (("macros", "sha256"), ("data_models", None), ("slicer_caches", "name")):
        existing = [e[attr] if attr else e for e in source.get(key, ())]
        for item in baseline.get(key, ()):
            expected = item[attr] if attr else item
            if expected not in existing:
                report["issues"].append(dict(code="missing_" + key, expected=expected))
    for sheet in baseline.get("sheets", ()):
        actual = sheets.get(sheet["name"], {})
        for slicer in sheet.get("slicers", ()):
            if not any(item["cache"] == slicer["cache"] for item in actual.get("slicers", ())):
                report["issues"].append(dict(sheet=sheet["name"], code="slicer_binding", name=slicer["name"]))
        for item in sheet.get("controls", ()):
            if not any(all(item.get(k) == current.get(k) for k in ("kind", "macro"))
                       for current in actual.get("controls", ())):
                report["issues"].append(dict(sheet=sheet["name"], code="control_binding", macro=item.get("macro")))
