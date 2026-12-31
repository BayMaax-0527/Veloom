"""Read-only OPC paths and row streaming shared by the workbook census and audit."""
from posixpath import basename, dirname, join, normpath
from urllib.parse import unquote

from lxml import etree as xml
from openpyxl.formula.tokenizer import TokenizerError
from openpyxl.formula.translate import Translator, TranslatorError
from openpyxl.styles.numbers import BUILTIN_FORMATS, is_date_format
from openpyxl.utils import column_index_from_string, get_column_letter
from openpyxl.utils.cell import coordinate_from_string


def local(tag):
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def enabled(value):
    return value in ("1", "true", "on", True)


def attr(node, name):
    return next((v for k, v in node.attrib.items() if local(k) == name), None)


def children(node, name):
    return node.findall("{*}" + name) if node is not None else []


def first(node, name):
    return node.find("{*}" + name) if node is not None else None


def defined_ranges(root):
    """Excel sheet-local names shadow global ones, independent of declaration order."""
    sheets = [node.get("name").casefold() for node in children(first(root, "sheets"), "sheet")]
    result = {}
    for n in children(first(root, "definedNames"), "definedName"):
        scope = n.get("localSheetId")
        if scope is not None and not 0 <= int(scope) < len(sheets):
            continue
        if n.text and n.get("name"):
            result[sheets[int(scope)] if scope is not None else None, n.get("name").casefold()] = n.text
    return result


def resolve_name(names, text, owner=None):
    sheet, sep, name = text.removeprefix("=").rpartition("!")
    scope = sheet.strip("'").replace("''", "'") if sep else owner
    if scope and "[" in scope:
        return None  # external book
    key = name.casefold()
    return names.get((scope.casefold() if scope else None, key), names.get((None, key)))


def rich_text(item):
    # Phonetic runs annotate a value, they are not a second copy of it.
    return "".join((node.text or "") for node in item.findall("{*}t") + item.findall("{*}r/{*}t"))


def discard(node):
    node.clear()
    parent = node.getparent()
    while node.getprevious() is not None:
        del parent[0]


def link_issue(sheet, cell, reference, reason):
    return {"sheet": sheet, "cell": cell, "reference": reference, "reason": reason}


