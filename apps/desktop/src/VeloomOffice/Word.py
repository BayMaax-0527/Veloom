"""Read and amend editable Word reports without flattening runs, fields or sections."""
from collections import defaultdict
from difflib import SequenceMatcher
import re

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.table import Table, _Cell
from docx.text.paragraph import Paragraph
from lxml import etree as ET


def _local(item):
    return ET.QName(item).localname


def _w(node, path):
    if node is None:
        return None
    return node.find("/".join(qn("w:" + name) for name in path.split("/")))


def _val(node, path, key="val", fallback=None):
    child = _w(node, path)
    return child.get(qn("w:" + key), fallback) if child is not None else fallback


def _on(node, name):
    child = _w(node, name)
    return child is not None and child.get(qn("w:val"), "1") not in ("off", "false", "0")


def _attrs(node):
    return {_local_attr(k): v for k, v in node.items()} if node is not None else {}


def _local_attr(k):
    return k.rsplit("}", 1)[-1]


def _props(*nodes):
    """Merge property layers from low to high precedence, including partial spacing/indent overrides."""
    out = {}
    for node in nodes:
        if node is None:
            continue
        for prop in node:
            name = _local(prop)
            if name == "numPr":
                out.setdefault(name, {}).update({_local(n): n.get(qn("w:val")) for n in prop})
                continue
            if name in ("sectPr", "rPr", "pPrChange", "rPrChange"):
                continue
            attrs = _attrs(prop)
            if name == "rFonts":
                fonts = out.setdefault(name, {})
                for font, scheme in (("ascii", "asciiTheme"), ("hAnsi", "hAnsiTheme"),
                                     ("eastAsia", "eastAsiaTheme"), ("cs", "cstheme")):
                    if font in attrs:
                        fonts.pop(scheme, None)
                    if scheme in attrs:
                        fonts.pop(font, None)
                fonts.update(attrs)
            elif name in ("spacing", "ind"):
                out.setdefault(name, {}).update(attrs)
            else:
                out[name] = attrs or {"val": "1"}
    return out


_SAFE_XML_PARSER = ET.XMLParser(resolve_entities=False, no_network=True)


def _theme(doc):
    part = next((rel.target_part for rel in doc.part.rels.values()
                 if not rel.is_external and rel.reltype == RT.THEME), None)
    if part is None:
        return {}
    try:
        root = ET.fromstring(part.blob, _SAFE_XML_PARSER)
    except ET.XMLSyntaxError:
        return {}
    fonts, colors = {}, {}
    for scheme in ("minor", "major"):
        group = root.find(".//" + qn("a:" + scheme + "Font"))
        if group is not None:
            fonts[scheme] = {entry.get("script", _local(entry)): entry.get("typeface")
                             for entry in group if entry.get("typeface")}
    scheme = root.find(".//" + qn("a:clrScheme"))
    if scheme is not None:
        for color in scheme:
            if len(color):
                colors[_local(color)] = color[0].get("lastClr") or color[0].get("val")
    return {"name": root.get("name"), "colors": colors, "fonts": fonts,
            "languages": _attrs(_w(doc.settings.element, "themeFontLang"))}


def _effective_run(props, theme):
    font = props.get("rFonts", {})
    resolved = {}
    for role, key in (("ascii", "asciiTheme"), ("hAnsi", "hAnsiTheme"),
                      ("eastAsia", "eastAsiaTheme"), ("cs", "cstheme")):
        face = font.get(role)
        if key in font:
            scheme = "major" if font[key].startswith("major") else "minor"
            choices = theme.get("fonts", {}).get(scheme, {})
            lang = theme.get("languages", {}).get("eastAsia")
            language = props.get("lang", {}).get("eastAsia", lang)
            script = {"ja-JP": "Jpan", "zh-CN": "Hans", "zh-TW": "Hant", "ko-KR": "Hang"}.get(language)
            which = {"ascii": "latin", "hAnsi": "latin", "eastAsia": "ea", "cs": "cs"}[role]
            face = choices.get(which) or (choices.get(script) if role == "eastAsia" else None)
        if face:
            resolved[role] = face
    size = props.get("sz", {}).get("val")
    paint = props.get("color", {})
    color = theme.get("colors", {}).get(paint.get("themeColor"), paint.get("val"))
    return {"size_pt": int(size) / 2 if size else None, "fonts": resolved, "color": color,
            "bold": props.get("b", {}).get("val", "0") not in ("0", "off", "false"),
            "italic": props.get("i", {}).get("val", "0") not in ("0", "off", "false"),
            "properties": props}


