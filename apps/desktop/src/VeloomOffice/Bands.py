"""Resize an openpyxl detail band in place, keeping references in workbook coordinates."""

import re
from copy import copy
from dataclasses import dataclass, field

from openpyxl.formula.tokenizer import Tokenizer, TokenizerError
from openpyxl.formula.translate import Translator, TranslatorError
from openpyxl.utils import column_index_from_string, range_boundaries
from openpyxl.worksheet.cell_range import MultiCellRange
from openpyxl.worksheet.formula import ArrayFormula, DataTableFormula

from .ChartCaches import refresh_chart_caches


_LAST_ROW = 1048576
_CELL = r"(\$?[A-Z]{1,3}\$?|\$?)([1-9]\d*)"
_AREA = re.compile(_CELL + "(?::" + _CELL + ")?", re.I)
_QUALIFIER = r"(?:'(?:[^']|'')*'|[^'!:]+)!"
_REFERENCE = re.compile(
    r"(@?)(" + _QUALIFIER + r")?(\$?[A-Z]{0,3}\$?[1-9]\d*)"
    r"(?::(" + _QUALIFIER + r")?(\$?[A-Z]{0,3}\$?[1-9]\d*))?(#?)", re.I
)


@dataclass
class BandShift:
    """A structural edit at the tail of one band. Dollar signs control copying, not row edits."""

    sheet: str
    start_row: int
    template_row_count: int
    target_row_count: int
    warnings: list[str] = field(init=False, default_factory=list)

    def __post_init__(self):
        self.end = self.start_row + self.template_row_count - 1
        self.delta = self.target_row_count - self.template_row_count
        self.last = self.end + self.delta
        if self.start_row < 1 or self.template_row_count < 0 or self.target_row_count < 0:
            raise ValueError("Invalid detail row coordinates")
        if max(self.end, self.last) > _LAST_ROW:
            raise ValueError("Detail rows exceed Excel's row limit")

    def row(self, number):
        if number > self.end:
            if number + self.delta > _LAST_ROW:
                raise ValueError("Row shift exceeds Excel's row limit")
            return number + self.delta
        if number <= self.last:
            return number
        return None

    def ref(self, text: str, *, extend=True) -> str | None:
        """Rewrite an unqualified local A1 range. Return None when the whole range was removed."""
        match = _AREA.fullmatch(text)
        if not match or not self.delta:
            return text
        a, first, b, second = match.groups()
        if second is None and not a.strip("$"):
            return text  # a numeric literal
        if any(column_index_from_string(col.strip("$")) > 16384
               for col in (a, b) if col and col.strip("$")):
            return text  # a name, not an Excel column
        lo, hi = int(first), int(second or first)
        if max(lo, hi) > _LAST_ROW:
            return text
        reversed_rows = lo > hi
        if reversed_rows:
            lo, hi = hi, lo
        if self.delta > 0:
            # As in OfficeWorksheetStructure, shift the lower block, preserving full-column rules.
            # Additionally a range spanning the complete detail band grows with that band.
            covers_band = (extend and second and lo <= self.start_row and hi == self.end)
            top = self.row(lo)
            bottom = hi if hi == _LAST_ROW and second else self.row(hi)
            if covers_band:
                bottom = self.last
        else:
            # OfficeFormulaReferences.adjustRangeRows: clip a partially deleted boundary.
            top = self.row(lo) or self.last + 1
            bottom = self.row(hi) or self.last
            if top > bottom:
                return None
        if reversed_rows:
            top, bottom = bottom, top
        return f"{a}{top}" + (f":{b}{bottom}" if second else "")

    def _token(self, text, owner, detail_row):
        m = _REFERENCE.fullmatch(text)
        if not m:
            return text
        at, prefix, left, other, right, suffix = m.groups()
        for qualifier in (prefix, other or prefix):
            title = qualifier[:-1].strip("'").replace("''", "'") if qualifier else owner
            if title.casefold() != self.sheet.casefold():
                return text
        # A running total ending on its own row is not a full-band denominator.
        running = (detail_row == self.end and right and not re.search(r"\$\d+$", right))
        before = left + (":" + right if right else "")
        after = self.ref(before, extend=not running)
        if after is None:
            self.warnings.append(f"{owner}: deleted reference {text}")
            return "#REF!"
        if other:
            after = after.replace(":", ":" + other, 1)
        return at + (prefix or "") + after + suffix

    def formula(self, text: str, owner: str, *, detail_row=None, copy_rows=None) -> str:
        """Accept formula text with or without '='. Leave strings and unrelated names untouched."""
        if not text or not self.delta:
            return text
        body = text.removeprefix("=")
        # The openpyxl tokenizer predates the dynamic-array spill operator.
        marker = "\uE000"
        while marker in body:
            marker += "\uE000"
        source = re.sub(r"(?<=\d)#(?=$|[\s,:;)\-+/*^&=<>])", marker, body)
        try:
            tokens = Tokenizer("=" + source).items
        except TokenizerError:
            self.warnings.append(f"{owner}: could not parse {text}")
            return text
        changed = False
        for token in tokens:
            if token.subtype == "RANGE":
                old = token.value.replace(marker, "#")
                if copy_rows is None:
                    token.value = self._token(old, owner, detail_row)
                else:
                    # Translate relative references only; @ and spill suffixes are not A1 coordinates.
                    operand = old.removeprefix("@").removesuffix("#")
                    translated = Translator.translate_range(operand, copy_rows, 0)
                    token.value = ("@" if old.startswith("@") else "") + translated + ("#" if old.endswith("#") else "")
                changed |= token.value != old
        if not changed:
            return text
        return ("=" if text.startswith("=") else "") + "".join(
            token.value.replace(marker, "#") for token in tokens
        )



