"""Write Excel formulas together with independently computed scalar or spill results."""
from collections import ChainMap
from collections.abc import Mapping
from datetime import date, time, timedelta
from decimal import Decimal
from pathlib import Path
from posixpath import normpath
import re
from shutil import copyfileobj
from tempfile import TemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile

from lxml import etree as xml
from openpyxl.utils import get_column_letter, range_boundaries
from openpyxl.cell.cell import MergedCell
from openpyxl.utils.datetime import CALENDAR_MAC_1904, CALENDAR_WINDOWS_1900, to_excel
from openpyxl.worksheet.formula import ArrayFormula

from .ChartCaches import refresh_chart_caches

_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_RID = "{" + _REL + "}id"
_XDA = "http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray"
# Match function tokens, leaving literals, quoted sheet names and prefixed calls intact.
_FUNCTION = re.compile(
    r'''"(?:[^"]|"")*"|'(?:[^']|'')*'|(?<![\w.])('''
    r'''FILTER|SORT|SORTBY|UNIQUE|SEQUENCE|RANDARRAY|XLOOKUP|XMATCH|'''
    r'''IFS|MAXIFS|MINIFS|SWITCH|LET|LAMBDA|ISOMITTED|'''
    r'''BYROW|BYCOL|MAKEARRAY|MAP|REDUCE|SCAN|'''
    r'''IFNA|XOR|FORMULATEXT|ISFORMULA|SHEET|SHEETS|NUMBERVALUE|DAYS|PDURATION|RRI|'''
    r'''BITAND|BITOR|BITXOR|BITLSHIFT|BITRSHIFT|'''
    r'''CONCAT|TEXTJOIN|TEXTSPLIT|TEXTBEFORE|TEXTAFTER|'''
    r'''VSTACK|HSTACK|TOCOL|TOROW|WRAPROWS|WRAPCOLS|TAKE|DROP|CHOOSEROWS|CHOOSECOLS|EXPAND|'''
    r'''VALUETOTEXT|ARRAYTOTEXT|IMAGE'''
    r''')(?=\s*\()''',
    re.I,
)


def _compatible(formula):
    def prefix(match):
        if not match.group(1):
            return match[0]
        name = match[1].upper()
        return ("_xlfn._xlws." if name in ("FILTER", "SORT") else "_xlfn.") + name
    return _FUNCTION.sub(prefix, formula)


def _unwrap_scalar(value):
    if value is None or isinstance(value, (bool, int, float, Decimal, str, date, time, timedelta)):
        return value
    if hasattr(value, "to_pydatetime") and callable(value.to_pydatetime):
        return value.to_pydatetime()
    if (
        hasattr(value, "item")
        and callable(value.item)
        and not isinstance(value, (bytes, bytearray, memoryview))
        and getattr(value, "ndim", 0) == 0
    ):
        return value.item()
    return value


def _cache_value(value, epoch):
    value = _unwrap_scalar(value)
    if isinstance(value, (date, time, timedelta)):
        return to_excel(value, epoch)
    return value


def write_dual_formula(ws, coord, formula, cached_decimal_value, number_format=None):
    """Collect with values.update(write_dual_formula(...)) before Workbook.save.

    Use a scalar (including Decimal, NumPy/Pandas scalar, date, bool or "") or a
    rectangular sequence of rows for a dynamic array. A flat sequence spills down
    a single column. The anchor alone contains the formula. Other spill cells hold
    typed results.
    """
    if not isinstance(formula, str) or not formula.startswith("=") or len(formula) < 2:
        raise ValueError("Expected an Excel formula starting with =")
    formula = _compatible(formula)
    anchor = ws[coord]
    value = _unwrap_scalar(cached_decimal_value)
    array = isinstance(value, (list, tuple))
    rows = [list(v) if isinstance(v, (list, tuple)) else [v] for v in value] if array else [[value]]
    if not rows or not rows[0] or any(len(r) != len(rows[0]) for r in rows):
        raise ValueError("Supply a rectangular array of cached results")
    rows = [[_unwrap_scalar(item) for item in row] for row in rows]
    last = get_column_letter(anchor.column + len(rows[0]) - 1) + str(anchor.row + len(rows) - 1)
    ref = anchor.coordinate + ":" + last if last != anchor.coordinate else anchor.coordinate
    # Check the complete destination before touching formats or replacing the anchor.
    # Only cached followers of this very anchor are replaceable, never other formulas.
    old = range_boundaries(anchor.value.ref) if isinstance(anchor.value, ArrayFormula) else None
    if old or array:
        def inside(box, r, c):
            return box and box[0] <= c <= box[2] and box[1] <= r <= box[3]
        new = range_boundaries(ref)
        for r in range(new[1], new[3] + 1):
            for c in range(new[0], new[2] + 1):
                occupied = ws._cells.get((r, c))
                if occupied is None or occupied is anchor:
                    continue
                if (isinstance(occupied, MergedCell) or occupied.data_type == "f" or
                        (occupied.value is not None and not inside(old, r, c))):
                    raise ValueError(f"{ws.title}!{occupied.coordinate} occupies the spill range {ref}")
        if old:
            for (r, c), cell in ws._cells.items():
                if inside(old, r, c) and not inside(new, r, c) and cell.data_type != "f" and not isinstance(cell, MergedCell):
                    cell.value = None
    result = {}
    for dr, row in enumerate(rows):
        for dc, item in enumerate(row):
            cell = ws.cell(anchor.row + dr, anchor.column + dc)
            if number_format is not None:
                cell.number_format = number_format
            elif isinstance(item, (date, time, timedelta)):
                cell.value = item  # Let openpyxl select the workbook's date/time format.
            cached = _cache_value(item, ws.parent.epoch)
            key = (ws.title, cell.coordinate)
            if cell is anchor:
                cell.value = ArrayFormula(ref=ref, text=formula) if array else formula
                result[key] = (formula[1:], cached, ref) if array else (formula[1:], cached)
            else:
                cell.value = item
                if isinstance(item, str):
                    cell.data_type = "s"
                result[key] = (None, cached, ref)
    return result


