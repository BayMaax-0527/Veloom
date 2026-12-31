"""Streaming, read-only census of native Excel workbooks."""
from collections import defaultdict
import re
from zipfile import ZipFile

from openpyxl.utils import get_column_letter, range_boundaries
from openpyxl.utils.datetime import MAC_EPOCH, WINDOWS_EPOCH, from_excel

from .FormulaCensus import FormulaCensus
from .WorkbookObjects import sheet_objects, workbook_objects
from .WorkbookXml import WorkbookXml, enabled


def _coord(x, y):
    return get_column_letter(x) + str(y)


def _range(left, top, right, bottom):
    start, end = _coord(left, top), _coord(right, bottom)
    return start if start == end else start + ":" + end


def _record_span(row, records, value=1):
    """Run-length encode row attributes, retaining gaps and differing outline levels."""
    if records and records[-1]["end"] == row-1 and records[-1]["value"] == value:
        records[-1]["end"] = row
    else:
        records.append(dict(start=row, end=row, value=value))


def _date_label(cell, style, epoch):
    if cell["type"] == "d":
        return cell["value"]
    if cell["type"] == "n" and style["date"]:
        try:
            return from_excel(float(cell["value"]), epoch).isoformat()
        except (ValueError, TypeError, OverflowError):
            pass
    return None


def _period(label):
    normalized = label.strip().replace("年", "-").replace("月", "-").replace("日", "").rstrip("-")
    if re.fullmatch(r"[0-9]{4}(?:[-/](?:0?[1-9]|1[0-2])(?:[-/][0-3]?[0-9])?|[ -]?Q[1-4])?",
                    normalized, re.I):
        return label
    return None


def _annotation(value):
    # Only explicit label/value notation. Ambiguous headers remain evidence for the model.
    key, sep, label = value.replace("：", ":").partition(":")
    if sep and label.strip():
        field = {"单位": "unit", "unit": "unit", "期间": "period", "period": "period"}.get(key.strip().casefold())
        if field:
            return field, label.strip()
    return None


def _unit(label, formats):
    label = label.replace("（", "(").replace("）", ")")
    match = re.search(r"[(\[]([^\]()]+)[)\]]\s*$", label)
    if match:
        return match.group(1)
    units = set()
    for fmt in formats:
        positive = fmt.split(";")[0]
        if "%" in positive:
            units.add("%")
        if suffix := re.search(r'[0#?]\s*"([^"]+)"$', positive):
            units.add(suffix.group(1).strip())
        if currency := re.search(r"\[\$([^\]-]+)(?:-[0-9a-fA-F]+)?\]", positive):
            units.add(currency.group(1))
    return next(iter(units)) if len(units) == 1 else None


class _Region:
    """A connected row band. Only header evidence and per-column statistics survive the row."""
    def __init__(self, left, row, right, table=None):
        self.table = table
        self.left, self.top, self.right, self.bottom = left, row, right, row
        self.columns = {}
        self.headings = {}
        self.data_start = None
        self.annotations = {}

    def absorb(self, other):
        self.left, self.right = min(self.left, other.left), max(self.right, other.right)
        self.top, self.bottom = min(self.top, other.top), max(self.bottom, other.bottom)
        if other.data_start:
            self.data_start = min(self.data_start or other.data_start, other.data_start)
        for x, other_stats in other.columns.items():
            stats = self.columns.get(x)
            if stats:
                stats["first"] = min(stats["first"], other_stats["first"])
                stats["last"] = max(stats["last"], other_stats["last"])
                stats["formats"].update(other_stats["formats"])
                stats["count"] += other_stats["count"]
            else:
                self.columns[x] = other_stats
        self.headings.update(other.headings)
        self.annotations.update(other.annotations)

    def append(self, row, items, headings, body):
        self.bottom = max(row, self.bottom)
        self.left, self.right = min(self.left, items[0]["column"]), max(self.right, items[-1]["column"])
        for c in items:
            x = c["column"]
            if x not in self.columns:
                self.columns[x] = dict(first=row, last=row, formats=set(), count=0)
            stats = self.columns[x]
            stats["last"] = row
            stats["count"] += 1
            if c["type"] in ("n", "d") or c["formula"]:
                stats["formats"].add(c["format"])
        for h in headings:
            self.headings[h["cell"]] = h
            if value := _annotation(h["label"]):
                self.annotations[value[0]] = h | {"value": value[1]}
        if body and self.data_start is None:
            self.data_start = row

    def describe(self):
        headers = sorted(self.headings.values(), key=lambda h: (h["row"], h["column"]))
        coords = _range(self.left, self.top, self.right, self.bottom)
        context, labels = [], []
        row_labels = defaultdict(set)
        for h in headers:
            row_labels[h["row"]].add(h["label"])
        last_header = max(row_labels, default=0)
        title_only = not self.table and self.data_start is None and len(self.columns) == 1 and any(
            h["end"]>h["column"] for h in headers)
        for h in headers:
            # Keep a repeated report title or a metadata line outside the metric path.
            if title_only or _annotation(h["label"]) or (h["row"] < last_header and
                    len(row_labels[h["row"]]) == 1 and
                    h["end"] == h["column"] and self.left != self.right):
                context.append(h)
            else:
                labels.append(h)
        defaults = {k: v["value"] for k, v in self.annotations.items()}
        metrics = []
        by_column = defaultdict(list)
        for h in labels:
            for x in range(h["column"], h["end"]+1):
                by_column[x].append(h)
        for col in range(self.left, self.right + 1):
            info = self.columns.get(col)
            evidence = by_column.get(col, ())
            path = [h["label"] for h in evidence]
            if title_only or (not info and not self.table):
                continue
            if self.table and not path:
                index = col-self.left
                if index < len(self.table["columns"]):
                    path = [self.table["columns"][index]]
            data = info and _range(col, info["first"], col, info["last"])
            formats = sorted(info["formats"]) if info else []
            period = next((h["period"] for h in reversed(evidence) if h["period"]), defaults.get("period"))
            metric = dict(column=get_column_letter(col), path="__".join(path), range=data,
                          sources=[h["cell"] for h in evidence], number_formats=formats,
                          unit=_unit(path[-1] if path else "", formats) or defaults.get("unit"),
                          period=period, populated=info["count"] if info else 0)
            metrics.append(metric)
        return dict(range=coords, header_rows=sorted({h["row"] for h in labels}),
                    data_start=self.data_start, table=self.table["name"] if self.table else None,
                    metrics=metrics, annotations=[{"cell": h["cell"], "text": h["label"]} for h in context],
                    unit=defaults.get("unit"), period=defaults.get("period"))