_SEPARATORS = {qn("w:p"): "\n", qn("w:br"): "\n", qn("w:cr"): "\n", qn("w:tab"): "\t"}


def _text(node):
    """Join formatting runs, but never join numbers on separate lines or across tabs."""
    if node is None:
        return ""
    parts = []
    for n in node.iter(qn("w:t"), *_SEPARATORS):
        if n.tag == qn("w:p") and not parts:
            continue
        parts.append(_SEPARATORS.get(n.tag, n.text or ""))
    return "".join(parts)


def _blocks(container):
    """Visible paragraphs and tables, including block-level content controls."""
    for block in container:
        if block.tag in (qn("w:p"), qn("w:tbl")):
            yield block
        elif block.tag in (qn("w:sdt"), qn("w:sdtContent"), qn("w:ins"), qn("w:customXml")):
            yield from _blocks(block)


def _body_items(document):
    tables, paragraphs = [], []
    for block in _blocks(document.element.body):
        if block.tag == qn("w:p"):
            paragraphs.append(Paragraph(block, document))
        else:
            tables.append(Table(block, document))
    return tables, paragraphs


def _table_grid(tbl):
    """Keep a shared anchor per merge. Omitted leading grid slots stay empty."""
    grid = []
    for ri, row in enumerate(tbl.findall(qn("w:tr"))):
        slots = [None] * int(_val(row, "trPr/gridBefore") or 0)
        for tc in row.findall(qn("w:tc")):
            col = len(slots)
            span = int(_val(tc, "tcPr/gridSpan") or 1)
            merge = _w(tc, "tcPr/vMerge")
            if (merge is not None and _val(tc, "tcPr/vMerge") != "restart" and grid
                    and col < len(grid[-1]) and grid[-1][col] is not None):
                anchor = grid[-1][col]
                anchor["row_span"] = ri - anchor["row"] + 1
            else:
                anchor = {"cell": tc, "row": ri, "column": col, "column_span": span, "row_span": 1}
            slots.extend([anchor] * span)
        grid.append(slots)
    return grid


def _cell(tables, grids, address):
    ti, ri, ci = address
    if ti not in grids:
        grids[ti] = _table_grid(tables[ti]._tbl)
    anchor = grids[ti][ri][ci]
    if anchor is None:
        raise IndexError("No cell at omitted Word grid position")
    return _Cell(anchor["cell"], tables[ti])