def _ranges(value, shift):
    """Update each member separately; openpyxl collapses single-cell ranges to one coordinate."""
    result = []
    for area in value.ranges:
        text = area.coord
        if shift.template_row_count == 1 and area.min_row == area.max_row == shift.start_row and ":" not in text:
            text += ":" + text
        new = shift.ref(text)
        if new:
            result.append(new)
    return result


def _sort(state, shift):
    if state is not None:
        new = shift.ref(state.ref) if state.ref else None
        if not new:
            return None
        state.ref = new
        kept = []
        for condition in state.sortCondition:
            new = shift.ref(condition.ref)
            if new:
                condition.ref = new
                kept.append(condition)
        state.sortCondition = kept
    return state


def _filter(auto_filter, shift):
    if auto_filter and auto_filter.ref:
        auto_filter.ref = shift.ref(auto_filter.ref)
        auto_filter.sortState = _sort(auto_filter.sortState, shift)


def _rules(ws, shift):
    local = ws.title == shift.sheet
    if local:
        _filter(ws.auto_filter, shift)
    for table in list(ws.tables.values()):
        if local:
            new = shift.ref(table.ref)
            if not new:
                del ws.tables[table.name]
                continue
            table.ref = new
            _filter(table.autoFilter, shift)
            table.sortState = _sort(table.sortState, shift)
        for column in table.tableColumns:
            for formula in (column.calculatedColumnFormula, column.totalsRowFormula):
                if formula and formula.attr_text:
                    formula.attr_text = shift.formula(formula.attr_text, ws.title)
    if ws.data_validations:
        validations = ws.data_validations.dataValidation
        for rule in list(validations):
            if local:
                ranges = _ranges(rule.sqref, shift)
                if not ranges:
                    validations.remove(rule)
                    continue
                rule.sqref = " ".join(ranges)
            for field_name in ("formula1", "formula2"):
                value = getattr(rule, field_name)
                if value:
                    setattr(rule, field_name, shift.formula(value, ws.title))

    # sqref participates in the key hash, so rebuild the ordered mapping after changing it.
    mapping = ws.conditional_formatting._cf_rules
    pairs = list(mapping.items())
    mapping.clear()
    for key, rules in pairs:
        if local:
            ranges = _ranges(key.sqref, shift)
            if not ranges:
                continue
            key.sqref = " ".join(ranges)
        for rule in rules:
            rule.formula = [shift.formula(item, ws.title) for item in rule.formula]
            for group in (rule.colorScale, rule.dataBar, rule.iconSet):
                if group:
                    for item in group.cfvo:
                        if item.type == "formula" and item.val:
                            item.val = shift.formula(item.val, ws.title)
        mapping.setdefault(key, []).extend(rules)
    if local:
        if ws.print_area:
            ws.print_area = _ranges(ws._print_area, shift)
        if ws.print_title_rows:
            ws.print_title_rows = shift.ref(ws.print_title_rows)
        for brk in list(ws.row_breaks.brk):
            row = shift.row(brk.id)
            if row is None:
                ws.row_breaks.brk.remove(brk)
            else:
                brk.id = row


