"""Collect workbook-native objects by following OPC relationships. No writes or refreshes."""
from hashlib import sha256
from posixpath import basename, dirname, join

from lxml import etree as xml
from openpyxl.utils import get_column_letter

from .WorkbookXml import attr, children, discard, enabled, first, link_issue, local


def _attributes(node):
    return dict(node.attrib) if node is not None else {}


def _protection(node):
    return {k: v for k, v in _attributes(node).items() if not k.lower().endswith(
        ("password", "hashvalue", "saltvalue", "algorithmname", "spincount"))}


def _filters(node):
    if node is None:
        return None
    columns = []
    for col in children(node, "filterColumn"):
        criteria = [dict(kind=local(n.tag), attributes=dict(n.attrib)) for n in col.iterdescendants()]
        columns.append(dict(index=col.get("colId"), criteria=criteria))
    return dict(range=node.get("ref"), columns=columns, active=any(c["criteria"] for c in columns))


def _table(book, part):
    root = book.read(part)
    fields = children(first(root, "tableColumns"), "tableColumn")
    rules = []
    for n in fields:
        for f in n:
            if local(f.tag) in ("calculatedColumnFormula", "totalsRowFormula"):
                rules.append(dict(column=n.get("name"), kind=local(f.tag), formula=f.text))
    return dict(name=root.get("displayName", root.get("name")), part=part, range=root.get("ref"),
                header_rows=int(root.get("headerRowCount", 1)), total_rows=int(root.get("totalsRowCount", 0)),
                columns=[n.get("name") for n in fields], formulas=rules,
                auto_filter=_filters(first(root, "autoFilter")), style=_attributes(first(root, "tableStyleInfo")))


def _text(node):
    if node is None:
        return None
    text = "".join(n.text or "" for n in node.iter("{*}t"))
    if text:
        return text
    return next((n.text for key in ("v", "f") for n in node.iter("{*}"+key) if n.text), None)


def _series(node, data=None):
    parent = node.getparent()
    refs, counts = [], {}
    for part in (*node, *(data if data is not None else [])):
        role = local(part.tag)
        if role in ("strDim", "numDim"):
            role = part.get("type", role)
        for ref in part.iter("{*}f"):
            if ref.text:
                refs.append(dict(role=role, formula=ref.text))
        count = next(part.iter("{*}ptCount"), None)
        if count is not None:
            counts[role] = int(count.get("val", 0))
    def field(*names):
        return next((r["formula"] for r in refs if r["role"] in names), None)
    return dict(name=_text(first(node, "tx")), name_ref=field("tx"),
                chart_type=node.get("layoutId", local(parent.tag)),
                index=_attributes(first(node, "idx")).get("val", node.get("uniqueId")),
                order=_attributes(first(node, "order")).get("val"),
                axes=[a.get("val") for a in children(parent, "axId")],
                categories=field("cat", "xVal"), values=field("val", "yVal"),
                formulae=[r["formula"] for r in refs], references=refs, cache_counts=counts)


def _chart(book, part, anchor):
    root = book.read(part)
    chart = first(root, "chart")
    if chart is None:
        chart = root
    plot = first(chart, "plotArea")
    series = []
    if plot is not None:
        data = {d.get("id"): d for d in root.iter("{*}data")}
        for group in plot.iter():
            if local(group.tag) == "ser":
                series.append(_series(group))
            elif local(group.tag) == "series":
                source = _attributes(first(group, "dataId")).get("val")
                series.append(_series(group, data.get(source)))
    title = first(chart, "title")
    pivot_source = first(root, "pivotSource")
    return dict(part=part, title=_text(title), series=series, anchor=anchor,
                title_ref=next((n.text for n in title.iter("{*}f")), None) if title is not None else None,
                pivot_source=pivot_source.findtext("{*}name") if pivot_source is not None else None,
                types=list(dict.fromkeys(s["chart_type"] for s in series)))


def _anchor(node):
    result = {"kind": local(node.tag)}
    for corner in ("from", "to"):
        position = first(node, corner)
        if position is not None:
            row = position.findtext("{*}row")
            col = position.findtext("{*}col")
            if row is not None and col is not None:
                result[corner] = get_column_letter(int(col)+1) + str(int(row)+1)
    for field in ("pos", "ext"):
        if (n := first(node, field)) is not None:
            result[field] = dict(n.attrib)
    return result


