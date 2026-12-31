"""Generate ordinary PivotTable axis items and visible worksheet summaries from the same records."""

from collections import defaultdict
from dataclasses import dataclass
from decimal import Decimal
from math import prod

from lxml import etree as xml
from openpyxl.utils.cell import range_boundaries

from .PivotCache import flag
from .PivotSheet import MAIN, area


def _items(field, column, selection, page):
    items = column.find(MAIN + "items")
    if items is None and not column.get("axis") and selection is None:
        return {}, None
    if items is None:
        items = xml.Element(MAIN + "items")
        column.insert(0, items)
    existing, totals = {}, []
    page_key = None
    for pos, item in enumerate(items):
        if item.get("x") is None:
            totals.append(item)
            continue
        key = field.old[int(item.get("x"))]
        if page is not None and page.get("item") == str(pos):
            page_key = key
        if key in field.index:
            existing[key] = item
    order = list(existing) + [key for key in field.index if key not in existing]
    sort = column.get("sortType", "manual")
    if sort != "manual":
        order.sort(reverse=sort == "descending")
    if selection is None and any(flag(item, "h") for item in existing.values()):
        selection = {key for key, item in existing.items() if not flag(item, "h")}
        if flag(column, "includeNewItemsInFilter"):
            selection.update(key for key in order if key not in existing)
        if not selection:
            selection = None
    items[:] = []
    positions = {}
    for pos, key in enumerate(order):
        item = existing.get(key)
        if item is None:
            item = xml.Element(MAIN + "item")
        item.set("x", str(field.index[key]))
        if selection is not None and key not in selection:
            item.set("h", "1")
        else:
            item.attrib.pop("h", None)
        positions[key] = (pos, item.get("n", field.labels[key]))
        items.append(item)
    items.extend(totals)
    items.set("count", str(len(items)))
    if page is not None and page.get("item") is not None:
        if page_key in positions:
            page.set("item", str(positions[page_key][0]))
            selection = {page_key}
        else:
            page.attrib.pop("item")
    return positions, selection


@dataclass
class AxisItem:
    key: tuple
    positions: tuple
    labels: tuple
    kind: str = "data"
    measure: int = 0


def _axis(root, axis, ids, columns, positions, records, measures):
    """Expand only observed combinations, keeping per-view item order and subtotal metadata."""
    dimensions = [i for i in ids if i >= 0]
    groups = {}
    for rec in records:
        branch = groups
        for i in dimensions:
            branch = branch.setdefault(rec[i], {})
    entries = []

    def walk(branch, key=(), path=(), labels=()):
        field = dimensions[len(key)]
        node = columns[field]
        for value in sorted(branch, key=lambda k: positions[field][k][0]):
            pos, label = positions[field][value]
            k, p = (*key, value), (*path, pos)
            captions = (*labels, "(blank)" if label is None else label)
            if len(k) == len(dimensions):
                entries.append(AxisItem(k, p, captions))
                continue
            subtotals = [x.get("t") for x in node.find(MAIN + "items") if x.get("t")]
            top = "default" in subtotals and flag(node, "subtotalTop", True)
            outline = axis == "row" and flag(node, "outline", True)
            collapsed = not flag(node.find(MAIN + "items")[pos], "sd", True)
            if outline or collapsed:
                entries.append(AxisItem(k, p, captions, "data" if top or collapsed else "header"))
            if not collapsed:
                walk(branch[value], k, p, captions)
                for subtotal in subtotals:
                    if not (outline and top and subtotal == "default"):
                        entries.append(AxisItem(k, p, captions, subtotal))

    if dimensions:
        walk(groups)
        if flag(root, "colGrandTotals" if axis == "row" else "rowGrandTotals", True):
            entries.append(AxisItem((), (), (), "grand"))
    else:
        entries.append(AxisItem((), (), ()))
    if -2 in ids:
        idx = ids.index(-2)
        expanded = []
        for entry in entries:
            for i, measure in enumerate(measures):
                pos, captions = list(entry.positions), list(entry.labels)
                pos.insert(idx, i)
                captions.insert(idx, measure.get("name"))
                expanded.append(AxisItem(entry.key, tuple(pos), tuple(captions), entry.kind, i))
        entries = sorted(expanded, key=lambda e: e.measure) if idx == 0 else expanded
    return entries