class _Styles:
    def __init__(self, doc):
        root = doc.styles.element
        self.theme = _theme(doc)
        self.styles = {s.get(qn("w:styleId")): s for s in root.findall(qn("w:style"))}
        self.normal = next((k for k, s in self.styles.items() if s.get(qn("w:default")) == "1"
                            and s.get(qn("w:type")) == "paragraph"), None)
        self.base_p = _w(root, "docDefaults/pPrDefault/pPr")
        self.base_r = _w(root, "docDefaults/rPrDefault/rPr")
        numbering = next((rel.target_part.element for rel in doc.part.rels.values()
                          if rel.reltype == RT.NUMBERING and not rel.is_external), None)
        self.lists = {}
        if numbering is not None:
            abstracts = {n.get(qn("w:abstractNumId")): n for n in numbering.findall(qn("w:abstractNum"))}
            for n in numbering.findall(qn("w:num")):
                abstract = abstracts.get(_val(n, "abstractNumId"))
                if abstract is None:
                    continue
                levels = {int(x.get(qn("w:ilvl"))): (x, _val(x, "start"))
                          for x in abstract.findall(qn("w:lvl"))}
                for override in n.findall(qn("w:lvlOverride")):
                    lev = int(override.get(qn("w:ilvl")))
                    node = _w(override, "lvl")
                    if node is None:
                        node = levels.get(lev, (None,))[0]
                    levels[lev] = (node, _val(override, "startOverride") or _val(node, "start"))
                self.lists[n.get(qn("w:numId"))] = levels
        self.counters = defaultdict(dict)

    def chain(self, style):
        result = []
        while style in self.styles and self.styles[style] not in result:
            result.append(self.styles[style])
            style = _val(result[-1], "basedOn")
        return list(reversed(result))

    def catalog(self):
        return {key: {"name": _val(st, "name"), "type": st.get(qn("w:type")),
                      "based_on": _val(st, "basedOn"), "next": _val(st, "next"),
                      "paragraph": _props(_w(st, "pPr")), "run": _props(_w(st, "rPr")),
                      "table": _props(_w(st, "tblPr"))}
                for key, st in self.styles.items()}

    def numbering(self, num):
        uid = num.get("numId")
        level = int(num.get("ilvl") or 0)
        levels = self.lists.get(uid, {})
        if uid == "0" or level not in levels:
            return None, None
        node, start = levels[level]
        values = self.counters[uid]
        for previous in list(values):
            if previous > level and int(_val(levels[previous][0], "lvlRestart") or previous) > level:
                del values[previous]
        values[level] = values.get(level, int(start or 1) - 1) + 1
        spec = {"id": uid, "level": level, "index": values[level], "format": _val(node, "numFmt"),
                "pattern": _val(node, "lvlText"), "counters": dict(values)}
        return spec, _w(node, "pPr")

    def paragraph(self, p, table_layers=()):
        direct = _w(p, "pPr")
        style = _val(direct, "pStyle") or self.normal
        layers = list(table_layers) + self.chain(style)
        base_p = [self.base_p] + [_w(s, "pPr") for s in layers]
        number = _props(*base_p, direct).get("numPr", {})
        list_info, level_p = self.numbering(number)
        props = _props(self.base_p, level_p, *base_p[1:], direct)
        base_r = [self.base_r] + [_w(s, "rPr") for s in layers]
        runs = []
        for r in p.iter(qn("w:r")):
            rpr = _w(r, "rPr")
            char_style = _val(rpr, "rStyle")
            char_sources = [_w(s, "rPr") for s in self.chain(char_style)]
            final = _props(*base_r, *char_sources, rpr)
            runs.append({"text": _text(r), "style": char_style, **_effective_run(final, self.theme)})
        return {"text": _text(p), "style": style, "properties": props, "numbering": list_info,
                "runs": runs, "page_breaks": sum(1 for br in p.iter(qn("w:br"))
                                                  if br.get(qn("w:type")) == "page"),
                "fields": [code for code, _, _ in _fields(p)]}

    def table(self, tbl):
        style = _val(tbl, "tblPr/tblStyle")
        base = self.chain(style)
        look = _attrs(_w(tbl, "tblPr/tblLook"))
        rows = tbl.findall(qn("w:tr"))
        result = {"style": style, "properties": _props(*[_w(s, "tblPr") for s in base],
                                                      _w(tbl, "tblPr")), "rows": []}
        for r_index, (row, slots) in enumerate(zip(rows, _table_grid(tbl))):
            tr = _w(row, "trPr")
            cells = []
            for c_index, anchor in enumerate(slots):
                if anchor is None:
                    cells.append({"text": "", "omitted": True})
                    continue
                location = [anchor["row"], anchor["column"]]
                if location != [r_index, c_index]:
                    cells.append({"text": "", "anchor": location, "covered": True})
                    continue
                cell = anchor["cell"]
                flags = ["wholeTable"]
                if look.get("noHBand") != "1":
                    flags.append("band1Horz" if r_index % 2 == 0 else "band2Horz")
                if look.get("noVBand") != "1":
                    flags.append("band1Vert" if c_index % 2 == 0 else "band2Vert")
                for key, active in (("firstCol", c_index == 0), ("lastCol", c_index + anchor["column_span"] == len(slots)),
                                    ("firstRow", r_index == 0), ("lastRow", r_index == len(rows)-1)):
                    if active and look.get(key.replace("Col", "Column")) == "1":
                        flags.append(key)
                layers = list(base)
                for flag in flags:
                    layers.extend(x for s in base for x in s.findall(qn("w:tblStylePr"))
                                  if x.get(qn("w:type")) == flag)
                cells.append({"text": _text(cell), "anchor": location, "row_span": anchor["row_span"],
                              "column_span": anchor["column_span"], "properties": _props(*[_w(s, "tcPr") for s in layers],
                                                                          _w(cell, "tcPr")),
                              "paragraphs": [self.paragraph(p, layers) for p in _blocks(cell) if p.tag == qn("w:p")]})
            result["rows"].append({"repeat_header": _on(tr, "tblHeader"), "keep_together": _on(tr, "cantSplit"),
                                   "cells": cells})
        return result


