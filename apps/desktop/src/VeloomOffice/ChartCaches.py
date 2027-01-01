"""Refresh native chart series from final worksheet XML, after typed formula caches are written."""

from decimal import Decimal, InvalidOperation
from posixpath import dirname, basename, normpath, join
from urllib.parse import unquote

from lxml import etree as xml
from openpyxl.utils import coordinate_to_tuple, range_boundaries

from .WorkbookXml import defined_ranges, resolve_name

_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_CHART = "{http://schemas.openxmlformats.org/drawingml/2006/chart}"
_RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def _read(data):
    return xml.fromstring(data, xml.XMLParser(resolve_entities=False, no_network=True))


def _relations(parts, source):
    path = join(dirname(source), "_rels", basename(source) + ".rels")
    if path not in parts:
        return
    for rel in _read(parts[path]):
        if rel.get("TargetMode") == "External" or not rel.get("Target"):
            continue
        target = normpath(join(dirname(source), unquote(rel.get("Target")))).lstrip("/")
        yield rel.get("Id"), rel.get("Type", "").rsplit("/", 1)[-1], target


def _text(node):
    if node is None:
        return ""
    return "".join(n.text or "" for n in node.iter(_MAIN + "t") if n.getparent().tag != _MAIN + "rPh")


class _Source:
    def __init__(self, parts):
        self.parts = parts
        book_path = next((path for _, kind, path in _relations(parts, "")
                          if kind == "officeDocument"), "xl/workbook.xml") if "_rels/.rels" in parts else "xl/workbook.xml"
        root = _read(parts[book_path])
        links = {key: (kind, path) for key, kind, path in _relations(parts, book_path)}
        self.strings_path = next((path for kind, path in links.values() if kind == "sharedStrings"), None)
        self.strings = None
        self.sheets = {}
        self.names = defined_ranges(root)
        self.owners = {}
        self.cells = {}
        for sheet in root.iter(_MAIN + "sheet"):
            link = links.get(sheet.get(_RID))
            if link and link[0] == "worksheet":
                self.sheets[sheet.get("name").casefold()] = link[1]
            if link:
                for _, kind, part in _relations(parts, link[1]):
                    if kind == "drawing":
                        for _, item_kind, chart in _relations(parts, part):
                            if item_kind == "chart":
                                self.owners[chart] = sheet.get("name")

    def _values(self, sheet):
        if sheet not in self.cells:
            result = {}
            root = _read(self.parts[self.sheets[sheet]])
            cur_row = 0
            for row in root.iter(_MAIN + "row"):
                r_attr = row.get("r")
                cur_row = int(r_attr) if r_attr else cur_row + 1
                cur_col = 0
                for cell in row.findall(_MAIN + "c"):
                    c_attr = cell.get("r")
                    if c_attr:
                        r_num, cur_col = coordinate_to_tuple(c_attr)
                    else:
                        r_num, cur_col = cur_row, cur_col + 1
                    value = cell.findtext(_MAIN + "v")
                    kind = cell.get("t", "n")
                    if kind == "inlineStr":
                        value = _text(cell.find(_MAIN + "is"))
                    elif kind == "s" and value:
                        if self.strings is None:
                            if self.strings_path and self.strings_path in self.parts:
                                self.strings = [
                                    _text(si) for si in _read(self.parts[self.strings_path]).iter(_MAIN + "si")
                                ]
                            else:
                                self.strings = []
                        try:
                            idx = int(value)
                            value = self.strings[idx] if 0 <= idx < len(self.strings) else None
                        except ValueError:
                            value = None
                    elif not value and kind != "str" and cell.find(_MAIN + "f") is not None:
                        kind = "uncached"
                    if value is not None or kind == "uncached":
                        result[(r_num, cur_col)] = (kind, value)
            self.cells[sheet] = result
        return self.cells[sheet]

    def series(self, formula, levels, owner=None):
        text = formula.removeprefix("=")
        sheet, _, region = text.rpartition("!")
        defined = resolve_name(self.names, text, owner)
        if defined:
            sheet, _, region = defined.removeprefix("=").rpartition("!")
        sheet = sheet.strip("'").replace("''", "'").casefold()
        if sheet not in self.sheets:
            return None
        try:
            left, top, right, bottom = range_boundaries(region)
        except ValueError:
            return None
        if not all((left, top, right, bottom)) or max(left, right) > 16384 or max(top, bottom) > 1048576:
            return None
        if left != right and top != bottom and not levels:
            return None
        values = self._values(sheet)
        left, right = sorted((left, right))
        top, bottom = sorted((top, bottom))
        height, width = bottom - top + 1, right - left + 1
        # Full-column ranges can be mostly empty. Keep the original indexes without
        # constructing target_row_count empty entries for every series.
        points = [{} for _ in range(width if levels else 1)]
        coords = values if height * width > len(values) else (
            (r, c) for r in range(top, bottom + 1) for c in range(left, right + 1)
        )
        for r, c in coords:
            if top <= r <= bottom and left <= c <= right and (r, c) in values:
                index = r - top if levels or height > 1 else c - left
                points[right - c if levels else 0][index] = values[r, c]
        return (height if levels or height > 1 else width), points


