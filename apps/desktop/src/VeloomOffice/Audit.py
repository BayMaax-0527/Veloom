"""Read-only final-file checks for Excel replication."""
import json
from decimal import Decimal
from pathlib import Path
from zipfile import ZipFile

from openpyxl.formula.tokenizer import Tokenizer, TokenizerError
from openpyxl.utils import get_column_letter, column_index_from_string

from .Anatomy import inspect_xlsx_anatomy
from .AuditCharts import audit_chart, coordinate
from .AuditDisplay import SheetDisplay
from .AuditLayout import align_blocks, relocate
from .AuditPivot import audit_native
from .AuditFormula import Calculation, Error, bounds, cell_value, display, equal
from .FormulaCensus import formula_pattern
from .WorkbookXml import WorkbookXml, enabled, first


def _protected(sheet):
    return enabled(sheet.get("protection", {}).get("sheet"))


def _read(book, sheet, calc, report):
    name, part = sheet["name"], sheet["part"]
    values, formulas = calc.values[name], calc.formulas[name]
    summary = dict(name=name, protected=_protected(sheet), locked_cells=0, unlocked_cells=0,
                   hidden_formulas=0, numeric_cells=0, formulas=0, matched=0, missing_cache=0,
                   unverified=0, intentional_errors=[], series=[])
    report["sheets"].append(summary)
    if not part or part not in book.parts or sheet.get("kind") == "chartsheet":
        return summary
    screen = SheetDisplay(book, part)
    for number, row, cells in book.iter_rows(part):
        for cell in cells:
            key = number, cell["column"]
            style = screen.style(cell, row)
            if summary["protected"]:
                summary["locked_cells" if style["locked"] else "unlocked_cells"] += 1
                if cell["formula"] and style["hidden"]:
                    summary["hidden_formulas"] += 1
            if cell["formula"]:
                formulas[key] = cell["formula"]
                summary["formulas"] += 1
                if cell["formula"] == "=" and cell["formula_attrs"].get("t") != "dataTable":
                    report["issues"].append(dict(sheet=name, cell=cell["cell"], code="empty_formula"))
                if not cell["has_v"] or cell["value"] is None:
                    summary["missing_cache"] += 1
                    report["issues"].append(dict(sheet=name, cell=cell["cell"], code="cache_missing",
                                                 formula=cell["formula"]))
                elif cell["type"] in ("inlineStr", "s"):
                    report["issues"].append(dict(sheet=name, cell=cell["cell"], code="cache_type", actual=cell["type"]))
            elif cell["value"] is None:
                continue
            try:
                value = cell_value(cell, calc.epoch)
            except (ArithmeticError, TypeError, ValueError) as error:
                report["issues"].append(dict(sheet=name, cell=cell["cell"], code="invalid_value",
                                             value=cell["raw"], type=cell["type"], reason=str(error)))
                value = Error("#VALUE!")
            values[key] = value
            if isinstance(value, Decimal):
                summary["numeric_cells"] += 1
                if not enabled(row.get("hidden")):
                    try:
                        risk = screen.measure(key, value, style, calc.epoch)
                    except (ArithmeticError, ValueError) as error:
                        report["unverified"].append(dict(sheet=name, cell=cell["cell"], code="number_format",
                                                         reason=str(error), number_format=style["num_fmt"]))
                    else:
                        if risk:
                            report["warnings"].append(dict(sheet=name, cell=cell["cell"], code="column_width", **risk))
    for array in sheet.get("arrays", ()):
        if not array.get("range"):
            continue
        left, top, right, bottom = bounds(array["range"])
        width, size = right - left + 1, (right - left + 1) * (bottom - top + 1)
        # A declared spill may be much larger than the physically stored cells.
        if size > len(values):
            points = ((r, c) for r, c in values if top <= r <= bottom and left <= c <= right)
        else:
            points = ((r, c) for r in range(top, bottom + 1) for c in range(left, right + 1))
        cached = {0}  # The anchor was checked as a formula above.
        for r, c in points:
            calc.spills[name].add((r, c))
            if values.get((r, c)) is not None:
                cached.add((r - top) * width + c - left)
        if len(cached) < size:
            dr, dc = divmod(next(i for i in range(size) if i not in cached), width)
            report["issues"].append(dict(sheet=name, cell=array["cell"], code="array_cache_missing",
                                         missing=coordinate(top + dr, left + dc), count=size - len(cached),
                                         range=array["range"]))
    return summary


