"""Compare native category/value references, cache points and source coverage."""
from decimal import Decimal, InvalidOperation

from openpyxl.utils import get_column_letter, quote_sheetname

from .AuditLayout import match_area
from .AuditFormula import Error, Unknown, bounds, display, equal
from .WorkbookXml import children, first, local


_ROLES = {"cat": "categories", "xVal": "categories", "val": "values", "yVal": "values", "bubbleSize": "bubble_size"}


def coordinate(row, column):
    return get_column_letter(column) + str(row)


def _reference(sheet, area):
    left, top, right, bottom = area
    return f"{quote_sheetname(sheet)}!{coordinate(top, left)}:{coordinate(bottom, right)}"


def _check_points(cache, count, expected, report, where, numeric):
    size = first(cache, "ptCount")
    if size is not None and size.get("val") != str(count):
        report["issues"].append(dict(where, code="chart_cache_count", expected=count, actual=size.get("val")))
    indices = set()
    for point in children(cache, "pt"):
        index = int(point.get("idx", -1))
        if index in indices or not 0 <= index < count:
            report["issues"].append(dict(where, code="chart_cache_index", index=index))
            continue
        indices.add(index)
        node = first(point, "v")
        raw = node.text if node is not None else None
        source, value = expected.pop(index, (None, None))
        if raw in (None, "") and value in (None, ""):
            continue
        if numeric and isinstance(value, Decimal):
            try:
                matches = equal(value, Decimal(raw or ""))
            except InvalidOperation:
                matches = False
        else:
            matches = display(value) == raw
        if not matches:
            report["issues"].append(dict(where, code="chart_cache_value", index=index, source=source,
                                         expected=display(value), actual=raw))
    for index, (source, value) in expected.items():
        # Excel leaves holes for blanks and intentional #N/A gaps.
        if value not in (None, "", Error("#N/A")):
            report["issues"].append(dict(where, code="chart_cache_missing_point", index=index, source=source,
                                         expected=display(value)))
    return len(indices)


def _cache(data, source, area, calc, report, where):
    left, top, right, bottom = area
    count = max(bottom - top, right - left) + 1
    numeric = local(data.tag) == "numRef"
    cache = first(data, "numCache" if numeric else "strCache")
    if cache is None:
        report["issues"].append(dict(where, code="chart_cache_missing"))
        return 0
    values = calc.values[source]
    if count > len(values):
        keys = ((r, c) for r, c in values if top <= r <= bottom and left <= c <= right)
    else:
        keys = ((r, c) for r in range(top, bottom + 1) for c in range(left, right + 1))
    expected = {r - top + c - left: (coordinate(r, c), values.get((r, c))) for r, c in keys}
    return _check_points(cache, count, expected, report, where, numeric)


def _extent(sheet, area):
    left, top, right, bottom = area
    if left != right:
        return None
    for kind in ("tables", "blocks"):
        for item in sheet.get(kind, ()):
            if item.get("range"):
                a, b, c, d = bounds(item["range"])
                if a <= left <= c and b <= top <= d:
                    return b, d - item.get("total_rows", 0)
    return None


def _tail(calc, sheet, area):
    left, top, right, bottom = area
    values = calc.values[sheet]
    if left == right:
        while values.get((bottom + 1, left)) not in (None, ""):
            bottom += 1
    else:
        while values.get((top, right + 1)) not in (None, ""):
            right += 1
    return left, top, right, bottom