class _Regions:
    """Use table boundaries first, then join overlapping spans on adjacent non-empty rows."""
    def __init__(self, sheet):
        self.sheet = sheet
        self.blocks = []
        self.active = []
        self.tables = []
        for table in sheet["tables"]:
            l, t, r, b = range_boundaries(table["range"])
            self.tables.append((l, t, r, b, _Region(l, t, r, table)))
        self.merges = {}
        self.spans = defaultdict(list)
        self.vertical = []
        for span in sheet["merges"]:
            l, t, r, b = range_boundaries(span)
            self.merges[t, l] = (r, b)
            self.spans[t].append((l, r, b))

    def _record(self, region, row, items):
        table = region.table
        headings = []
        numeric = any(c["formula"] or c["type"] in ("n", "b", "e") and not c["date"] for c in items)
        if table:
            header = row < region.top + table["header_rows"]
        elif row == region.top:
            header = True
        elif not numeric and region.data_start is None:
            previous = [h for h in region.headings.values() if h["row"] == row-1]
            parent = any(h["end"] > h["column"] for h in previous)
            title = len({h["label"] for h in previous}) == 1 and len(items) > 1
            metadata = any(_annotation(c["value"]) for c in items if c["type"] in ("s", "str", "inlineStr"))
            header = parent or title or metadata or any(_annotation(h["label"]) for h in previous)
        else:
            header = False
        if header:
            for c in items:
                if c["formula"] or not c["date"] and c["type"] not in ("s", "str", "inlineStr"):
                    continue
                x = c["column"]
                end, _ = self.merges.get((row, x), (x, row))
                label = (c["date"] or c["value"]).strip()
                if label:
                    headings.append(dict(cell=c["cell"], row=row, column=x, end=end, label=label,
                                         style=c["style"], period=c["date"] or _period(label)))
        region.append(row, items, headings, not header or numeric and not table)
        for c in items:
            if merged := self.merges.get((row, c["column"])):
                region.right = max(region.right, merged[0])
                region.bottom = max(region.bottom, merged[1])


    def _new_header(self, region, group):
        # Separate adjacent tables only when an established body returns to
        # the original header labels or the same distinct header formatting.
        if region.data_start is None or len(group) < 2 or not region.headings:
            return False
        if not all(c["type"] in ("s", "inlineStr", "str") and not c["formula"] for c in group):
            return False
        if group[0]["column"] != region.left or group[-1]["column"] != region.right:
            return False
        header = [h for h in region.headings.values() if h["row"] == region.top]
        if len(header) != len(group):
            return False
        return ([h["label"] for h in header] == [c["value"].strip() for c in group] or
                all(c["emphasis"] and c["style"] == h["style"] for h, c in zip(header, group)) and
                any(stats["formats"] for stats in region.columns.values()))

    def add(self, row, cells):
        live = []
        for region in self.active:
            if region.bottom < row-1:
                self.blocks.append(region)
            else:
                live.append(region)
        self.active = live
        # Excel and different writers disagree on whether covered cells contain
        # repeated copies of the merge anchor. Count the anchor exactly once.
        self.vertical = [(l, r, b) for l, r, b in self.vertical if row <= b]
        covered = [(l, r) for l, r, _ in self.vertical]
        for l, r, b in self.spans.get(row, ()):
            if r > l:
                covered.append((l+1, r))
            if b > row:
                self.vertical.append((l, r, b))
        if covered:
            cells = [c for c in cells if not any(a <= c["column"] <= b for a, b in covered)]
        ordinary = []
        for l, t, r, b, region in self.tables:
            if t <= row <= b:
                group = [c for c in cells if l <= c["column"] <= r]
                if group:
                    self._record(region, row, group)
                cells = [c for c in cells if not l <= c["column"] <= r]
        last = None
        for c in cells:
            if last is None or last + 1 != c["column"]:
                ordinary.append([])
            ordinary[-1].append(c)
            last = self.merges.get((row, c["column"]), (c["column"], row))[0]
        if len(ordinary) > 1:
            for region in list(self.active):
                spans = sum(g[0]["column"] <= region.right and g[-1]["column"] >= region.left for g in ordinary)
                if spans > 1 and len(region.columns) == 1 and region.data_start is None:
                    self.active.remove(region)
                    self.blocks.append(region)
        for group in ordinary:
            left = group[0]["column"]
            right = self.merges.get((row, group[-1]["column"]), (group[-1]["column"], row))[0]
            overlap = [r for r in self.active if r.left <= right and left <= r.right]
            if len(overlap) == 1 and self._new_header(overlap[0], group):
                self.blocks.append(overlap[0])
                self.active.remove(overlap[0])
                overlap = []
            if not overlap:
                region = _Region(left, row, right)
                self.active.append(region)
            else:
                region = overlap[0]
                for other in overlap[1:]:
                    region.absorb(other)
                    self.active.remove(other)
            self._record(region, row, group)

    def finish(self):
        for l, t, r, b, region in self.tables:
            region.bottom = b
            self.blocks.append(region)
        self.blocks.extend(self.active)
        self.sheet["blocks"] = [r.describe() for r in sorted(self.blocks, key=lambda r: (r.top, r.left))]