def _audit_cells(calc, sheet, expected, summary, report):
    name = sheet["name"]
    allowed = {(e["cell"], e["value"]) for e in expected.get("allowed_errors", ())}
    values = calc.values[name]
    arrays = {a["cell"]: a for a in sheet.get("arrays", ())}
    for key, value in values.items():
        formula = calc.formulas[name].get(key)
        if not formula and not isinstance(value, Error):
            continue
        cell = coordinate(*key)
        where = dict(sheet=name, cell=cell, formula=formula)
        result = None
        if formula and cell not in arrays:
            try:
                result = calc.result(name, key)
            except (ArithmeticError, ValueError, TypeError, IndexError, RecursionError, TokenizerError) as error:
                report["unverified"].append(dict(where, code="formula", reason=str(error)))
                summary["unverified"] += 1
        if isinstance(value, Error):
            intentional = (cell, value.code) in allowed or (result == value and result.intentional)
            if intentional:
                summary["intentional_errors"].append(dict(cell=cell, value=value.code))
            else:
                report["issues"].append(dict(where, code="cell_error", value=value.code))
        if not formula:
            continue
        if cell in arrays:
            array = arrays[cell]
            report["unverified"].append(dict(where, code="array_formula", range=array.get("range")))
            summary["unverified"] += 1
            continue
        if value is None or result is None:
            continue
        if equal(result, value):
            summary["matched"] += 1
        else:
            report["issues"].append(dict(where, code="cache_mismatch", expected=display(result), actual=display(value),
                                         expected_type=type(result).__name__, actual_type=type(value).__name__))


def _count(sheet):
    return dict(sheets=1, blocks=len(sheet.get("blocks", ())), tables=len(sheet.get("tables", ())),
                metrics=sum(len(b.get("metrics", ())) for b in sheet.get("blocks", ())),
                charts=len(sheet.get("charts", ())), pivots=len(sheet.get("pivots", ())),
                series=sum(len(c.get("series", ())) for c in sheet.get("charts", ())),
                formulas=sheet.get("formula_count", sum(r.get("count", 1) for r in sheet.get("formula_rules", ()))))


def _claim(report, kind, covered, **where):
    if covered:
        report["coverage"][kind]["covered"] += 1
    else:
        report["unclaimed"].append(dict(kind=kind, **where))


def _resizes(baseline, current):
    # Only pair matching native tables. This translates structural expectations
    # without inferring a business row count from the output.
    changes = {}
    for name, sheet in baseline.items():
        tables = {t["name"]: t for t in current.get(name, {}).get("tables", ())}
        for source in sheet.get("tables", ()):
            result = tables.get(source["name"])
            if not result:
                continue
            old, new = bounds(source["range"]), bounds(result["range"])
            if old[:3] == new[:3] and old[3] != new[3]:
                changes.setdefault(name, []).append(dict(table=source["name"], before=source["range"],
                    after=result["range"], start=old[1] + source.get("header_rows", 1),
                    end=old[3] - source.get("total_rows", 0), delta=new[3] - old[3]))
    return changes


def _translate(ref, name, resizes, layout):
    moved = relocate(ref, name, layout)
    if moved is not None:
        return moved
    if not resizes.get(name):
        return ref
    try:
        a, b, c, d = bounds(ref)
    except ValueError:
        return ref
    if d == 1048576:
        return ref
    for change in resizes[name]:
        left, _, right, _ = bounds(change["before"])
        if not left <= a <= c <= right:
            continue
        start, end, delta = change["start"], change["end"], change["delta"]
        if b > end:
            b, d = b + delta, d + delta
        elif b <= start and d == end:
            d += delta
        elif d > end:
            d += delta
        else:
            continue
        def shifted(cell, row, col):
            letter = get_column_letter(col)
            prefix = "$" if cell.startswith("$") else ""
            return prefix + letter + ("$" if "$" in cell[1:] else "") + str(row)
        first_cell, sep, last_cell = ref.partition(":")
        return shifted(first_cell, b, a) + (":" + shifted(last_cell, d, c) if sep else "")
    return ref


def _expected_pattern(rule, name, resizes, layout):
    if not rule.get("anchor"):
        return rule.get("pattern")
    anchor = _translate(rule["anchor"], name, resizes, layout)
    try:
        tokens = Tokenizer(rule["formula"]).items
    except (TokenizerError, IndexError, ValueError):
        return rule.get("pattern")
    for token in tokens:
        if token.subtype == "RANGE":
            owner, sep, ref = token.value.rpartition("!")
            sheet = owner.strip("'").replace("''", "'") if sep else name
            token.value = owner + sep + _translate(ref, sheet, resizes, layout)
    return formula_pattern("=" + "".join(t.value for t in tokens), anchor)