def _set_value(cell, value):
    value = _unwrap_scalar(value)
    if value is None:
        cell.attrib.pop("t", None)
        for tag in ("is", "v"):
            node = cell.find(_MAIN + tag)
            if node is not None:
                cell.remove(node)
        return
    if isinstance(value, bool):
        kind, text = "b", "1" if value else "0"
    elif isinstance(value, str):
        kind, text = "str", value
    elif isinstance(value, (int, float, Decimal)) and Decimal(str(value)).is_finite():
        kind, text = "n", str(value)
    else:
        raise ValueError("Unsupported formula cache at " + cell.get("r"))
    cell.set("t", kind)
    inline = cell.find(_MAIN + "is")
    if inline is not None:
        cell.remove(inline)
    node = cell.find(_MAIN + "v")
    if node is None:
        node = xml.Element(_MAIN + "v")
        cell.insert(1 if cell.find(_MAIN + "f") is not None else 0, node)
    node.text = text


def _xml(root):
    return xml.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)


def _root(data):
    return xml.fromstring(data, xml.XMLParser(resolve_entities=False, no_network=True))


def _ordered(parent, tag, before, **attrs):
    node = xml.Element(_MAIN + tag, **attrs)
    index = next((i for i, el in enumerate(parent) if el.tag in before), len(parent))
    parent.insert(index, node)
    return node