def _write_axis(root, axis, entries):
    items = root.find(MAIN + axis + "Items")
    if items is None:
        items = xml.Element(MAIN + axis + "Items")
        later = ("colFields", "colItems", "pageFields", "dataFields") if axis == "row" else ("pageFields", "dataFields")
        next(e for e in root if xml.QName(e).localname in later).addprevious(items)
    items[:] = []
    previous = ()
    for entry in entries:
        item = xml.SubElement(items, MAIN + "i")
        if entry.kind not in ("data", "header"):
            item.set("t", entry.kind)
        if entry.measure:
            item.set("i", str(entry.measure))
        path = entry.positions
        skip = 0
        while skip < min(len(path) - 1, len(previous)) and path[skip] == previous[skip]:
            skip += 1
        if skip:
            item.set("r", str(skip))
        for pos in path[skip:] or ((0,) if entry.kind == "grand" else ()):
            child = xml.SubElement(item, MAIN + "x")
            if pos:
                child.set("v", str(pos))
        previous = path
    items.set("count", str(len(items)))


def _aggregate(records, measure, kind):
    field = int(measure.get("fld"))
    if kind in ("data", "grand", "default"):
        kind = measure.get("subtotal", "sum")
    values = [rec[field][1] for rec in records if rec[field][0] == "n"]
    if kind in ("count", "countA"):
        return sum(rec[field][0] != "m" for rec in records) or None
    return aggregate_numbers(values, kind)


def aggregate_numbers(values, kind):
    if kind in ("countNums", "countNum"):
        return len(values) or None
    if not values:
        return None
    if kind == "sum":
        return sum(values)
    if kind in ("avg", "average"):
        return sum(values) / len(values)
    if kind in ("max", "min", "product"):
        return {"max": max, "min": min, "product": prod}[kind](values)
    if kind in ("stdDev", "stdDevP", "var", "varP"):
        size = len(values) - int(not kind.endswith("P"))
        if size > 0:
            mean = sum(values) / len(values)
            variance = sum((v - mean) ** 2 for v in values) / size
            return variance.sqrt() if kind.startswith("stdDev") else variance
        return None
    raise ValueError(f"Unsupported PivotTable subtotal {kind}")


def _styles(sheet, root, left, top, right, start_row, start_col):
    # Capture localized summary captions and styles before the old cells move.
    templates, suffixes, groups = {}, {}, {}
    total = root.get("grandTotalCaption")
    for i, node in enumerate(root.findall(f"{MAIN}rowItems/{MAIN}i"), start_row):
        kind = node.get("t", "data")
        depth = int(node.get("r", "0")) + len(node)
        col = min(start_col - 1, left + max(0, depth - 1))
        label = sheet.read(i, col)
        if kind == "grand":
            if label:
                total = label
        elif kind == "data":
            groups[depth] = label
        elif label and groups.get(depth):
            suffixes[kind] = str(label).removeprefix(str(groups[depth]))
        templates.setdefault((kind, depth), [sheet.style(i, c) for c in range(left, right + 1)])
    return templates, suffixes, total or "Grand Total"


def _put_row(sheet, row, left, values, styles):
    for offset, value in enumerate(values):
        style = styles[min(offset, len(styles) - 1)] if styles else None
        sheet.write(row, left + offset, value, style)