def series_range(bounds, first, end, last, policy):
    """A fixed series or rolling window is a business decision, not inferred from $ signs."""
    scope = policy.get("scope") if isinstance(policy, dict) else policy
    left, top, right, bottom = bounds
    if left != right or not (first <= top <= bottom <= end):
        return None
    if scope == "fixed":
        return bounds
    if last < first:
        return None
    if scope == "full":
        return left, first, right, last
    if scope == "rolling":
        width = policy.get("window") if isinstance(policy, dict) else None
        size = int(width) if width is not None else bottom - top + 1
        if size < 1:
            raise ValueError("Expected a positive rolling window")
        return left, max(first, last - size + 1), right, last
    return None


def _chart_refs(chart, scopes):
    for group in chart._charts:
        for series in group.series:
            error = getattr(series, "errBars", None)
            values = getattr(series.val or series.yVal, "numRef", None)
            policy = scopes.get(getattr(values, "f", None))
            for data in (series.cat, series.val, series.xVal, series.yVal, series.bubbleSize,
                         series.tx, getattr(error, "plus", None), getattr(error, "minus", None)):
                for key in ("numRef", "strRef", "multiLvlStrRef"):
                    value = getattr(data, key, None)
                    if value is not None:
                        yield value, data is not series.tx, policy if data is not series.tx else None
        title = getattr(getattr(group.title, "tx", None), "strRef", None)
        if title is not None:
            yield title, False, None


def _objects(ws, shift, scopes):
    for chart in ws._charts:
        for ref, series_data, policy in _chart_refs(chart, scopes):
            after = None
            if policy and ref.f:
                name, sep, coords = ref.f.rpartition("!")
                owner = name.strip("'").replace("''", "'") if sep else ws.title
                match = _AREA.fullmatch(coords)
                if match and owner.casefold() == shift.sheet.casefold():
                    target = series_range(range_boundaries(coords), shift.start_row, shift.end, shift.last, policy)
                    if target:
                        after = name + sep + match[1] + str(target[1]) + ":" + (match[3] or match[1]) + str(target[3])
            explicit = after is not None
            if not explicit:
                after = shift.formula(ref.f, ws.title)
            # Reference(min_row=n, max_row=n) serializes a one-point series as a single cell.
            # Expand that data vector while keeping single-cell series titles scalar.
            if not explicit and series_data and shift.template_row_count == 1 and shift.delta > 0:
                match = _REFERENCE.fullmatch(ref.f or "")
                if match and not match.group(5) and not match.group(6):
                    colrow = match.group(3)
                    cell = _AREA.fullmatch(colrow)
                    if cell and int(cell.group(2)) == shift.start_row:
                        candidate = ref.f + ":" + colrow
                        expanded = shift.formula(candidate, ws.title)
                        if expanded != candidate:
                            after = expanded
            if ref.f == after:
                continue
            ref.f = after
            # Retain number formats but discard the old values until finalization.
            for key in ("numCache", "strCache", "multiLvlStrCache"):
                cache = getattr(ref, key, None)
                if cache is not None:
                    cache.ptCount = 0
                    if hasattr(cache, "pt"):
                        cache.pt = []
                    else:
                        cache.lvl = []
    if ws.title == shift.sheet:
        for obj in [*ws._charts, *ws._images]:
            anchor = obj.anchor
            if isinstance(anchor, str):
                obj.anchor = shift.ref(anchor) or re.sub(r"\d+$", str(shift.last + 1), anchor)
            else:
                for point in (getattr(anchor, "_from", None), getattr(anchor, "to", None)):
                    if point is not None:
                        point.row = (shift.row(point.row + 1) or shift.last + 1) - 1


def _formulas(ws, shift):
    local = ws.title == shift.sheet
    for cell in ws._cells.values():
        if local and shift.last < cell.row <= shift.end:
            continue
        if cell.data_type == "f":
            value = cell.value
            if isinstance(value, (ArrayFormula, DataTableFormula)):
                if local:
                    value.ref = shift.ref(value.ref) or cell.coordinate
                if isinstance(value, ArrayFormula):
                    value.text = shift.formula(value.text, ws.title)
                else:
                    value.r1 = shift.formula(value.r1, ws.title)
                    value.r2 = shift.formula(value.r2, ws.title)
            else:
                # Shared formulas are already expanded into per-cell A1 formulas by openpyxl.
                after = shift.formula(value, ws.title, detail_row=cell.row if local else None)
                if after != value:
                    cell.value = after
        link = cell.hyperlink
        if link and link.location:
            link.location = shift.formula(link.location, ws.title)
    for name in ws.defined_names.values():
        name.attr_text = shift.formula(name.attr_text, ws.title)


