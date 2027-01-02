"""Sparse OOXML worksheet edits for native dashboard templates."""

from collections.abc import Mapping
from datetime import date, time, timedelta
from decimal import Decimal
from posixpath import basename, dirname, join, normpath
from urllib.parse import unquote

from lxml import etree as xml
from openpyxl.utils.cell import coordinate_to_tuple, get_column_letter, range_boundaries
from openpyxl.utils.datetime import to_excel


MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
RID = "{" + REL + "}id"


def parse(data):
    return xml.fromstring(data, xml.XMLParser(resolve_entities=False, no_network=True))


def encode(node):
    return xml.tostring(node, encoding="UTF-8", xml_declaration=True, standalone=True)


def relpath(path):
    return join(dirname(path), "_rels", basename(path) + ".rels")


def targets(parts, path, kind=None):
    if relpath(path) not in parts:
        return {}
    return {link.get("Id"): normpath(join(dirname(path), unquote(link.get("Target")))).lstrip("/")
            for link in parse(parts[relpath(path)]) if link.get("TargetMode") != "External"
            and (kind is None or link.get("Type").endswith("/" + kind))}


def address(col, row):
    return get_column_letter(col) + str(row)


def area(bounds):
    left, top, right, bottom = bounds
    return address(left, top) + ":" + address(right, bottom)


def overlaps(a, b):
    return a[0] <= b[2] and b[0] <= a[2] and a[1] <= b[3] and b[1] <= a[3]


def rich_text(item):
    return "".join(t.text or "" for t in item.iter(MAIN + "t")
                   if t.getparent().tag != MAIN + "rPh")


def clean_strings(parts, path, strings, worksheets, retired):
    """Retire obsolete strings without changing the IDs used by other worksheets."""
    if not retired:
        return
    for name in worksheets:
        if not retired:
            return
        for cell in parse(parts[name]).iter(MAIN + "c"):
            if cell.get("t") == "s":
                retired.discard(int(cell.findtext(MAIN + "v")))
    # Avoid reindexing surviving strings: even unrelated worksheets may use them.
    for idx in sorted(retired, reverse=True):
        item = strings[idx]
        if idx == len(strings) - 1:
            strings.remove(item)
        else:
            item.clear()
            xml.SubElement(item, MAIN + "t")
    strings.attrib.pop("count", None)
    strings.attrib.pop("uniqueCount", None)
    parts[path] = encode(strings)