def _fields(p):
    """Return (instruction, displayed text nodes, field marker) for REF and other fields."""
    for simple in p.iter(qn("w:fldSimple")):
        yield simple.get(qn("w:instr"), ""), list(simple.iter(qn("w:t"))), simple
    stack = []
    for node in p.iter():
        if node.tag == qn("w:fldChar"):
            kind = node.get(qn("w:fldCharType"))
            if kind == "begin":
                stack.append([[], None, node])
            elif stack and kind == "separate":
                stack[-1][1] = []
            elif stack and kind == "end":
                code, shown, marker = stack.pop()
                yield "".join(code), shown or [], marker
        elif stack and node.tag == qn("w:instrText"):
            stack[-1][0].append(node.text or "")
        elif stack and node.tag == qn("w:t") and stack[-1][1] is not None:
            stack[-1][1].append(node)


def _sections(doc, styles):
    inheritance = {"header": {}, "footer": {}}
    result = []
    for sec in doc.sections:
        sp = sec._sectPr
        item = {"properties": _props(sp), "different_first_page": _on(sp, "titlePg")}
        for key, active in inheritance.items():
            local = set()
            for ref in sp.findall(qn("w:" + key + "Reference")):
                slot = ref.get(qn("w:type"))
                rid = ref.get(qn("r:id"))
                local.add(slot)
                part = doc.part.related_parts[rid]
                active[slot] = {"part": str(part.partname),
                                "paragraphs": [styles.paragraph(p) for p in _blocks(part.element) if p.tag == qn("w:p")],
                                "tables": [styles.table(t) for t in _blocks(part.element) if t.tag == qn("w:tbl")]}
            item[key] = {slot: {"linked": slot not in local, **content} for slot, content in active.items()}
        result.append(item)
    return result


def inspect_docx_reference(docx_path):
    """Return JSON-safe style hierarchy, resolved runs, numbering, section stories
    and row pagination flags. Native paragraph measurements retain Word's units
    (twips; lineRule='auto' uses 240ths). Indices are zero-based throughout.
    Table cells use logical columns. Count each anchor once, skipping covered or omitted slots.
    """
    doc = Document(docx_path)
    styles = _Styles(doc)
    result = {"theme": styles.theme, "styles": styles.catalog(), "paragraphs": [],
              "tables": [], "order": [], "different_even_pages": _on(doc.settings.element, "evenAndOddHeaders")}
    section = 0
    for block in _blocks(doc.element.body):
        if block.tag == qn("w:p"):
            group, entry = "paragraphs", styles.paragraph(block)
        elif block.tag == qn("w:tbl"):
            group, entry = "tables", styles.table(block)
        else:
            continue
        entry["section"] = section
        result["order"].append([group, len(result[group])])
        result[group].append(entry)
        if _w(block, "pPr/sectPr") is not None:
            section += 1
    styles.counters.clear()
    result["sections"] = _sections(doc, styles)
    return result


def _stories(doc):
    yield doc.element.body
    for rel in doc.part.rels.values():
        if not rel.is_external and rel.reltype in (RT.HEADER, RT.FOOTER):
            yield rel.target_part.element


def _set_text(node, value):
    node.text = value
    if value.strip() != value:
        node.set(qn("xml:space"), "preserve")


def _replace(nodes, pattern, values, counts):
    """Map literal matches back to original styled runs, from right to left."""
    offsets = []
    parts = []
    cursor = 0
    for node in nodes:
        text = node.text or ""
        if text:
            offsets.append((cursor, cursor + len(text), node))
            parts.append(text)
            cursor += len(text)
    for match in reversed(list(pattern.finditer("".join(parts)))):
        key = match.group()
        counts[key] += 1
        # A value and its surrounding prose can use different run styles.
        # Preserve unchanged spans, including matches split across bold runs.
        changes = SequenceMatcher(None, key, values[key]).get_opcodes()
        for kind, a, b, x, y in reversed(changes):
            if kind == "equal":
                continue
            start, end = match.start() + a, match.start() + b
            anchor = start - 1 if a == b == len(key) else start
            for lo, hi, node in offsets:
                if hi <= anchor or lo >= max(end, anchor + 1):
                    continue
                existing = node.text or ""
                replacement = values[key][x:y] if lo <= anchor < hi else ""
                _set_text(node, existing[:max(0, start - lo)] + replacement + existing[end - lo:])