def _drawing(book, sheet, part):
    links = book.rels(part)
    found = set()
    for child in book.read(part):
        anchor = _anchor(child)
        for shape in child.iter():
            kind = local(shape.tag)
            if kind in ("chart", "chartEx") and attr(shape, "id"):
                link = links.get(attr(shape, "id"))
                if link and not link["external"] and link["target"] in book.parts:
                    found.add(link["target"])
                    sheet["charts"].append(_chart(book, link["target"], anchor))
                elif not link:
                    book.broken_links.append(link_issue(sheet["name"], anchor.get("from"),
                                                        attr(shape, "id"), "missing_chart_relationship"))
            if kind in ("pic", "sp", "cxnSp", "grpSp", "graphicFrame"):
                info = next(shape.iter("{*}cNvPr"), None)
                sheet["drawings"].append(dict(part=part, kind=kind, anchor=anchor,
                                              name=_attributes(info).get("name"), macro=shape.get("macro")))
    for kind in ("chart", "chartEx"):
        for chart in book.targets(part, kind):
            if chart not in found:
                sheet["charts"].append(_chart(book, chart, None))
                book.warnings.append(f"{part}: chart without an anchor: {chart}")


def _pivot(book, part):
    root = book.read(part)
    return dict(name=root.get("name"), range=_attributes(first(root, "location")).get("ref"),
                part=part, cache_id=root.get("cacheId"), cache=book.target(part, "pivotCacheDefinition"),
                data_fields=[dict(n.attrib) for n in children(first(root, "dataFields"), "dataField")],
                row_fields=[n.get("x") for n in children(first(root, "rowFields"), "field")],
                column_fields=[n.get("x") for n in children(first(root, "colFields"), "field")])


def _pivot_cache(book, part):
    fields = []
    with book.archive.open(part) as stream:
        events = xml.iterparse(stream, tag="{*}cacheField", resolve_entities=False, no_network=True)
        for _, node in events:
            fields.append(dict(name=node.get("name"), formula=node.get("formula"),
                               item_count=_attributes(first(node, "sharedItems")).get("count")))
            discard(node)
        root = events.root
    source = first(root, "cacheSource")
    return dict(part=part, source=_attributes(source), worksheet=_attributes(first(source, "worksheetSource")),
                records=book.target(part, "pivotCacheRecords"), record_count=root.get("recordCount"),
                refresh_on_load=enabled(root.get("refreshOnLoad")), fields=fields)


def _slicer_cache(book, part):
    root = book.read(part)
    olap = first(first(root, "data"), "olap")
    if olap is not None:
        selected = [n.get("n") for n in olap.iter("{*}selection")]
    else:
        selected = [n.get("x") for n in root.iter("{*}i") if enabled(n.get("s"))]
    return dict(part=part, name=root.get("name"), source=root.get("sourceName"), olap=olap is not None,
                pivots=[n.get("name") for n in root.iter("{*}pivotTable")], selections=selected)


def _part_digest(book, part):
    digest = sha256()
    with book.archive.open(part) as stream:
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    return dict(part=part, sha256=digest.hexdigest())


def workbook_objects(book):
    """List parts and their explicit bindings before resolving formulas and named ranges."""
    for p in sorted(book.parts):
        if p.endswith(".rels") and dirname(p).endswith("_rels"):
            book.rels(join(dirname(dirname(p)), basename(p)[:-5]))
    names = []
    for n in children(first(book.root, "definedNames"), "definedName"):
        owner = None
        if n.get("localSheetId") is not None:
            index = int(n.get("localSheetId"))
            if 0 <= index < len(book.sheets):
                owner = book.sheets[index]["name"]
        names.append(dict(name=n.get("name"), formula=n.text or "", scope=owner, hidden=enabled(n.get("hidden"))))
    calc = _attributes(first(book.root, "calcPr"))
    return dict(sheets=book.sheets, warnings=book.warnings, external_links=book.external_links,
                broken_links=book.broken_links, defined_names=names, calculation=calc,
                external_book_count=len(list(book.targets(book.part, "externalLink"))),
                iterative=enabled(calc.get("iterate")), date1904=book.date1904,
                code_name=_attributes(first(book.root, "workbookPr")).get("codeName"),
                protection=_protection(first(book.root, "workbookProtection")),
                macros=[_part_digest(book, p) for p in book.targets(book.part, "vbaProject")],
                data_models=list(book.targets(book.part, "powerPivotData")),
                pivot_caches=[_pivot_cache(book, p) for p in book.targets(book.part, "pivotCacheDefinition")],
                slicer_caches=[_slicer_cache(book, p) for p in book.targets(book.part, "slicerCache")])