class Sheet:
    def __init__(self, name, root, shared, retired, epoch):
        self.name = name
        self.root = root
        self.shared = shared
        self.retired = retired
        self.epoch = epoch
        self.data = root.find(MAIN + "sheetData")
        self.rows = {}
        self.cells = {}
        cur_row = 0
        for row in self.data.iter(MAIN + "row"):
            r_attr = row.get("r")
            cur_row = int(r_attr) if r_attr else cur_row + 1
            if not r_attr:
                row.set("r", str(cur_row))
            self.rows[cur_row] = row
            cur_col = 0
            for c in row.findall(MAIN + "c"):
                c_attr = c.get("r")
                if c_attr:
                    r_num, cur_col = coordinate_to_tuple(c_attr)
                else:
                    r_num, cur_col = cur_row, cur_col + 1
                    c.set("r", address(cur_col, r_num))
                self.cells[r_num, cur_col] = c
        self.modified = set()
        self.changes = []

    def read(self, row, col):
        cell = self.cells.get((row, col))
        if cell is None:
            return None
        kind = cell.get("t", "n")
        if kind == "inlineStr":
            return rich_text(cell)
        text = cell.findtext(MAIN + "v")
        if text is None or text == "":
            return None
        if kind == "s":
            return self.shared[int(text)]
        if kind == "b":
            return text in ("true", "1")
        if kind == "n":
            return Decimal(text)
        return text

    def write(self, row, col, value, style=None):
        if isinstance(value, (date, time, timedelta)):
            value = to_excel(value, self.epoch)
        cell = self.cells.get((row, col))
        if cell is None:
            if value is None and style is None:
                return
            if row not in self.rows:
                self.rows[row] = xml.SubElement(self.data, MAIN + "row", r=str(row))
            cell = xml.SubElement(self.rows[row], MAIN + "c", r=address(col, row))
            self.cells[row, col] = cell
        elif cell.get("t") == "s":
            if value == self.read(row, col) and cell.find(MAIN + "f") is None:
                if style is not None:
                    cell.set("s", style)
                return
            self.retired.add(int(cell.findtext(MAIN + "v")))
        self.modified.add(row)
        for child in list(cell):
            if child.tag in (MAIN + "f", MAIN + "v", MAIN + "is"):
                cell.remove(child)
        cell.attrib.pop("t", None)
        if style is not None:
            cell.set("s", style)
        if value is None:
            return
        if isinstance(value, str):
            cell.set("t", "inlineStr")
            node = xml.Element(MAIN + "is")
            label = xml.SubElement(node, MAIN + "t")
            if value != value.strip():
                label.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
            label.text = value
        else:
            node = xml.Element(MAIN + "v")
            if isinstance(value, bool):
                cell.set("t", "b")
                node.text = "1" if value else "0"
            else:
                number = Decimal(str(value))
                if not number.is_finite():
                    raise ValueError(f"{self.name}!{address(col, row)}: non-finite number")
                node.text = str(number)
        cell.insert(0, node)

    def style(self, row, col):
        cell = self.cells.get((row, col))
        return cell.get("s") if cell is not None else None

    def clear_excess(self, old, new):
        self.changes.append((old, new))
        for row, col in list(self.cells):
            if old[0] <= col <= old[2] and old[1] <= row <= old[3] and (row > new[3] or col > new[2]):
                self.write(row, col, None)

    def replace(self, replacement, tables=()):
        if isinstance(replacement, Mapping) and "rows" not in replacement:
            for ref, value in replacement.items():
                row, col = coordinate_to_tuple(ref.replace("$", ""))
                self.write(row, col, value)
                point = (col, row, col, row)
                self.changes.append((point, point))
            return
        primary_table = None
        if isinstance(replacement, Mapping):
            old = range_boundaries(replacement["range"])
            rows = replacement["rows"]
        else:
            rows = replacement
            if len(tables) == 1 and tables[0][0][0] == 1:
                primary_table = tables[0]
                t_bounds, t_totals = primary_table
                old = (1, t_bounds[1], max(t_bounds[2], max((c for _, c in self.cells), default=1)),
                       t_bounds[3] - t_totals)
            else:
                old = (1, 1, max((c for _, c in self.cells), default=1),
                       max((r for r, _ in self.cells), default=1))
        left, top, right, bottom = old
        rows = [list(row) for row in rows]
        width = max((len(row) for row in rows), default=0)
        if primary_table is not None:
            t_bounds, t_totals = primary_table
            t_bottom = t_bounds[3]
            new_bottom = len(rows)
            delta = new_bottom - bottom
            trailing = []
            for r, c in sorted(list(self.cells)):
                if r > t_bottom:
                    cell = self.cells[r, c]
                    fn = cell.find(MAIN + "f")
                    trailing.append((
                        r,
                        c,
                        self.read(r, c),
                        cell.get("s"),
                        xml.fromstring(xml.tostring(fn)) if fn is not None else None,
                    ))
                    self.write(r, c, None)
            # Capture data-row style before clearing old table data/totals rows.
            data_styles = {c: self.style(bottom, c) for c in range(1, max(right, width) + 1)}
            for r, c in list(self.cells):
                if r <= t_bottom:
                    self.write(r, c, None)
            self.changes.append(((1, t_bounds[1], max(t_bounds[2], width), bottom),
                                 (1, t_bounds[1], max(1, width), new_bottom)))
            for r, values in enumerate(rows, 1):
                for c in range(1, width + 1):
                    value = values[c - 1] if c - 1 < len(values) else None
                    style = data_styles.get(c) if r > bottom else None
                    self.write(r, c, value, style)
            for orig_r, c, val, st, fn in trailing:
                dest_r = orig_r + delta
                if dest_r >= new_bottom + t_totals + 1:
                    self.write(dest_r, c, val, st)
                    if fn is not None and (dest_r, c) in self.cells:
                        self.cells[dest_r, c].insert(0, fn)
        else:
            new = (left, top, left + width - 1, top + len(rows) - 1)
            self.clear_excess(old, new)
            for r, values in enumerate(rows, top):
                for c in range(left, left + width):
                    value = values[c - left] if c - left < len(values) else None
                    style = self.style(bottom, c) if r > bottom else None
                    self.write(r, c, value, style)
        for auto in self.root.findall(MAIN + "autoFilter"):
            auto.set("ref", area(self.adjust(range_boundaries(auto.get("ref")))))

    def adjust(self, bounds):
        """Resize only ranges anchored to the changed block's trailing edge."""
        left, top, right, bottom = bounds
        for old, new in self.changes:
            if left >= old[0] and right <= old[2] and bottom == old[3] and top <= old[3]:
                return left, top, right, max(top, new[3])
        return bounds

    def finish(self):
        for i in self.modified:
            row = self.rows[i]
            row.attrib.pop("spans", None)
            for cell in list(row):
                if cell.tag == MAIN + "c" and len(cell) == 0 and len(cell.attrib) == 1:
                    row.remove(cell)
                    self.cells.pop(coordinate_to_tuple(cell.get("r")))
            if len(row) == 0 and len(row.attrib) == 1:
                self.data.remove(row)
                self.rows.pop(i)
                continue
            row[:] = sorted(row, key=lambda c: coordinate_to_tuple(c.get("r"))[1]
                            if c.tag == MAIN + "c" else 16385)
        self.data[:] = sorted(self.data, key=lambda r: int(r.get("r")))
        dim = self.root.find(MAIN + "dimension")
        if dim is not None and self.cells:
            bounds = (min(c for _, c in self.cells), min(r for r, _ in self.cells),
                      max(c for _, c in self.cells), max(r for r, _ in self.cells))
            dim.set("ref", area(bounds) if bounds[:2] != bounds[2:] else address(*bounds[:2]))
        return encode(self.root)