def _bookmarks(doc):
    result = {}
    active = {}
    for item in doc.element.body.iter():
        if item.tag == qn("w:bookmarkStart"):
            active[item.get(qn("w:id"))] = (item.get(qn("w:name")), [])
        elif item.tag == qn("w:t"):
            for _, contents in active.values():
                contents.append(item.text or "")
        elif item.tag == qn("w:bookmarkEnd"):
            ended = active.pop(item.get(qn("w:id")), None)
            if ended:
                name, contents = ended
                result[name] = "".join(contents)
    return result


def _set_cell(cell, value):
    nodes = [t for p in _blocks(cell._tc) if p.tag == qn("w:p") for t in p.iter(qn("w:t"))]
    if nodes:
        _set_text(nodes[0], str(value))
        for other in nodes[1:]:
            _set_text(other, "")
    else:
        cell.paragraphs[0].add_run(str(value))


def _refresh_references(document, references):
    refreshed = []
    unresolved = []
    bookmarks = _bookmarks(document)
    for story in _stories(document):
        for p in story.iter(qn("w:p")):
            for code, shown, field in _fields(p):
                parts = code.strip().split()
                if len(parts) < 2 or parts[0].upper() != "REF":
                    continue
                name = parts[1].strip('"')
                value = references.get(name)
                if value is None and not any(flag in ("\\n", "\\p", "\\r", "\\w") for flag in parts[2:]):
                    value = bookmarks.get(name)
                if value is None or not shown:
                    field.set(qn("w:dirty"), "true")
                    unresolved.append(name)
                    continue
                _set_text(shown[0], str(value))
                for extra in shown[1:]:
                    _set_text(extra, "")
                refreshed.append(name)
    return refreshed, unresolved


def _iter_paragraph_own(node):
    for child in node:
        if child.tag in (qn("w:p"), qn("w:txbxContent")):
            continue
        yield child
        yield from _iter_paragraph_own(child)


def update_docx_content(document, replacements, *, tables=None, references=None):
    """Edit an open python-docx document, retaining styles and live fields.
    replacements maps literal old text to new text across styled runs in body,
    tables, captions, headers and footers. tables maps (table,row,column) to a
    new cell value. REF caches follow bookmark text, or references[name] for
    explicit display values. Return counts and unresolved fields. Caller saves.
    """
    mapping = {str(key): str(value) for key, value in replacements.items() if key}
    counts = dict.fromkeys(mapping, 0)
    if mapping:
        pattern = re.compile("|".join(re.escape(key) for key in sorted(mapping, key=len, reverse=True)))
        for story in _stories(document):
            for p in story.iter(qn("w:p")):
                nodes = []
                for item in _iter_paragraph_own(p):
                    if item.tag == qn("w:t"):
                        nodes.append(item)
                    elif item.tag in (qn("w:br"), qn("w:tab"), qn("w:fldChar"), qn("w:instrText")):
                        _replace(nodes, pattern, mapping, counts)
                        nodes = []
                _replace(nodes, pattern, mapping, counts)
    if tables:
        body_tables, _ = _body_items(document)
        grids = {}
        for address, value in tables.items():
            _set_cell(_cell(body_tables, grids, address), value)
    updated, pending = _refresh_references(document, references or {})
    return {"replacements": counts, "cells": len(tables or {}), "refreshed": updated, "unresolved": pending}


def _contains_value(text, expected, start=0, end=None):
    token = re.escape(str(expected))
    if str(expected) and str(expected)[0].isdigit():
        token = r"(?<![\d.,+−-])" + token
    if str(expected) and str(expected)[-1].isdigit():
        token += r"(?!\d|[.,]\d)"
    # Test numeric boundaries against the *original* paragraph so a span cannot
    # turn the ending of 1,240 into a separate amount 240.
    return bool(expected or expected == 0) and any(
        m.start() >= start and (end is None or m.end() <= end) for m in re.finditer(token, text))