def _scope(calc, sheet, role, source, area, baseline, current, expected, report, where, layout):
    original = expected.get("expected_" + role, expected.get(role))
    scope = expected.get("scope")
    if original:
        original_sheet, previous = calc.resolve(original, sheet)
        target = previous
        before = _extent(baseline.get(original_sheet, {}), previous)
        now = _extent(current.get(source, {}), previous)
        matched = match_area(layout, original_sheet, previous)
        if "expected_" + role not in expected and scope != "fixed":
            left, top, right, bottom = previous
            if matched and left == right:
                old, new, columns = matched
                if left not in columns and (len(columns) < old[2] - old[0] + 1 or new != old):
                    report["unverified"].append(dict(where, code="chart_scope", previous=original))
                    return
                x = columns.get(left, left)
                start, stop = top + new[1] - old[1], bottom + new[1] - old[1]
                if scope in ("full", "rolling") or (top == old[1] and bottom == old[3]):
                    stop = new[3]
                    if scope == "rolling":
                        start = max(new[1], stop - expected.get("window", bottom - top + 1) + 1)
                    elif scope == "full":
                        start = new[1]
                target = x, start, x, stop
            elif now and (scope in ("full", "rolling") or
                        (before and before[1] == bottom and before[0] == now[0] and top <= before[0] + 1)):
                start = max(now[0] + 1, now[1] - bottom + top) if scope == "rolling" else top
                target = left, start, right, now[1]
            elif scope in ("full", "rolling"):
                target = _tail(calc, original_sheet, previous)
                if scope == "rolling":
                    target = (left + target[2] - right, top + target[3] - bottom, target[2], target[3])
        if source != original_sheet or area != target:
            report["issues"].append(dict(where, code="chart_reference", expected=_reference(original_sheet, target)))
    elif role != "bubble_size" and scope != "fixed":
        # A shorter series alone does not establish whether it is a deliberate subset.
        extent = _extent(current.get(source, {}), area)
        tail = _tail(calc, source, area)
        if extent and area[3] <= extent[1]:
            tail = area[:3] + (min(extent[1], tail[3]),)
        if tail != area:
            report["unverified"].append(dict(where, code="chart_scope", contiguous=_reference(source, tail)))


def audit_chart(book, chart, sheet, calc, baseline, current, template, report, layout):
    """Return native series evidence, preserving both unsupported and deliberately blank series."""
    part = chart["part"]
    if part not in book.parts:
        report["issues"].append(dict(sheet=sheet, chart=part, code="chart_part_missing"))
        return []
    traces = []
    original = template.get("series", ())
    for index, series in enumerate(book.read(part).iter("{*}ser")):
        expected = original[index] if index < len(original) else {}
        context = dict(sheet=sheet, chart=part, series=index + 1)
        trace = dict(context)
        for node in series:
            role = _ROLES.get(local(node.tag))
            if not role:
                continue
            for data in node:
                ref = first(data, "f")
                formula = ref.text if ref is not None else None
                where = dict(context, role=role, reference=formula)
                trace[role] = dict(reference=formula)
                if local(data.tag) in ("numLit", "strLit"):
                    trace[role]["literal_points"] = len(children(data, "pt"))
                    continue
                if local(data.tag) not in ("strRef", "numRef") or not formula:
                    report["unverified"].append(dict(where, code="chart_data", kind=local(data.tag)))
                    continue
                try:
                    source, area = calc.resolve(formula, sheet)
                    a, b, c, d = area
                    if (a != c and b != d) or c < a or d < b:
                        raise Unknown("Non-linear chart source")
                    trace[role]["points"] = _cache(data, source, area, calc, report, where)
                    trace[role]["length"] = max(d - b, c - a) + 1
                    _scope(calc, sheet, role, source, area, baseline, current, expected, report, where, layout)
                except (ValueError, TypeError) as error:
                    report["unverified"].append(dict(where, code="chart_reference", reason=str(error)))
        for role in ("categories", "values"):
            if expected.get("expected_" + role, expected.get(role)) and not trace.get(role, {}).get("reference"):
                report["issues"].append(dict(context, role=role, code="chart_reference_missing"))
        lengths = {trace[k]["length"] for k in ("categories", "values") if "length" in trace.get(k, {})}
        if len(lengths) > 1:
            report["issues"].append(dict(context, code="chart_lengths", lengths=sorted(lengths)))
        traces.append(trace)
    for i in range(len(traces), len(chart.get("series", ()))):
        report["unverified"].append(dict(sheet=sheet, chart=part, series=i + 1, code="extended_chart"))
    return traces