def render_view(sheet, root, fields, records, selections, report):
    columns = root.find(MAIN + "pivotFields")
    measures = root.find(MAIN + "dataFields")
    if measures is None:
        measures = []
    pages = {int(e.get("fld")): e for e in root.findall(f"{MAIN}pageFields/{MAIN}pageField")}
    positions, filters = [], {}
    for i, column in enumerate(columns):
        order, selection = _items(fields[i], column, selections.get(i), pages.get(i))
        positions.append(order)
        if selection is not None:
            filters[i] = selection
    records = [rec for rec in records if all(rec[i] in chosen for i, chosen in filters.items())]
    row_ids, col_ids = [[int(e.get("x")) for e in root.findall(f"{MAIN}{axis}Fields/{MAIN}field")]
                        for axis in ("row", "col")]
    rows = _axis(root, "row", row_ids, columns, positions, records, measures)
    cols = _axis(root, "col", col_ids, columns, positions, records, measures)
    location = root.find(MAIN + "location")
    old = range_boundaries(location.get("ref"))
    left, top, right, bottom = old
    start_row = top + int(location.get("firstDataRow", "1"))
    start_col = left + int(location.get("firstDataCol", "1"))
    templates, suffixes, grand = _styles(sheet, root, left, top, right, start_row, start_col)
    old_grand = sum(item.get("t") == "grand" for item in root.findall(f"{MAIN}rowItems/{MAIN}i"))
    new = (left, top, max(left, start_col + len(cols) - 1), max(top, start_row + len(rows) - 1))
    for r, c in sheet.cells:
        if left <= c <= new[2] and top <= r <= new[3] and (c > right or r > bottom):
            if sheet.read(r, c) is not None:
                raise ValueError(f"{root.get('name')}: expanded pivot would overwrite {sheet.name} row {r}")
    sheet.clear_excess(old, new)
    if old_grand and bottom >= start_row + old_grand:
        data_end = new[3] - sum(e.kind == "grand" for e in rows)
        sheet.changes.append(((left, start_row, right, bottom - old_grand),
                              (left, start_row, new[2], data_end)))
    location.set("ref", area(new))
    _write_axis(root, "row", rows)
    _write_axis(root, "col", cols)
    if start_row > top:
        if sheet.read(top, left) is None and start_col > left:
            label = measures[0].get("name") if len(measures) and col_ids else root.get("rowHeaderCaption", "Row Labels")
            sheet.write(top, left, label)
        if start_row - top >= 2 and sheet.read(start_row - 1, left) is None:
            sheet.write(start_row - 1, left, root.get("rowHeaderCaption", "Row Labels"))
        if start_row - top >= 2 and col_ids and sheet.read(top, start_col) is None:
            sheet.write(top, start_col, root.get("colHeaderCaption", "Column Labels"))
        for j, entry in enumerate(cols, start_col):
            labels = entry.labels
            if entry.kind == "grand":
                labels = (grand,)
            elif not labels and len(measures):
                labels = (measures[entry.measure].get("name"),)
            for k, label in enumerate(reversed(labels[:start_row - top]), 1):
                if isinstance(label, str) and not label:
                    continue
                sheet.write(start_row - k, j, label, sheet.style(start_row - k, min(j, right)))

    # Every aggregate is grouped from the original records, never from pre-aggregated subtotals.
    buckets = defaultdict(list)
    row_dims, col_dims = [[i for i in seq if i >= 0] for seq in (row_ids, col_ids)]
    for rec in records:
        ri, ci = [tuple(rec[i] for i in dims) for dims in (row_dims, col_dims)]
        for i in range(len(ri) + 1):
            for j in range(len(ci) + 1):
                buckets[ri[:i], ci[:j]].append(rec)
    for i, entry in enumerate(rows, start_row):
        header = [None] * (start_col - left)
        kind = entry.kind
        if header and kind == "grand":
            header[0] = grand
        elif header and entry.labels:
            idx = min(len(header), len(entry.labels)) - 1
            label = entry.labels[-1]
            if kind not in ("data", "header"):
                label = str(label) + suffixes.get(kind, " " + ("Total" if kind == "default" else kind))
            header[idx] = label
            if len(header) > 1:
                for j in range(idx):
                    if i == start_row or rows[i - start_row - 1].positions[:j+1] != entry.positions[:j+1]:
                        header[j] = entry.labels[j]
        values = []
        for col in cols:
            value = None
            if len(measures) and "header" not in (kind, col.kind):
                measure = measures[entry.measure if -2 in row_ids else col.measure]
                op = col.kind if kind in ("data", "grand") else kind
                value = _aggregate(buckets.get((entry.key, col.key), ()), measure, op)
                mode = measure.get("showDataAs", "normal")
                if mode != "normal" and value is not None:
                    base = {"percentOfRow": (entry.key, ()), "percentOfCol": ((), col.key),
                            "percentOfTotal": ((), ())}.get(mode)
                    if base is None:
                        raise ValueError(f"Unsupported PivotTable showDataAs {mode}")
                    denominator = _aggregate(buckets.get(base, ()), measure, op)
                    value = Decimal(value) / denominator if denominator else None
            # Excel can serialize a fractional value with 17 significant digits. Keep
            # the exact source record; write the shortest equivalent displayed number.
            if isinstance(value, Decimal) and value != value.to_integral_value():
                value = Decimal(str(float(value)))
            values.append(value)
        key = ("data" if kind == "header" else kind, len(entry.positions))
        if kind == "grand":
            key = ("grand", 1)
        _put_row(sheet, i, left, header + values, templates.get(key, []))
    report["pivots"].append({"sheet": sheet.name, "name": root.get("name"), "range": location.get("ref"),
                             "records": len(records)})