def _protection(name, expected, actual, report, layout):
    if "protection" not in expected:
        return
    if _protected(expected) != _protected(actual):
        report["issues"].append(dict(sheet=name, code="sheet_protection", expected=_protected(expected),
                                     actual=_protected(actual)))
    if not _protected(expected):
        return
    if _protected(actual):
        # ECMA-376 CT_SheetProtection defaults. True prohibits the operation.
        prohibited = ("formatCells", "formatColumns", "formatRows", "insertColumns", "insertRows",
                      "insertHyperlinks", "deleteColumns", "deleteRows", "sort", "autoFilter", "pivotTables")
        for key in (*prohibited, "objects", "scenarios", "selectLockedCells", "selectUnlockedCells"):
            before, after = [enabled(s["protection"].get(key, key in prohibited)) for s in (expected, actual)]
            if before != after:
                report["issues"].append(dict(sheet=name, code="sheet_permission", permission=key,
                                             expected_allowed=not before, actual_allowed=not after))
    for field in ("default_locked", "locked_ranges", "protected_ranges"):
        before, after = expected.get(field), actual.get(field)
        if before and field in ("locked_ranges", "protected_ranges"):
            before = [dict(x, range=_translate(x["range"], name, report["table_resizes"], layout)) for x in before]
        if before is not None and before != after:
            report["issues"].append(dict(sheet=name, code=field, expected=before, actual=after))


def _objects(name, expected, actual, report, layout):
    for kind in ("tables", "pivots"):
        found = {obj["name"] for obj in actual.get(kind, ())}
        for obj in expected.get(kind, ()):
            _claim(report, kind, obj["name"] in found, sheet=name, name=obj["name"], range=obj.get("range"))
    for source in expected.get("blocks", ()):
        match = layout.get(name, {}).get(source["range"])
        _claim(report, "blocks", bool(match), sheet=name, range=source["range"])
        columns = {column_index_from_string(m["column"]): m for m in match[0]["metrics"]} if match else {}
        for metric in source.get("metrics", ()):
            index = column_index_from_string(metric["column"])
            target = columns.get(match[3].get(index)) if match else None
            where = dict(sheet=name, range=source["range"], column=metric["column"], sources=metric.get("sources"))
            if match and not target and index in columns and index not in match[3].values():
                # A renamed or ambiguous header needs evidence, not a forced old column.
                report["unverified"].append(dict(where, code="metric_path", expected=metric["path"],
                                                 candidate=columns[index].get("path")))
                continue
            _claim(report, "metrics", target is not None, **where, path=metric["path"])
            if target:
                if (metric.get("number_formats") and target.get("number_formats") and
                        metric["number_formats"] != target["number_formats"]):
                    report["warnings"].append(dict(where, code="metric_number_formats",
                                                   expected=metric["number_formats"], actual=target["number_formats"]))
                if metric.get("unit") and metric["unit"] != target.get("unit"):
                    report["issues" if target.get("unit") else "unverified"].append(dict(
                        where, code="metric_unit", expected=metric["unit"], actual=target.get("unit")))
    charts = actual.get("charts", ())
    pairs = _chart_pairs(expected.get("charts", ()), charts)
    for i, source in enumerate(expected.get("charts", ())):
        where = dict(sheet=name, chart=source.get("part"), title=source.get("title"))
        _claim(report, "charts", i in pairs, **where)
        series = charts[pairs[i]].get("series", ()) if i in pairs else ()
        for j, entry in enumerate(source.get("series", ())):
            _claim(report, "series", j < len(series), **where, series=j + 1, values=entry.get("values"))


def _chart_pairs(expected, actual):
    # Renumbered ZIP parts are common after save. Match titles and drawing
    # anchors first so a removed chart does not shift every later comparison.
    available = list(range(len(actual)))
    pairs = {}
    for key in ("title", "anchor"):
        for i, item in enumerate(expected):
            if i not in pairs and item.get(key):
                j = next((j for j in available if actual[j].get(key) == item[key]), None)
                if j is not None:
                    available.remove(j)
                    pairs[i] = j
    pairs.update(zip([i for i in range(len(expected)) if i not in pairs], available))
    return pairs


