"""Worksheet-backed PivotCache dictionaries, records and tabular slicer selections."""

from datetime import datetime
from decimal import Decimal
from posixpath import basename, dirname, join

from lxml import etree as xml
from openpyxl.utils.datetime import from_excel

from .PivotSheet import MAIN, REL, RID, encode, parse, relpath, targets


EXT = "{http://schemas.microsoft.com/office/spreadsheetml/2009/9/main}"
PKG_REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
CONTENT = "{http://schemas.openxmlformats.org/package/2006/content-types}"


def flag(node, key, fallback=False):
    return node.get(key, "1" if fallback else "0") in ("1", "true")


def _key(kind, value):
    if kind == "n":
        value = Decimal(value)
    elif kind == "s":
        value = value.casefold()
    elif kind == "d":
        value = value.removesuffix(".000")
    return kind, value


def _item(value, is_date, epoch):
    if value is None or value == "":
        return "m", None
    if isinstance(value, bool):
        return "b", "1" if value else "0"
    if isinstance(value, Decimal):
        if is_date:
            converted = from_excel(float(value), epoch)
            if isinstance(converted, datetime):
                return "d", converted.isoformat()
        return "n", value
    return "s", value


def _append(parent, kind, value):
    entry = xml.SubElement(parent, MAIN + kind)
    if value is not None:
        entry.set("v", str(value))


class Field:
    """Old indexes are local to a cache. Item identity survives reordering and case changes."""

    def __init__(self, node, indexed):
        self.name = node.get("name")
        self.shared = node.find(MAIN + "sharedItems")
        if self.shared is None:
            self.shared = xml.Element(MAIN + "sharedItems")
            node.insert(0, self.shared)
        self.old = [_key(xml.QName(item).localname, item.get("v")) for item in self.shared]
        self.indexed = indexed or bool(self.old)
        self.dates = flag(self.shared, "containsDate")
        self.labels = {}
        self.index = {}

    def collect(self, value, epoch):
        kind, value = _item(value, self.dates, epoch)
        key = _key(kind, value)
        self.labels.setdefault(key, value)
        return key

    def finish(self):
        shared = self.shared
        shared[:] = []
        kinds = {kind for kind, _ in self.labels}
        for attr in ("minValue", "maxValue", "minDate", "maxDate", "count", "containsInteger"):
            shared.attrib.pop(attr, None)
        shared.set("containsBlank", str(int("m" in kinds)))
        shared.set("containsNumber", str(int("n" in kinds)))
        shared.set("containsString", str(int("s" in kinds or "b" in kinds)))
        shared.set("containsDate", str(int("d" in kinds)))
        shared.set("containsNonDate", str(int(bool(kinds - {"d", "m"}))))
        shared.set("containsMixedTypes", str(int(len(kinds - {"m"}) > 1)))
        shared.set("containsSemiMixedTypes", str(int(bool(kinds - {"n", "d"}))))
        for kind, suffix in (("n", "Value"), ("d", "Date")):
            values = [v for k, v in self.labels if k == kind]
            if values:
                shared.set("min" + suffix, str(min(values)))
                shared.set("max" + suffix, str(max(values)))
                if kind == "n" and all(v == v.to_integral_value() for v in values):
                    shared.set("containsInteger", "1")
        if self.indexed:
            for key, value in self.labels.items():
                self.index[key] = len(self.index)
                _append(shared, key[0], value)
            shared.set("count", str(len(self.index)))