def sheet_objects(book, sheet):
    sheet.update(tables=[], pivots=[], charts=[], slicers=[], controls=[], drawings=[], protected_ranges=[],
                 hidden_rows=[], hidden_columns=[], row_groups=[], column_groups=[], auto_filters=[],
                 protection={}, locked_ranges=[], default_locked=book.styles[0]["locked"], merges=[],
                 errors=[], row_styles=[], columns=[], validations=[], conditional_formats=[], hyperlinks=[])
    part = sheet["part"]
    if part not in book.parts:
        return
    for kind, inspect, field in (("table", _table, "tables"), ("pivotTable", _pivot, "pivots")):
        for target in book.targets(part, kind):
            sheet[field].append(inspect(book, target))
    for table in sheet["tables"]:
        if table["auto_filter"]:
            sheet["auto_filters"].append(table["auto_filter"] | {"table": table["name"]})
    for drawing in book.targets(part, "drawing"):
        _drawing(book, sheet, drawing)
    for target in book.targets(part, "slicer"):
        for n in book.read(target).iter("{*}slicer"):
            sheet["slicers"].append(dict(name=n.get("name"), cache=n.get("cache"), caption=n.get("caption"),
                                         part=target))
    for target in book.targets(part, "vmlDrawing"):
        for n in book.read(target).iter("{*}ClientData"):
            if n.get("ObjectType") != "Note":
                sheet["controls"].append(dict(kind=n.get("ObjectType"), macro=n.findtext("{*}FmlaMacro"),
                                               anchor=n.findtext("{*}Anchor"), part=target))
    root = book.sheet_metadata(part)
    properties = _attributes(first(root, "sheetPr"))
    sheet["code_name"] = properties.get("codeName")
    sheet["filter_mode"] = enabled(properties.get("filterMode"))
    sheet["protection"] = _protection(first(root, "sheetProtection"))
    sheet["default_hidden_rows"] = enabled(_attributes(first(root, "sheetFormatPr")).get("zeroHeight"))
    for n in root.iter("{*}protectedRange"):
        sheet["protected_ranges"].append(dict(name=n.get("name"), range=n.get("sqref", n.findtext("{*}sqref"))))
    if filt := _filters(first(root, "autoFilter")):
        sheet["auto_filters"].append(filt)
    sheet["merges"] = [n.get("ref") for n in root.iter("{*}mergeCell")]
    for n in root.iter("{*}col"):
        if "min" not in n.attrib:
            continue
        lo, hi = int(n.get("min")), int(n.get("max"))
        span = f"{get_column_letter(lo)}:{get_column_letter(hi)}"
        sheet["columns"].append(dict(range=span, start=lo, end=hi, width=n.get("width"),
                                     style=int(n.get("style", 0)), hidden=enabled(n.get("hidden"))))
        if enabled(n.get("hidden")):
            sheet["hidden_columns"].append(span)
        if n.get("outlineLevel") or enabled(n.get("collapsed")):
            sheet["column_groups"].append(dict(range=span, level=int(n.get("outlineLevel", 0)),
                                                collapsed=enabled(n.get("collapsed"))))
    for tag, field in (("dataValidation", "validations"), ("conditionalFormatting", "conditional_formats")):
        for n in root.iter("{*}"+tag):
            rules = [el for el in n.iterdescendants() if local(el.tag) in ("formula", "formula1", "formula2", "f")]
            sheet[field].append(dict(range=n.get("sqref", n.findtext("{*}sqref")), type=n.get("type"),
                                     formulas=[el.text for el in rules if el.text]))
    for n in root.iter("{*}hyperlink"):
        relation = book.rels(part).get(attr(n, "id"), {})
        sheet["hyperlinks"].append(dict(cell=n.get("ref"), location=n.get("location"), target=relation.get("target")))
    for n in root.iter("{*}control"):
        sheet["controls"].append(dict(kind="ActiveX", name=n.get("name"), macro=n.get("macro"), part=part))