def _formulas(name, expected, calc, report, layout):
    formulas = calc.formulas.get(name, {})
    seen = set()
    resizes = report["table_resizes"]
    for rule in [*expected.get("formula_rules", ()), *expected.get("formula_exceptions", ())]:
        pattern = _expected_pattern(rule, name, resizes, layout)
        for span in rule.get("ranges") or [rule.get("cell") or rule.get("anchor")]:
            span = _translate(span, name, resizes, layout)
            left, top, right, bottom = bounds(span)
            for row in range(top, bottom + 1):
                for col in range(left, right + 1):
                    key = row, col
                    if key in seen:
                        continue
                    seen.add(key)
                    cell, formula = coordinate(*key), formulas.get(key)
                    _claim(report, "formulas", bool(formula), sheet=name, cell=cell, formula=rule.get("formula"))
                    report["coverage"]["formulas"]["required"] += 1
                    if formula and pattern and pattern != formula_pattern(formula, cell):
                        report["issues"].append(dict(sheet=name, cell=cell, code="formula_rule", actual=formula,
                                                     expected_pattern=pattern))


def audit_xlsx_completeness(xlsx_path, expected_census=None, *, require_full_calc=False):
    """Read the final ZIP without saving, executing macros or dereferencing external data.

    Supply inspect_xlsx_anatomy(original) or its JSON path to check coverage. On a
    copy, individual series may declare scope='fixed', 'rolling' or 'full', or
    expected_categories / expected_values with the intended current references.
    A sheet may list allowed_errors=[{'cell': 'B3', 'value': '#N/A'}].
    Set require_full_calc=True for final deliveries requiring full recalculation on open.
    issues are concrete discrepancies; unclaimed are missing baseline objects;
    unverified retains unknown expressions/scopes; warnings include estimated widths.
    """
    if isinstance(expected_census, (str, Path)):
        expected_census = json.loads(Path(expected_census).read_text(encoding="utf-8-sig"))
    source = inspect_xlsx_anatomy(xlsx_path)
    baseline = {s["name"]: s for s in (expected_census or {}).get("sheets", ())}
    current = {s["name"]: s for s in source["sheets"]}
    resizes = _resizes(baseline, current)
    layout = align_blocks(baseline, current, lambda ref, name: _translate(ref, name, resizes, {}))
    coverage = {key: dict(actual=0, expected=0, covered=0) for key in _count({})}
    coverage["formulas"]["required"] = 0
    report = dict(coverage=coverage, table_resizes=resizes, sheets=[], issues=[], unclaimed=[], unverified=[], warnings=[],
                  baseline=expected_census is not None)
    for sheet in current.values():
        for kind, count in _count(sheet).items():
            coverage[kind]["actual"] += count
    for problem in source.get("broken_links", ()):
        report["issues"].append(dict(problem, code="broken_link"))
    for warning in source.get("warnings", ()):
        report["warnings"].append(dict(code="anatomy", detail=warning))
    with ZipFile(xlsx_path) as archive:
        book = WorkbookXml(archive)
        calc = Calculation(book)
        settings = first(book.root, "calcPr")
        report["full_calc_on_load"] = settings is not None and enabled(settings.get("fullCalcOnLoad"))
        if not report["full_calc_on_load"] and (require_full_calc or coverage["formulas"]["actual"]):
            report["issues" if require_full_calc else "warnings"].append(dict(
                code="full_calc_on_load", expected=True, actual=False,
                detail="Opening this file may not recalculate all formulas. Check final delivery settings."))
        summaries = {name: _read(book, sheet, calc, report) for name, sheet in current.items()}
        for name, sheet in current.items():
            expected, summary = baseline.get(name, {}), summaries[name]
            _audit_cells(calc, sheet, expected, summary, report)
            templates = expected.get("charts", ())
            charts = sheet.get("charts", ())
            matched = {j: templates[i] for i, j in _chart_pairs(templates, charts).items()}
            for index, chart in enumerate(charts):
                template = matched.get(index, {})
                summary["series"].extend(audit_chart(book, chart, name, calc, baseline, current, template, report, layout))
        audit_native(book, source, expected_census or {}, current, calc, report)
        for name, expected in baseline.items():
            for kind, count in _count(expected).items():
                coverage[kind]["expected"] += count
            _claim(report, "sheets", name in current, sheet=name)
            _objects(name, expected, current.get(name, {}), report, layout)
            _formulas(name, expected, calc, report, layout)
            if name in current:
                _protection(name, expected, current[name], report, layout)
    return report