def _copy_formula(source, cell, shift):
    value = source.value
    offset = cell.row - source.row
    if isinstance(value, (ArrayFormula, DataTableFormula)):
        # Multi-row arrays have a single anchor and are extended in _formulas.
        span = next(iter(MultiCellRange(value.ref).ranges))
        if span.min_row != span.max_row:
            return
        span.shift(row_shift=offset)
        value = copy(value)
        value.ref = span.coord
        if isinstance(value, DataTableFormula):
            cell.value = value
            return
        text = value.text
    else:
        text = value
    try:
        translated = shift.formula(text, shift.sheet, copy_rows=offset)
    except (TranslatorError, TokenizerError) as exc:
        shift.warnings.append(f"{shift.sheet}!{cell.coordinate}: {exc}")
        return
    if isinstance(value, ArrayFormula):
        value.text = translated
        cell.value = value
    else:
        cell.value = translated


def _move_rows(ws, shift):
    """Move existing cells sparsely. Worksheet.insert_rows materializes the full trailing rectangle."""
    source_rows = {}
    for r, col in sorted(ws._cells, reverse=shift.delta > 0):
        if r < shift.start_row:
            continue
        moved = shift.row(r)
        if moved is None:
            del ws._cells[r, col]
        elif moved != r:
            ws._move_cell(r, col, shift.delta, 0)
            cell = ws._cells[moved, col]
            if cell.hyperlink:
                cell.hyperlink.ref = cell.coordinate
        elif shift.delta > 0:
            source_rows.setdefault(r, []).append(ws._cells[r, col])
    for r in sorted(ws.row_dimensions, reverse=shift.delta > 0):
        moved = shift.row(r)
        if moved == r:
            continue
        dim = ws.row_dimensions.pop(r)
        if moved is not None:
            dim.index = moved
            ws.row_dimensions[moved] = dim

    merges = list(ws.merged_cells.ranges)
    ws.merged_cells = MultiCellRange()
    template_merges = {}
    for area in merges:
        ref = shift.ref(area.coord, extend=False)
        if ref:
            lo_col, lo_row, hi_col, hi_row = range_boundaries(ref)
            if (lo_col, lo_row) != (hi_col, hi_row):
                ws.merge_cells(ref)
        if area.min_row == area.max_row and shift.start_row <= area.min_row <= shift.end:
            template_merges.setdefault(area.min_row, []).append(area)
    for r in range(shift.end + 1, shift.last + 1):
        if not shift.template_row_count:
            break
        template = shift.start_row + (r - shift.start_row) % shift.template_row_count
        if template in ws.row_dimensions:
            dim = copy(ws.row_dimensions[template])
            dim.index = r
            ws.row_dimensions[r] = dim
        for source in source_rows.get(template, ()):
            dest = ws.cell(r, source.column)
            dest._style = copy(source._style)
            if source.data_type == "f":
                _copy_formula(source, dest, shift)
        for area in template_merges.get(template, ()):
            ws.merge_cells(start_row=r, end_row=r, start_column=area.min_col, end_column=area.max_col)
    ws._current_row = ws.max_row if ws._cells else 0


def expand_dynamic_band(ws, start_row, template_row_count, target_row_count, *, series_scopes=None):
    """Resize a contiguous worksheet detail block. New input cells are blank, formulas are translated.

    Supply an editable openpyxl sheet (load_workbook with data_only=False). Resize before writing this
    period's input values. After workbook.save, call finalize_xlsx_dual_cache with final formula results.
    Optional series_scopes maps each original values reference to "full", "fixed", "rolling" or
    {"scope":"rolling", "window":12}. The associated category vector moves with the values.
    Returns the new bounds, row delta and any unresolved reference warnings.
    """
    shift = BandShift(ws.title, start_row, template_row_count, target_row_count)
    if shift.delta:
        workbook = ws.parent
        shift.row(ws.max_row)  # check the physical Excel limit before editing
        for name in workbook.defined_names.values():
            name.attr_text = shift.formula(name.attr_text, "")
        for sheet in workbook.worksheets:
            _formulas(sheet, shift)
            _rules(sheet, shift)
            _objects(sheet, shift, series_scopes or {})
        for sheet in workbook.chartsheets:
            _objects(sheet, shift, series_scopes or {})
        _move_rows(ws, shift)
        if workbook.calculation:
            workbook.calculation.fullCalcOnLoad = True
    return {"sheet": ws.title, "start_row": start_row, "end_row": shift.last,
            "delta": shift.delta, "warnings": shift.warnings}