def _records(parts, path, cache):
    existing = targets(parts, path, "pivotCacheRecords")
    if existing:
        part = next(iter(existing.values()))
        root = parse(parts[part])
        root[:] = [child for child in root if child.tag != MAIN + "r"]
        cache.set(RID, next(iter(existing)))
        return part, root
    # Some writers store only refreshOnLoad. Create an actual records part and both links.
    idx = 1
    while (part := join(dirname(path), f"pivotCacheRecords{idx}.xml")) in parts:
        idx += 1
    link_path = relpath(path)
    links = (parse(parts[link_path]) if link_path in parts else
             xml.Element(PKG_REL + "Relationships", nsmap={None: PKG_REL[1:-1]}))
    used = {e.get("Id") for e in links}
    rid = next(f"rId{i}" for i in range(1, len(used) + 2) if f"rId{i}" not in used)
    xml.SubElement(links, PKG_REL + "Relationship", Id=rid, Type=REL + "/pivotCacheRecords", Target=basename(part))
    parts[link_path] = encode(links)
    cache.set(RID, rid)
    types = parse(parts["[Content_Types].xml"])
    xml.SubElement(types, CONTENT + "Override", PartName="/" + part,
                   ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml")
    parts["[Content_Types].xml"] = encode(types)
    return part, xml.Element(MAIN + "pivotCacheRecords", nsmap={None: MAIN[1:-1]})


def update_cache(parts, path, cache, sheet, bounds, indexed):
    left, top, right, bottom = bounds
    nodes = cache.find(MAIN + "cacheFields")
    if len(nodes) != right - left + 1 or any(n.find(MAIN + "fieldGroup") is not None for n in nodes):
        raise ValueError(f"{path}: grouped or calculated fields require a matching cache layout")
    fields = [Field(node, i in indexed) for i, node in enumerate(nodes)]
    records = [tuple(f.collect(sheet.read(row, left + i), sheet.epoch) for i, f in enumerate(fields))
               for row in range(top + 1, bottom + 1)]
    for f in fields:
        f.finish()
    part, root = _records(parts, path, cache)
    for record in records:
        row = xml.SubElement(root, MAIN + "r")
        for f, key in zip(fields, record):
            if f.indexed:
                _append(row, "x", f.index[key])
            else:
                _append(row, key[0], f.labels[key])
    for ext in root.findall(MAIN + "extLst"):
        root.append(ext)
    root.set("count", str(len(records)))
    cache.set("recordCount", str(len(records)))
    cache.set("refreshOnLoad", "1")
    cache.set("saveData", "1")
    parts[part] = encode(root)
    parts[path] = encode(cache)
    return fields, records


def slicers_for_cache(parts, paths, cache, pivots):
    extension = cache.find(".//" + EXT + "pivotCacheDefinition")
    cache_id = extension.get("pivotCacheId") if extension is not None else None
    columns = [f.get("name").casefold() for f in cache.find(MAIN + "cacheFields")]
    result = []
    for path in paths:
        root = parse(parts[path])
        tabular = root.find(".//" + EXT + "tabular")
        if tabular is None:
            continue
        links = {(n.get("tabId"), n.get("name")) for n in root.iter(EXT + "pivotTable")}
        if links and not links.intersection(pivots):
            continue
        if not links and (not cache_id or cache_id != tabular.get("pivotCacheId")):
            continue
        column = root.get("sourceName").casefold()
        if column in columns:
            result.append((path, root, tabular, columns.index(column), links))
    return result


def update_slicers(parts, slicers, fields, records, report):
    filters = {}
    for path, root, tabular, col, links in slicers:
        field = fields[col]
        items = tabular.find(EXT + "items")
        if items is None:
            items = xml.SubElement(tabular, EXT + "items")
        old = {field.old[int(item.get("x"))] for item in items if flag(item, "s")}
        selected = old.intersection(field.index) if old and len(old) < len(items) else set(field.index)
        if not selected and field.index:
            selected = set(field.index)
            report["warnings"].append(f"{path}: selection no longer exists; showing current items")
        items[:] = []
        keys = list(field.index)
        if tabular.get("sortOrder") != "natural":
            keys.sort(reverse=tabular.get("sortOrder") == "descending")
        for key in keys:
            xml.SubElement(items, EXT + "i", x=str(field.index[key]), s=str(int(key in selected)))
        items.set("count", str(len(items)))
        for id_ in links:
            filters.setdefault(id_, {})[col] = selected
        report["slicers"].append({"name": root.get("name"), "count": len(items), "selected": len(selected)})
    for path, root, tabular, col, links in slicers:
        other = [filters[id_] for id_ in links if len(filters[id_]) > 1]
        if other and tabular.get("crossFilter") != "none":
            visible = {rec[col] for rec in records
                       if any(all(rec[i] in chosen for i, chosen in group.items() if i != col)
                              for group in other)}
            keys = list(fields[col].index)
            for item in tabular.find(EXT + "items"):
                if keys[int(item.get("x"))] not in visible:
                    item.set("nd", "1")
        parts[path] = encode(root)
    return filters