def _dynamic_metadata(parts, rels):
    """Add a dynamic-array metadata entry without replacing existing cell/value types."""
    relation = next((r for r in rels if r.get("Type") == _REL + "/sheetMetadata"), None)
    if relation is None:
        used = {r.get("Id") for r in rels}
        index = next(i for i in range(1, len(used) + 2) if "rId" + str(i) not in used)
        relation = xml.SubElement(
            rels, "{%s}Relationship" % xml.QName(rels).namespace,
            Id="rId" + str(index), Target="metadata.xml", Type=_REL + "/sheetMetadata",
        )
        parts["xl/_rels/workbook.xml.rels"] = _xml(rels)
    name = normpath("xl/" + relation.get("Target")) if not relation.get("Target").startswith("/") else relation.get("Target")[1:]
    types = _root(parts["[Content_Types].xml"])
    if not any(o.get("PartName") == "/" + name for o in types):
        xml.SubElement(types, "{%s}Override" % xml.QName(types).namespace, PartName="/" + name,
                       ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml")
        parts["[Content_Types].xml"] = _xml(types)
    root = _root(parts[name]) if name in parts else xml.Element(_MAIN + "metadata", nsmap={None: _MAIN[1:-1], "xda": _XDA})
    kinds = root.find(_MAIN + "metadataTypes")
    if kinds is None:
        kinds = xml.Element(_MAIN + "metadataTypes")
        root.insert(0, kinds)
    kind = next((i for i, entry in enumerate(kinds, 1) if entry.get("name") == "XLDAPR"), None)
    if kind is None:
        flags = "copy pasteAll pasteValues merge splitFirst rowColShift clearFormats clearComments assign coerce cellMeta"
        xml.SubElement(kinds, _MAIN + "metadataType", name="XLDAPR", minSupportedVersion="120000",
                       **{key: "1" for key in flags.split()})
        kind = len(kinds)
        kinds.set("count", str(kind))
    trailing = {_MAIN + "valueMetadata", _MAIN + "extLst"}
    if not any(f.get("name") == "XLDAPR" for f in root.findall(_MAIN + "futureMetadata")):
        future = _ordered(root, "futureMetadata", trailing | {_MAIN + "cellMetadata"}, name="XLDAPR", count="1")
        ext_list = xml.SubElement(xml.SubElement(future, _MAIN + "bk"), _MAIN + "extLst")
        ext = xml.SubElement(ext_list, _MAIN + "ext", uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}")
        xml.SubElement(ext, "{%s}dynamicArrayProperties" % _XDA, fDynamic="1", fCollapsed="0")
    cells = root.find(_MAIN + "cellMetadata")
    if cells is None:
        cells = _ordered(root, "cellMetadata", trailing)
    index = next((i for i, block in enumerate(cells, 1) if len(block) == 1 and
                  block[0].get("t") == str(kind) and block[0].get("v") == "0"), None)
    if index is None:
        xml.SubElement(xml.SubElement(cells, _MAIN + "bk"), _MAIN + "rc", t=str(kind), v="0")
        index = len(cells)
        cells.set("count", str(index))
    parts[name] = _xml(root)
    return str(index)


class _Entries(Mapping):
    """Read ZIP members on demand. Only replacements are held in memory."""
    def __init__(self, source):
        self.source = source
    def __len__(self):
        return len(self.source.NameToInfo)

    def __iter__(self):
        return iter(self.source.NameToInfo)

    def __contains__(self, name):
        return name in self.source.NameToInfo

    def __getitem__(self, name):
        return self.source.read(name)


def _fill_sheet(data, pending, metadata, epoch):
    sheet = _root(data)
    for cell in sheet.iter(_MAIN + "c"):
        coord = cell.get("r")
        if coord not in pending:
            continue
        entry = pending.pop(coord)
        formula = cell.find(_MAIN + "f")
        if not isinstance(entry, (tuple, list)):
            # A scalar map can also populate formulas written by an existing template.
            if formula is None:
                raise ValueError("Expected a formula at " + coord)
            _set_value(cell, _cache_value(entry, epoch))
            continue
        expected, value, *spill = entry
        if expected is None:
            if formula is not None:
                raise ValueError("Another formula occupies the spill range at " + coord)
        else:
            if formula is None or (formula.text or "") != expected:
                raise ValueError("Formula changed at " + coord)
            if spill:
                if formula.get("ref") != spill[0]:
                    raise ValueError("Array range changed at " + coord)
                cell.set("cm", metadata)
        _set_value(cell, value)
    unresolved = [
        coord
        for coord, entry in pending.items()
        if not (isinstance(entry, (tuple, list)) and entry[0] is None and _unwrap_scalar(entry[1]) is None)
    ]
    if unresolved:
        raise ValueError("Missing formula cells: " + repr(unresolved))
    return _xml(sheet)


def finalize_xlsx_dual_cache(xlsx_path, value_map):
    """After the last Workbook.save, write final caches and refresh native series.

    Pass the collected write_dual_formula results. Also accepts independently
    computed scalar values keyed by (worksheet name, coordinate) for an existing
    template. Returns warnings for unresolved series, not a calculation proof.
    """
    pending = {}
    dynamic = False
    for (title, coord), entry in value_map.items():
        if isinstance(entry, (tuple, list)) and len(entry) == 3 and entry[0] is None:
            # values.update(...) can leave old followers after the same spill shrinks.
            anchor = entry[2].partition(":")[0]
            head = value_map.get((title, anchor))
            if head is not None and (not isinstance(head, (tuple, list)) or len(head) < 3 or head[2] != entry[2]):
                continue
        pending.setdefault(title, {})[coord] = entry
        dynamic |= isinstance(entry, (tuple, list)) and len(entry) == 3
    path = Path(xlsx_path)
    with TemporaryFile(dir=path.parent) as staged:
        with ZipFile(path) as src, ZipFile(staged, "w", ZIP_DEFLATED) as out:
            changes = {}
            parts = ChainMap(changes, _Entries(src))
            book = _root(parts["xl/workbook.xml"])
            rels = _root(parts["xl/_rels/workbook.xml.rels"])
            targets = {r.get("Id"): normpath("xl/" + r.get("Target")).lstrip("/")
                       if not r.get("Target").startswith("/") else r.get("Target").lstrip("/")
                       for r in rels if r.get("TargetMode") != "External"}
            props = book.find(_MAIN + "workbookPr")
            mac = props is not None and props.get("date1904") in ("1", "true")
            epoch = CALENDAR_MAC_1904 if mac else CALENDAR_WINDOWS_1900
            metadata = _dynamic_metadata(parts, rels) if dynamic else None
            for sheet in book.iter(_MAIN + "sheet"):
                name = sheet.get("name")
                if name in pending:
                    part = targets[sheet.get(_RID)]
                    parts[part] = _fill_sheet(parts[part], pending.pop(name), metadata, epoch)
            if pending:
                raise ValueError("Missing worksheets: " + repr(list(pending)))
            calc = book.find(_MAIN + "calcPr")
            if calc is None:
                trailing = "oleSize customWorkbookViews pivotCaches smartTagPr smartTagTypes webPublishing fileRecoveryPr webPublishObjects extLst"
                calc = _ordered(book, "calcPr", {_MAIN + tag for tag in trailing.split()})
            calc.set("fullCalcOnLoad", "1")
            parts["xl/workbook.xml"] = _xml(book)
            warnings = refresh_chart_caches(parts)
            for info in src.infolist():
                if info.filename in changes:
                    out.writestr(info, changes.pop(info.filename))
                else:
                    with src.open(info) as original, out.open(info, "w") as target:
                        copyfileobj(original, target)
            for name, data in changes.items():
                out.writestr(name, data)
        staged.seek(0)
        with path.open("wb") as output:
            copyfileobj(staged, output)
    return warnings