def _scan(book, sheet, formulas):
    formulas.begin(sheet)
    regions = _Regions(sheet)
    cols, locked = {}, defaultdict(list)
    for col in sheet["columns"]:
        for x in range(col["start"], col["end"]+1):
            cols[x] = col["style"]
    epoch = MAC_EPOCH if book.date1904 else WINDOWS_EPOCH
    sheet["populated_cells"] = 0
    for i, attrs, row in book.iter_rows(sheet["part"]):
        if enabled(attrs.get("hidden")):
            _record_span(i, sheet["hidden_rows"])
        level = int(attrs.get("outlineLevel", 0))
        if level or enabled(attrs.get("collapsed")):
            _record_span(i, sheet["row_groups"], dict(level=level, collapsed=enabled(attrs.get("collapsed"))))
        if "s" in attrs:
            _record_span(i, sheet["row_styles"], int(attrs["s"]))
        cells = []
        for c in row:
            x = c["column"]
            if not c["has_style"]:
                c["style"] = int(attrs.get("s", cols.get(x, 0)))
            style = book.styles[c["style"]] if 0 <= c["style"] < len(book.styles) else book.styles[0]
            if style["explicit_protection"] or style["locked"] != sheet["default_locked"] or style["hidden"]:
                _record_span(i, locked[x], (style["locked"], style["hidden"]))
            if c["type"] == "e":
                sheet["errors"].append(dict(cell=c["cell"], value=c["value"]))
            if c["formula"]:
                formulas.add(i, c, style)
            if c["formula"] or c["value"] not in (None, ""):
                c["date"] = _date_label(c, style, epoch)
                c["format"] = style["num_fmt"]
                c["emphasis"] = style["bold"] or bool(style["fill"])
                cells.append(c)
        if cells:
            regions.add(i, cells)
            sheet["populated_cells"] += len(cells)
    for x, runs in sorted(locked.items()):
        for entry in runs:
            sheet["locked_ranges"].append(dict(range=_range(x, entry["start"], x, entry["end"]),
                                               locked=entry["value"][0], hidden=entry["value"][1]))
    for entry in sheet["hidden_rows"]:
        entry.pop("value")
    for entry in sheet["row_groups"]:
        entry.update(entry.pop("value"))
    regions.finish()
    formulas.end()


def inspect_xlsx_anatomy(path):
    """Return a JSON-serializable, read-only .xlsx/.xlsm census.

    sheets[] contains block and header evidence, row/column state, objects, style and
    protection spans, formula_rules (relative patterns and all addresses), one-off
    formula_exceptions, summaries and errors. dependencies.edges point from consumer to
    input; order is input-first. A sheet-level loop need not be a cell-level cycle.
    Missing and dynamic references stay visible. This function does not execute VBA,
    fetch external data, recalculate formulas or infer business rules.
    """
    with ZipFile(path) as archive:
        book = WorkbookXml(archive)
        result = workbook_objects(book)
        result["styles"] = book.styles
        for sheet in book.sheets:
            sheet_objects(book, sheet)
        formulas = FormulaCensus(result)
        for sheet in book.sheets:
            if sheet["part"] in book.parts:
                _scan(book, sheet, formulas)
            else:
                formulas.begin(sheet)
                sheet["blocks"] = []
        formulas.finish()
        return result