def _number(text):
    try:
        return Decimal(text).is_finite()
    except (InvalidOperation, ValueError):
        return False


def _refill(ref, count, levels):
    """Preserve formatting and sibling extensions. Blank cells occupy an index without a point."""
    name = xml.QName(ref).localname
    cache_tag = _CHART + name.replace("Ref", "Cache")
    old = ref.find(cache_tag)
    parent = xml.QName(ref.getparent()).localname
    numeric = name == "numRef"
    if numeric and parent == "cat" and any(
            v and (t in ("str", "s", "inlineStr") or not _number(v))
            for t, v in levels[0].values() if t != "e"):
        # openpyxl's set_categories() also uses numRef for text. Store text as a string series.
        ref.tag = _CHART + "strRef"
        cache_tag = _CHART + "strCache"
        numeric = False
    cache = xml.Element(cache_tag)
    if numeric:
        code = old.findtext(_CHART + "formatCode") if old is not None else None
        xml.SubElement(cache, _CHART + "formatCode").text = code or "General"
    formats = {p.get("idx"): p.get("formatCode") for p in old.findall(_CHART + "pt")
               if p.get("formatCode")} if numeric and old is not None else {}
    xml.SubElement(cache, _CHART + "ptCount", val=str(count))
    missing = False
    for source in levels:
        container = xml.SubElement(cache, _CHART + "lvl") if name == "multiLvlStrRef" else cache
        for index, (kind, value) in sorted(source.items()):
            if kind == "uncached":
                missing = True
            if kind == "e" or value is None or value == "":
                continue
            if numeric and not _number(value):
                missing = True
                continue
            point = xml.SubElement(container, _CHART + "pt", idx=str(index))
            if str(index) in formats:
                point.set("formatCode", formats[str(index)])
            xml.SubElement(point, _CHART + "v").text = value
    if old is None:
        ref.insert(ref.index(ref.find(_CHART + "f")) + 1, cache)
    else:
        ext = old.find(_CHART + "extLst")
        if ext is not None:
            cache.append(ext)
        ref.replace(old, cache)
    return missing


def refresh_chart_caches(parts, only: set[str] | None = None) -> list[str]:
    """Update chart XML in a mutable ZIP-part mapping. Report unsupported references and gaps."""
    if not parts or (only is not None and not only):
        return []
    source = _Source(parts)
    warnings = []
    # Excel writers use different directories for chart parts. The drawing
    # relationships identify the workbook's actual charts regardless of path.
    for path in source.owners:
        if only is not None and path not in only:
            continue
        if path not in parts:
            warnings.append(f"{path}: missing chart part")
            continue
        chart = _read(parts[path])
        changed = False
        for formula in chart.iter(_CHART + "f"):
            ref = formula.getparent()
            if xml.QName(ref).localname not in ("strRef", "numRef", "multiLvlStrRef"):
                continue
            text = formula.text or ""
            levels = source.series(text, ref.tag == _CHART + "multiLvlStrRef", source.owners.get(path))
            if not levels:
                warnings.append(f"{path}: unresolved chart reference {text}")
                continue
            if _refill(ref, *levels):
                warnings.append(f"{path}: missing chart source values {text}")
            changed = True
        if changed:
            parts[path] = xml.tostring(chart, encoding="UTF-8", xml_declaration=True)
    return warnings