class WorkbookXml:
    """Use inside a with ZipFile(path) block. Does not execute macros or follow external links."""

    def __init__(self, archive):
        self.archive = archive
        self.parts = set(archive.namelist())
        self.warnings = []
        self.broken_links = []
        self.external_links = []
        self._relations = {}
        self.part = self.target("", "officeDocument") or "xl/workbook.xml"
        self.root = self.read(self.part)
        properties = first(self.root, "workbookPr")
        self.date1904 = properties is not None and enabled(properties.get("date1904"))
        self.sheets = []
        for node in children(first(self.root, "sheets"), "sheet"):
            relation = self.rels(self.part).get(attr(node, "id"), {})
            sheet = dict(name=node.get("name"), state=node.get("state", "visible"),
                         part=relation.get("target"), kind=relation.get("kind", "worksheet"),
                         sheet_id=node.get("sheetId"))
            self.sheets.append(sheet)
            if not sheet["part"]:
                self.broken_links.append(link_issue(sheet["name"], None, attr(node, "id"), "missing_sheet"))
        self.shared_strings = list(self._strings())
        self.styles = self._styles()

    def read(self, part):
        with self.archive.open(part) as stream:
            return xml.parse(stream, xml.XMLParser(resolve_entities=False, no_network=True)).getroot()

    def rels(self, part):
        """Resolve OPC targets relative to their owning part, including escaped and rooted targets."""
        if part in self._relations:
            return self._relations[part]
        result = {}
        path = join(dirname(part), "_rels", basename(part) + ".rels")
        if path in self.parts:
            for rel in children(self.read(path), "Relationship"):
                kind = rel.get("Type", "").rsplit("/", 1)[-1]
                target = rel.get("Target", "")
                external = rel.get("TargetMode") == "External"
                if external:
                    self.external_links.append(dict(owner=part, kind=kind, target=target))
                else:
                    target = normpath(join(dirname(part), unquote(target.split("#", 1)[0]))).lstrip("/")
                    if target not in self.parts:
                        self.broken_links.append(link_issue(None, None, target, "missing_part") | {"owner": part})
                result[rel.get("Id")] = dict(kind=kind, target=target, external=external)
        self._relations[part] = result
        return result

    def targets(self, part, kind):
        for rel in self.rels(part).values():
            if not rel["external"] and rel["kind"] == kind and rel["target"] in self.parts:
                yield rel["target"]

    def target(self, part, kind):
        return next(self.targets(part, kind), None)

    def _strings(self):
        part = self.target(self.part, "sharedStrings")
        if not part:
            return
        with self.archive.open(part) as stream:
            for _, item in xml.iterparse(stream, tag="{*}si", resolve_entities=False, no_network=True):
                yield rich_text(item)
                discard(item)

    def _styles(self):
        part = self.target(self.part, "styles")
        root = self.read(part) if part else None
        formats = dict(BUILTIN_FORMATS)
        for node in children(first(root, "numFmts"), "numFmt"):
            formats[int(node.get("numFmtId"))] = node.get("formatCode", "")
        fonts = children(first(root, "fonts"), "font")
        border_styles = children(first(root, "borders"), "border")
        fills = children(first(root, "fills"), "fill")
        base = children(first(root, "cellStyleXfs"), "xf")
        result = []
        for xf in children(first(root, "cellXfs"), "xf") or [xml.Element("xf")]:
            base_id = int(xf.get("xfId", 0))
            inherited = base[base_id] if base_id < len(base) else None
            style = dict(inherited.attrib) if inherited is not None else {}
            style.update(xf.attrib)
            protection = first(xf, "protection")
            explicit = protection is not None and enabled(xf.get("applyProtection", "1"))
            if not explicit:
                protection = first(inherited, "protection")
            alignment = first(xf, "alignment")
            if alignment is None:
                alignment = first(inherited, "alignment")
            alignment = alignment.attrib if alignment is not None else {}
            font_id, border_id, fill_id, fmt_id = [int(style.get(k, 0)) for k in
                                                     ("fontId", "borderId", "fillId", "numFmtId")]
            font = fonts[font_id] if font_id < len(fonts) else None
            bold, size = first(font, "b"), first(font, "sz")
            border = border_styles[border_id] if border_id < len(border_styles) else []
            fill = first(fills[fill_id], "patternFill") if fill_id < len(fills) else None
            fg = first(fill, "fgColor")
            fmt = formats.get(fmt_id, "General")
            result.append(dict(
                num_fmt=fmt, num_fmt_id=fmt_id, date=is_date_format(fmt),
                locked=protection is None or enabled(protection.get("locked", "1")),
                hidden=protection is not None and enabled(protection.get("hidden")),
                explicit_protection=explicit, font_id=font_id, fill_id=fill_id, border_id=border_id,
                bold=bold is not None and enabled(bold.get("val", "1")),
                font_size=float(size.get("val")) if size is not None else 11,
                wrap=enabled(alignment.get("wrapText")),
                shrink_to_fit=enabled(alignment.get("shrinkToFit")),
                rotation=int(alignment.get("textRotation", 0)),
                fill=dict(fg.attrib) if fg is not None else {},
                borders={local(line.tag): line.get("style") for line in border if line.get("style")},
            ))
        return result

    def sheet_metadata(self, part):
        """Keep structural nodes (merges, filters, outline settings) while discarding the cell grid."""
        with self.archive.open(part) as stream:
            reader = xml.iterparse(stream, tag="{*}row", resolve_entities=False, no_network=True)
            for _, row in reader:
                if local(row.getparent().tag) == "sheetData":
                    discard(row)
            return reader.root

    def iter_rows(self, part):
        """Yield (1-based row, XML attributes, cells). Keep value, raw v, formula and type distinct."""
        shared = {}
        strings = self.shared_strings
        row_index = 0
        with self.archive.open(part) as stream:
            for _, row in xml.iterparse(stream, tag="{*}row", resolve_entities=False, no_network=True):
                if local(row.getparent().tag) != "sheetData":
                    continue
                row_index = int(row.get("r", row_index + 1))
                cells = []
                col = 0
                for node in children(row, "c"):
                    coord = node.get("r")
                    if coord:
                        col = column_index_from_string(coordinate_from_string(coord)[0])
                    else:
                        col += 1
                        coord = get_column_letter(col) + str(row_index)
                    kind = node.get("t", "n")
                    v = first(node, "v")
                    raw = v.text if v is not None else None
                    value = raw
                    if kind == "s" and raw is not None:
                        if raw.isdecimal() and int(raw) < len(strings):
                            value = strings[int(raw)]
                        else:
                            self.warnings.append(f"{part}!{coord}: unknown shared string {raw}")
                            value = None
                    elif kind == "inlineStr":
                        item = first(node, "is")
                        value = rich_text(item) if item is not None else ""
                    elif kind == "str" and v is not None and raw is None:
                        value = ""
                    f = first(node, "f")
                    formula = None
                    if f is not None:
                        formula = "=" + (f.text or "").removeprefix("=")
                        if f.get("t") == "shared":
                            si = f.get("si")
                            try:
                                if f.text:
                                    shared[si] = Translator(formula, origin=coord)
                                else:
                                    formula = shared[si].translate_formula(coord)
                            except (KeyError, ValueError, IndexError, TypeError, TokenizerError, TranslatorError) as error:
                                self.warnings.append(f"{part}!{coord}: unresolved shared formula {si}: {error}")
                    cells.append(dict(cell=coord, column=col, type=kind, raw=raw, value=value,
                                      has_v=v is not None, formula=formula,
                                      formula_attrs=dict(f.attrib) if f is not None else {},
                                      style=int(node.get("s", 0)), has_style="s" in node.attrib))
                yield row_index, dict(row.attrib), cells
                discard(row)