def audit_docx_content(document, checks):
    """Cross-check explicit facts after edits. E.g.
    [{'paragraph': 1, 'quote': 'This quarter: 1,240', 'table': (0, 2, 1), 'value': '1,240'}].
    Each fact can cite a paragraph, table cell, REF bookmark or section header/
    footer index. With no value, compare the narrative to the cited cell.
    For a paragraph with several numbers, supply an exact quote including the
    period/metric and value or a span [start, end) in paragraph text. Without
    that context a numeric match is reported as a hit, not a verified fact.
    """
    findings = []
    matches = []
    tables, paragraphs = _body_items(document)
    grids = {}
    verified = 0
    for i, check in enumerate(checks):
        sources = {}
        try:
            if "table" in check:
                sources["table"] = _text(_cell(tables, grids, check["table"])._tc).strip()
            if "paragraph" in check:
                sources["paragraph"] = _text(paragraphs[check["paragraph"]]._p)
            for key in ("header", "footer"):
                if key in check:
                    sec = document.sections[check[key]]
                    story = getattr(sec, key)
                    while story is not None and story.is_linked_to_previous:
                        story = story._prior_headerfooter
                    sources[key] = _text(story._element) if story is not None else ""
            if "reference" in check:
                name = check["reference"]
                refs = ["".join(n.text or "" for n in shown)
                        for story in _stories(document) for p in story.iter(qn("w:p"))
                        for code, shown, _ in _fields(p)
                        if len(code.split()) >= 2 and code.split()[0].upper() == "REF"
                        and code.split()[1].strip('"') == name]
                sources.update({f"reference[{index}]": text for index, text in enumerate(refs)})
                if not refs:
                    sources["reference"] = ""
        except (IndexError, KeyError, ValueError):
            findings.append({"index": i, "check": check, "error": "missing source"})
            continue
        expected = check.get("value", sources.get("table"))
        if not sources or expected is None or ("value" not in check and len(sources) < 2):
            findings.append({"index": i, "check": check, "error": "missing comparison"})
            continue
        bad = {key: text for key, text in sources.items() if not _contains_value(text, expected)}
        paragraph = sources.get("paragraph")
        if paragraph is not None:
            quote = check.get("quote")
            if quote is not None and str(quote).strip() != str(expected):
                start = paragraph.find(quote)
                if start < 0 or not _contains_value(paragraph, expected, start, start + len(quote)):
                    bad["paragraph"] = paragraph
            elif "span" in check:
                start, end = check["span"]
                if not (0 <= start < end <= len(paragraph)) or not _contains_value(paragraph, expected, start, end):
                    bad["paragraph"] = paragraph
            elif (not bad and re.search(r"\d", str(expected))
                  and len(re.findall(r"\d+(?:[.,]\d+)*", paragraph)) > 1):
                matches.append({"index": i, "check": check, "paragraph": paragraph,
                                "reason": "Multiple numbers: specify a quote or span to identify this fact"})
                continue
        if bad:
            findings.append({"index": i, "check": check, "expected": str(expected), "mismatches": bad})
        else:
            verified += 1
    return {"ok": bool(verified) and not findings and not matches, "verified": verified, "issues": findings,
            **({"matches": matches} if matches else {})}


def _row_flag(props, name, enabled):
    node = _w(props, name)
    if node is not None:
        props.remove(node)
    if enabled:
        flag = OxmlElement("w:" + name)
        later = ["w:tblCellSpacing", "w:jc", "w:hidden", "w:ins", "w:del", "w:trPrChange"]
        if name == "cantSplit":
            later = ["w:trHeight", "w:tblHeader", *later]
        props.insert_element_before(flag, *later)


def set_docx_pagination(document, *, repeat_headers=None, keep_rows=(), keep_groups=(), break_before=()):
    """Apply native pagination to explicitly selected content. Indices start at 0.
    repeat_headers={table_index: count}, keep_rows=[table_index] prevents row
    splitting. keep_groups=[[paragraph_index, ...]] links consecutive paragraphs
    such as a signature and name. break_before lists paragraphs starting new pages.
    """
    tables, paragraphs = _body_items(document)
    for ti, count in (repeat_headers or {}).items():
        for index, row in enumerate(tables[ti].rows):
            _row_flag(row._tr.get_or_add_trPr(), "tblHeader", index < count)
    for ti in keep_rows:
        for row in tables[ti].rows:
            _row_flag(row._tr.get_or_add_trPr(), "cantSplit", True)
    for group in keep_groups:
        for pos, index in enumerate(group):
            fmt = paragraphs[index].paragraph_format
            fmt.keep_together = True
            fmt.keep_with_next = pos < len(group) - 1
    for index in break_before:
        paragraphs[index].paragraph_format.page_break_before = True
