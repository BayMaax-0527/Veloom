"""Native PowerPoint references, chart data, paragraph layout and playback."""
from collections import Counter
from copy import deepcopy
from functools import lru_cache
from itertools import count
import re
from unicodedata import east_asian_width, combining
from uuid import uuid4

from lxml import etree as ET
from PIL import ImageFont
from pptx import Presentation
from pptx.chart.data import BubbleChartData, CategoryChartData, XyChartData
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.oxml.ns import qn
from pptx.shapes.group import GroupShape

_NS = {p: qn(p + ":x")[1:-2] for p in ("p", "a", "c", "r")}
_P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"


def _local(el):
    return ET.QName(el).localname


def _find(el, path):
    return el.find(path, _NS) if el is not None else None


def _xml(el):
    return ET.tostring(el, encoding="unicode") if el is not None else None


def _pt(emu):
    return round(float(emu or 0) / 12700, 3)


_SAFE_XML_PARSER = ET.XMLParser(resolve_entities=False, no_network=True)


def _theme(master):
    part = next((r.target_part for r in master.part.rels.values()
                 if r.reltype == RT.THEME and not r.is_external), None)
    if part is None:
        return {}
    try:
        root = ET.fromstring(part.blob, _SAFE_XML_PARSER)
    except ET.XMLSyntaxError:
        return {}
    scheme = _find(root, ".//a:clrScheme")
    colors = {}
    if scheme is not None:
        for item in scheme:
            if len(item):
                colors[_local(item)] = item[0].get("lastClr") or item[0].get("val")
    fonts = {}
    for key in ("major", "minor"):
        block = _find(root, ".//a:" + key + "Font")
        if block is not None:
            fonts[key] = {f.get("script", _local(f)): f.get("typeface")
                          for f in block if f.get("typeface")}
    return {"name": root.get("name"), "colors": colors, "fonts": fonts}


def _color(el, theme):
    if el is None or not len(el):
        return None
    node = el[0]
    key = node.get("lastClr") or node.get("val")
    return {"type": _local(node), "key": key, "value": theme.get("colors", {}).get(key, key),
            "transforms": {_local(x): x.get("val") for x in node}}


def _inherited(shape, level):
    """Resolve the presentation, master text style, placeholders and local list style."""
    slide = shape.part.slide
    master = slide.slide_layout.slide_master
    key = "otherStyle"
    parents = [shape]
    if shape.is_placeholder:
        ph = _find(shape.element, ".//p:ph")
        kind = ph.get("type", "obj") if ph is not None else "obj"
        key = ("titleStyle" if kind in ("title", "ctrTitle") else
               "bodyStyle" if kind in ("body", "obj", "subTitle") else "otherStyle")
        while getattr(parents[-1], "_base_placeholder", None) is not None:
            parents.append(parents[-1]._base_placeholder)
    level_tag = f"a:lvl{level + 1}pPr"
    defaults = shape.part.package.presentation_part._element
    yield _find(defaults, "p:defaultTextStyle/" + level_tag)
    yield _find(master.element, "p:txStyles/p:" + key + "/" + level_tag)
    for parent in reversed(parents):
        yield _find(parent.element, "p:txBody/a:lstStyle/" + level_tag)


def _text_style(sources, theme):
    props = {"pt": 18.0, "bold": False, "italic": False}
    for src in sources:
        if src is None:
            continue
        if "sz" in src.attrib:
            props["pt"] = int(src.get("sz")) / 100
        for name, attr in (("bold", "b"), ("italic", "i")):
            if attr in src.attrib:
                props[name] = src.get(attr) in ("1", "true")
        for tag, font in (("latin", "font"), ("ea", "east_asian_font")):
            face = _find(src, "a:" + tag)
            if face is None or not face.get("typeface"):
                continue
            name = face.get("typeface")
            if name.startswith("+"):
                fonts = theme.get("fonts", {}).get("major" if "+mj" in name else "minor", {})
                name = fonts.get("Hans" if tag == "ea" else "latin", name)
            props[font] = name
        paint = _color(_find(src, "a:solidFill"), theme)
        if paint:
            props["color"] = paint
    return props


@lru_cache(maxsize=128)
def _font(family, bold, size):
    # Let Pillow use platform font locations. CJK fallback uses a full em if
    # there is no installed family. Do not substitute a half-width Latin .notdef.
    if any(sep in family for sep in ("/", "\\", ":")):
        return None
    compact = family.replace(" ", "")
    names = ([family + " Bold.ttf", compact + "-Bold.ttf"] if bold else [])
    names += [family + ".ttf", family + ".ttc", compact + ".ttf", compact + ".ttc"]
    for name in names:
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return None


@lru_cache(maxsize=16384)
def _width(ch, family, bold, pt):
    if combining(ch):
        return 0
    if ch == "\t":
        return pt * 2
    scale = max(1, round(pt * 4))
    font = _font(family, bold, scale)
    if east_asian_width(ch) in ("W", "F"):
        return max(pt, font.getlength(ch) * pt / scale) if font else pt
    if font:
        return font.getlength(ch) * pt / scale
    return pt * (0.32 if ch in " il.,:!'" else 0.86 if ch in "MW@" else 0.57)


def _spacing(props, tag, em, default=0):
    for prop in reversed(props):
        elem = _find(prop, "a:" + tag)
        if elem is not None and len(elem):
            value = int(elem[0].get("val", "0"))
            return value / 100 if _local(elem[0]) == "spcPts" else em * value / 100000
    return default


def _geometry(shape):
    body = _find(shape.element, "p:txBody/a:bodyPr")
    attrs = {} if body is None else body.attrib
    width = _pt(shape.width) - sum(_pt(attrs.get(key, 91440)) for key in ("lIns", "rIns"))
    height = _pt(shape.height) - sum(_pt(attrs.get(key, 45720)) for key in ("tIns", "bIns"))
    return width, height


def _paragraph(shape, elem, theme, width):
    ppr = _find(elem, "a:pPr")
    level = int(ppr.get("lvl", 0)) if ppr is not None else 0
    layers = list(_inherited(shape, level)) + [ppr]
    attrs = {key: value for node in layers if node is not None for key, value in node.items()}
    defaults = [_find(layer, "a:defRPr") for layer in layers]
    runs = []
    for child in elem:
        if _local(child) in ("r", "fld", "br"):
            t = _find(child, "a:t")
            text = "\v" if _local(child) == "br" else (t.text or "") if t is not None else ""
            runs.append({"text": text, **_text_style(defaults + [_find(child, "a:rPr")], theme)})
    if not runs:
        runs.append({"text": "", **_text_style(defaults + [_find(elem, "a:endParaRPr")], theme)})
    em = max(r["pt"] for r in runs)
    usable = width - _pt(attrs.get("marL")) - _pt(attrs.get("marR"))
    limit = usable - max(0, _pt(attrs.get("indent")))
    advances, chars = [], []
    for r in runs:
        for char in r["text"]:
            key = "east_asian_font" if east_asian_width(char) in ("W", "F") else "font"
            family = r.get(key) or ("Hiragino Sans GB" if key != "font" else "Arial")
            advances.append(_width(char, family, r["bold"], r["pt"]))
            chars.append(char)
    # Offsets refer to original text, including spaces and explicit line breaks.
    ends = []
    pos = start = last_break = 0
    used = 0
    while pos < len(chars):
        c = chars[pos]
        if c in "\v\n":
            pos += 1
            ends.append(pos)
        elif used + advances[pos] > limit and pos > start:
            pos = last_break if last_break > start else pos
            ends.append(pos)
        else:
            used += advances[pos]
            pos += 1
            if c.isspace() or c in "-/" or east_asian_width(c) in ("W", "F"):
                last_break = pos
            continue
        used, start, last_break, limit = 0, pos, pos, usable
    if not ends or start < len(chars) or chars[-1] in "\v\n":
        ends.append(len(chars))
    line = _spacing(layers, "lnSpc", em * 1.2, em * 1.2)
    extra = _spacing(layers, "spcBef", em) + _spacing(layers, "spcAft", em)
    return {"text": "".join(chars), "runs": runs, "level": level, "align": attrs.get("algn"),
            "lines": len(ends), "line_ends": ends, "line_pt": line,
            "spacing_pt": extra, "height_pt": round(line * len(ends) + extra, 3)}


def _series(shape):
    chart = shape.chart
    groups = []
    for graph in chart._chartSpace.iter(qn("c:ser")):
        series = {}
        for field in ("tx", "cat", "xVal", "val", "yVal", "bubbleSize"):
            node = _find(graph, "c:" + field)
            if node is None:
                continue
            formula = _find(node, ".//c:f")
            numeric = _find(node, "c:numRef") is not None or _find(node, "c:numLit") is not None
            points = {}
            for pt in node.iter(qn("c:pt")):
                item = _find(pt, "c:v")
                if item is not None:
                    value = item.text
                    if numeric and value:
                        try:
                            value = float(value)
                        except ValueError:
                            pass
                    points[int(pt.get("idx"))] = value
            direct = _find(node, "c:v")
            length = _find(node, ".//c:ptCount")
            count_points = int(length.get("val")) if length is not None else max(points, default=-1) + 1
            series[field] = {"formula": formula.text if formula is not None else None,
                             "values": [direct.text] if direct is not None else
                             [points.get(i) for i in range(count_points)]}
        groups.append({"type": _local(graph.getparent()), **series})
    return {"series": groups, "data_sources": [rel.target_ref for rel in chart.part.rels.values()
                                                if rel.reltype == RT.PACKAGE]}


def _shapes(items, transform=(1, 1, 0, 0)):
    sx, sy, dx, dy = transform
    for shape in items:
        x = (shape.left or 0) * sx + dx
        y = (shape.top or 0) * sy + dy
        w, h = (shape.width or 0) * sx, (shape.height or 0) * sy
        yield shape, [_pt(v) for v in (x, y, w, h)]
        if isinstance(shape, GroupShape):
            xf = _find(shape.element, "p:grpSpPr/a:xfrm")
            off = _find(xf, "a:chOff")
            ext = _find(xf, "a:chExt")
            child_sx = w / int(ext.get("cx")) if ext is not None and int(ext.get("cx")) else sx
            child_sy = h / int(ext.get("cy")) if ext is not None and int(ext.get("cy")) else sy
            ox = int(off.get("x")) if off is not None else 0
            oy = int(off.get("y")) if off is not None else 0
            yield from _shapes(shape.shapes, (child_sx, child_sy, x - ox * child_sx, y - oy * child_sy))


def _shape_info(shape, rect, area, theme):
    info = {"id": shape.shape_id, "name": shape.name, "box_pt": rect,
            "rotation": shape.rotation, "area_fraction": round(rect[2] * rect[3] / area, 5)}
    kind = _local(shape.element)
    props = _find(shape.element, "p:spPr")
    fill = next((item for item in props if _local(item).endswith("Fill")), None) if props is not None else None
    if fill is not None and _local(fill) != "noFill":
        info["fill"] = {"type": _local(fill), "color": _color(fill, theme)}
    elif fill is None:
        ref = _find(shape.element, "p:style/a:fillRef")
        if ref is not None and ref.get("idx") != "0":
            info["fill"] = {"type": "style", "color": _color(ref, theme)}
    if isinstance(shape, GroupShape):
        kind = "group"
        info["children"] = [s.shape_id for s in shape.shapes]
    elif shape.has_chart:
        kind = "chart"
        info["chart"] = _series(shape)
    elif shape.has_table:
        kind = "table"
        info["rows"] = [[cell.text for cell in row.cells] for row in shape.table.rows]
        paragraphs = []
        for ri, row in enumerate(shape.table.rows):
            for ci, cell in enumerate(row.cells):
                if cell.is_spanned or not cell.text:
                    continue
                width = sum(shape.table.columns[k].width for k in range(ci, ci + cell.span_width))
                inner = _pt(width - cell.margin_left - cell.margin_right)
                for p in cell.text_frame.paragraphs:
                    paragraphs.append({"cell": [ri, ci], **_paragraph(shape, p._p, theme, inner)})
        info.update(paragraphs=paragraphs, characters=sum(len(p["text"]) for p in paragraphs))
    elif shape.has_text_frame and shape.text:
        kind = "text"
        width, height = _geometry(shape)
        paras = [_paragraph(shape, p._p, theme, width) for p in shape.text_frame.paragraphs]
        estimate = round(sum(p["height_pt"] for p in paras), 3)
        info.update(paragraphs=paras, characters=len(shape.text), estimated_height_pt=estimate,
                    available_height_pt=height, overflow_pt=max(0, estimate - height))
    elif kind == "pic":
        kind = "image"
    elif "fill" in info:
        kind = "color_block"
    info["kind"] = kind
    return info


def _motion(slide):
    root = slide.element
    transition = _find(root, "p:transition")
    if transition is None:
        transition = _find(root, ".//p:transition")
    timing = _find(root, "p:timing")
    result = {"transition": None, "animations": [], "issues": [],
              "timing_xml": _xml(timing), "transition_xml": _xml(transition)}
    if transition is not None:
        result["transition"] = {"effect": _local(transition[0]) if len(transition) else None,
                                "attributes": {ET.QName(k).localname: v for k, v in transition.items()}}
    if timing is None:
        return result
    targets = {str(shape.shape_id): shape for shape, _ in _shapes(slide.shapes)}
    for node in timing.iter(qn("p:spTgt")):
        key = node.get("spid")
        shape = targets.get(key)
        if shape is None:
            result["issues"].append({"missing_shape": key})
        rng = _find(node, "p:txEl/p:pRg")
        bounds = None
        if rng is not None:
            bounds = [int(rng.get(k)) for k in ("st", "end")]
            if shape is not None and (not shape.has_text_frame or bounds[0] < 0 or
                                      bounds[1] >= len(shape.text_frame.paragraphs) or bounds[0] > bounds[1]):
                result["issues"].append({"shape_id": key, "invalid_range": bounds})
        behavior = next((a for a in node.iterancestors() if _local(a) in ("cBhvr", "cMediaNode")), None)
        if behavior is None:
            continue
        effect = behavior.getparent()
        if _local(effect) == "set":
            continue
        ct = _find(behavior, "p:cTn")
        owner = next((a for a in effect.iterancestors(qn("p:cTn")) if a.get("nodeType")), None)
        delays = [_find(a, "p:stCondLst/p:cond") for a in effect.iterancestors(qn("p:cTn"))]
        result["animations"].append({
            "shape_id": int(key), "paragraph_range": bounds, "effect": effect.get("filter", _local(effect)),
            "trigger": owner.get("nodeType") if owner is not None else None,
            "duration": ct.get("dur") if ct is not None else None,
            "delays": [d.get("delay") for d in reversed(delays) if d is not None],
        })
    return result


def inspect_pptx_reference(pptx_path):
    """Return JSON-safe page reference parameters. Boxes are [x,y,w,h] in points.
    Density uses summed bounding-box fractions, not the union of overlapping objects.
    """
    prs = Presentation(pptx_path)
    w, h = _pt(prs.slide_width), _pt(prs.slide_height)
    result = {"width_pt": w, "height_pt": h, "masters": [], "slides": []}
    sizes = Counter()
    for master in prs.slide_masters:
        theme = _theme(master)
        result["masters"].append({
            "part": str(master.part.partname), "name": master.name, "theme": theme,
            "layouts": [layout.name for layout in master.slide_layouts],
            "text_styles_xml": _xml(_find(master.element, "p:txStyles")),
            "objects": [{"name": s.name, "box_pt": box, "kind": _local(s.element)}
                        for s, box in _shapes(master.shapes)],
        })
    for number, slide in enumerate(prs.slides, 1):
        layout = slide.slide_layout
        master = str(layout.slide_master.part.partname)
        theme = next(m["theme"] for m in result["masters"] if m["part"] == master)
        objects = [_shape_info(s, rect, w * h, theme) for s, rect in _shapes(slide.shapes)]
        areas = Counter()
        for obj in objects:
            if obj["kind"] != "group":  # Its descendants already contribute to the areas.
                areas[obj["kind"]] += obj["area_fraction"]
            for p in obj.get("paragraphs", ()):
                for run in p["runs"]:
                    sizes[run["pt"]] += len(run["text"])
        result["slides"].append({
            "number": number, "name": slide.name, "master": master, "layout": layout.name,
            "objects": objects, "characters": sum(obj.get("characters", 0) for obj in objects),
            "area_fractions": {k: round(v, 5) for k, v in areas.items()}, **_motion(slide),
        })
    result["font_sizes_pt"] = sorted(sizes, reverse=True)
    result["characters_by_size"] = dict(sizes)
    return result


def replace_pptx_chart(shape, categories, series):
    """Update a native chart, its references, caches and editable embedded workbook.
    Pass {name: values} or (name, values) pairs. For bubble charts use (y, size) values.
    """
    chart = shape.chart
    labels = list(categories)
    pairs = list(series.items() if hasattr(series, "items") else series)
    bubble = _find(chart._chartSpace, ".//c:bubbleChart") is not None
    xy = _find(chart._chartSpace, ".//c:scatterChart") is not None
    data = BubbleChartData() if bubble else XyChartData() if xy else CategoryChartData()
    if not xy and not bubble:
        data.categories = labels
    for name, raw in pairs:
        values = list(raw)
        if len(values) != len(labels):
            raise ValueError(f"{name}: expected {len(labels)} values, got {len(values)}")
        if bubble or xy:
            out = data.add_series(name)
            for x, point in zip(labels, values):
                if bubble:
                    out.add_data_point(x, *point)
                else:
                    out.add_data_point(x, point)
        else:
            data.add_series(name, values)
    chart.replace_data(data)
    return _series(shape)


def _p(parent, name, **attrs):
    return ET.SubElement(parent, qn("p:" + name), {k: str(v) for k, v in attrs.items()})


def _condition(node, delay):
    _p(_p(node, "stCondLst"), "cond", delay=delay)


def _playback(group, next_id, shape_id, paragraph, group_id, trigger, duration, delay):
    owner = _p(_p(group, "par"), "cTn", id=next(next_id), fill="hold")
    _condition(owner, delay)
    effect = _p(_p(_p(owner, "childTnLst"), "par"), "cTn", id=next(next_id),
                presetID=10, presetClass="entr", presetSubtype=0, fill="hold",
                grpId=group_id, nodeType=trigger)
    _condition(effect, 0)
    children = _p(effect, "childTnLst")
    visible = _p(children, "set")
    fade = _p(children, "animEffect", transition="in", filter="fade")
    for item in (visible, fade):
        behavior = _p(item, "cBhvr")
        ct = _p(behavior, "cTn", id=next(next_id), dur=1 if item is visible else duration, fill="hold")
        if item is visible:
            _condition(ct, 0)
        target = _p(_p(behavior, "tgtEl"), "spTgt", spid=shape_id)
        _p(_p(target, "txEl"), "pRg", st=paragraph, end=paragraph)
        if item is visible:
            _p(_p(behavior, "attrNameLst"), "attrName").text = "style.visibility"
            _p(_p(item, "to"), "strVal", val="visible")


def _visible_paragraphs(shape):
    return [i for i, p in enumerate(shape.text_frame.paragraphs) if p.text.strip()]


def _fade_tree(shapes, trigger, duration, delay):
    tree = ET.Element(qn("p:timing"))
    ids = count(1)
    root = _p(_p(_p(tree, "tnLst"), "par"), "cTn", id=next(ids),
              dur="indefinite", restart="never", nodeType="tmRoot")
    seq = _p(_p(root, "childTnLst"), "seq", concurrent=1, nextAc="seek")
    main = _p(seq, "cTn", id=next(ids), dur="indefinite", nodeType="mainSeq")
    sequence = _p(main, "childTnLst")
    for event in ("Prev", "Next"):
        condition = _p(_p(seq, event.lower() + "CondLst"), "cond", evt="on" + event, delay=0)
        _p(_p(condition, "tgtEl"), "sldTgt")
    builds = _p(tree, "bldLst")
    timeline = None
    index = 0
    for group_id, shape in enumerate(shapes):
        paragraphs = _visible_paragraphs(shape)
        if paragraphs:
            _p(builds, "bldP", spid=shape.shape_id, grpId=group_id, build="p")
        for number in paragraphs:
            click = trigger == "on_click"
            if timeline is None or click:
                group = _p(_p(sequence, "par"), "cTn", id=next(ids), fill="hold")
                _condition(group, "indefinite" if click else 0)
                timeline = _p(group, "childTnLst")
            kind = "clickEffect" if click else "withEffect" if index == 0 else "afterEffect"
            offset = delay if click else index * (duration + delay)
            _playback(timeline, ids, shape.shape_id, number, group_id, kind, duration, offset)
            index += 1
    return tree if index else None


def _set_motion_part(slide, name, new):
    root = slide.element
    for old in list(root):
        if _local(old) == name or (_local(old) == "AlternateContent" and
                                   _find(old, ".//p:" + name) is not None):
            root.remove(old)
    if new is not None:
        before = ("timing", "extLst") if name == "transition" else ("extLst",)
        pos = next((i for i, node in enumerate(root) if _local(node) in before), len(root))
        root.insert(pos, new)


def _remove_effects(sequence, discarded):
    """Remove the largest animation branches that affect only the discarded targets."""
    position = len(sequence)
    for target in discarded:
        branch = next((n for n in target.iterancestors()
                       if _local(n) in ("anim", "animEffect", "set", "animMotion", "animScale", "animRot",
                                        "animClr", "cmd", "video", "audio")), None)
        if branch is None:
            continue
        for parent in branch.iterancestors():
            if parent is sequence or any(t not in discarded for t in parent.iter(qn("p:spTgt"))):
                break
            if _local(parent) == "par":
                branch = parent
        if branch.getparent() is sequence:
            position = min(position, sequence.index(branch))
        if branch.getparent() is not None:
            branch.getparent().remove(branch)
    return position


def _merge_shape_effects(slide, ids, tree):
    """Replace the selected objects' effects without dropping other targets."""
    old = _find(slide.element, "p:timing")
    sequence = _find(old, ".//p:cTn[@nodeType='mainSeq']/p:childTnLst")
    if sequence is None:
        return tree
    keep = {str(shape.shape_id) for shape, _ in _shapes(slide.shapes)} - set(map(str, ids))
    if not any(node.get("spid") in keep for node in old.iter(qn("p:spTgt"))):
        return tree
    position = _remove_effects(sequence, {t for t in old.iter(qn("p:spTgt")) if t.get("spid") not in keep})
    builds = _find(old, "p:bldLst")
    if builds is not None:
        for item in list(builds):
            if item.get("spid") not in keep:
                builds.remove(item)
    if tree is not None:
        next_id = count(1 + max(int(item.get("id", 0)) for item in old.iter(qn("p:cTn"))))
        group_offset = 1 + max((int(n.get("grpId")) for n in old.iter() if n.get("grpId")), default=-1)
        for item in tree.iter():
            if item.get("grpId"):
                item.set("grpId", str(group_offset + int(item.get("grpId"))))
        for node in tree.iter(qn("p:cTn")):
            node.set("id", str(next(next_id)))
        additions = _find(tree, ".//p:cTn[@nodeType='mainSeq']/p:childTnLst")
        sequence[position:position] = list(additions)
        if builds is None:
            builds = _p(old, "bldLst")
        builds.extend(list(_find(tree, "p:bldLst")))
    return old


def _inherited_fade(slide, box):
    """Only extend a uniform preset. A custom subset or mixed sequence stays native."""
    events = _motion(slide)["animations"]
    own = [e for e in events if e["shape_id"] == box.shape_id]
    if not own:
        return None
    # Clicks have independent steps. Automatic fades share one clock, so the
    # following boxes must move with added/removed paragraphs in the first box.
    click = own[0]["trigger"] == "clickEffect"
    if click:
        start = events.index(own[0])
        if events[start:start + len(own)] != own:
            return None  # Don't regroup interleaved clicks.
        events = own
    ids = list(dict.fromkeys(e["shape_id"] for e in events))
    for effect in slide.element.iter(qn("p:animEffect")):
        if effect.get("transition") != "in" and any(int(t.get("spid")) in ids for t in effect.iter(qn("p:spTgt"))):
            return None
    shapes = {s.shape_id: s for s, _ in _shapes(slide.shapes) if s.has_text_frame}
    expected = [(key, [i, i]) for key in ids if key in shapes for i in _visible_paragraphs(shapes[key])]
    if [(e["shape_id"], e["paragraph_range"]) for e in events] != expected:
        return None
    duration = events[0]["duration"]
    if not duration or not duration.isdigit():
        return None
    ms = int(duration)
    offsets = [max((int(t) for t in e["delays"] if t and t.isdigit()), default=0) for e in events]
    delay = offsets[0] if click else (offsets[1] - ms if len(offsets) > 1 else 0)
    if delay < 0:
        return None
    for i, event in enumerate(events):
        trigger = "clickEffect" if click else "afterEffect" if i else "withEffect"
        if (event["effect"] != "fade" or event["trigger"] != trigger or event["duration"] != duration
                or offsets[i] != (delay if click else i * (ms + delay))):
            return None
    return {"shape_ids": ids, "animation": "paragraph_fade", "duration_ms": ms, "delay_ms": delay,
            "trigger": "on_click" if click else "after_previous"}


def _resize_paragraph_ranges(slide, box):
    """When text shrinks keep native timings and triggers, including custom effects."""
    timing = _find(slide.element, "p:timing")
    sequence = _find(timing, ".//p:cTn[@nodeType='mainSeq']/p:childTnLst")
    if sequence is None:
        return
    last = len(box.text_frame.paragraphs) - 1
    discarded = set()
    for node in timing.iter(qn("p:spTgt")):
        if node.get("spid") != str(box.shape_id):
            continue
        bounds = _find(node, "p:txEl/p:pRg")
        if bounds is not None:
            if int(bounds.get("st")) > last:
                discarded.add(node)
            elif int(bounds.get("end")) > last:
                bounds.set("end", str(last))
    _remove_effects(sequence, discarded)


def apply_pptx_timing_preset(slide, preset):
    """Set native slide transition and/or paragraph fade. Accept 'fade' (transition),
    'paragraph_fade' (both), or a dict with transition, animation, shape_ids (in
    playback order), trigger ('on_click' or 'after_previous'), duration_ms,
    delay_ms, transition_ms and optional advance_ms. 'none' removes an effect.
    With shape_ids only the named objects are rebound. Unspecified effects are preserved.
    """
    if isinstance(preset, str):
        preset = ({"transition": "fade", "animation": "paragraph_fade"}
                  if preset == "paragraph_fade" else {"transition": preset})
    if "animation" in preset:
        effect = preset["animation"]
        if effect not in ("paragraph_fade", "none", None):
            raise ValueError("Unknown animation: " + str(effect))
        trigger = preset.get("trigger", "on_click")
        if trigger not in ("on_click", "after_previous"):
            raise ValueError("Unknown trigger: " + str(trigger))
        available = {s.shape_id: s for s, _ in _shapes(slide.shapes) if s.has_text_frame}
        ids = list(preset.get("shape_ids", available))
        shapes = [available[int(k)] for k in ids] if effect == "paragraph_fade" else []
        tree = _fade_tree(shapes, trigger, int(preset.get("duration_ms", 450)), int(preset.get("delay_ms", 0)))
        if "shape_ids" in preset:
            tree = _merge_shape_effects(slide, ids, tree)
    if "transition" in preset:
        name = preset["transition"]
        transition = None
        if name and name != "none":
            ms = int(preset.get("transition_ms", 600))
            transition = ET.Element(qn("p:transition"), nsmap={"p14": _P14})
            transition.set("spd", "fast" if ms < 500 else "med" if ms < 1000 else "slow")
            transition.set("{" + _P14 + "}dur", str(ms))
            if preset.get("advance_ms") is not None:
                transition.set("advTm", str(int(preset["advance_ms"])))
            transition.set("advClick", "1" if preset.get("advance_on_click", True) else "0")
            _p(transition, name)
        _set_motion_part(slide, "transition", transition)
    if "animation" in preset:
        _set_motion_part(slide, "timing", tree)
    return _motion(slide)


def _copy_rels(source, dest, root, original_slide, new_slide):
    """Copy local relationships, cloning chart/workbook data but sharing static assets."""
    mapping = {}
    package = source.package
    for rel in source.rels.values():
        if rel.reltype == RT.NOTES_SLIDE:
            continue  # speaker notes for the source page stay on that page
        target = rel.target_ref if rel.is_external else rel.target_part
        if not rel.is_external and target is original_slide:
            target = new_slide
        elif not rel.is_external and rel.reltype in (RT.CHART, RT.PACKAGE):
            pattern = re.sub(r"\d*(\.[^./]+)$", r"%d\1", str(target.partname))
            old = target
            target = type(old).load(package.next_partname(pattern), old.content_type, package, old.blob)
            if rel.reltype == RT.CHART:
                _copy_rels(old, target, target._element, original_slide, new_slide)
        mapping[rel.rId] = dest.relate_to(target, rel.reltype, rel.is_external)
    for node in root.iter():
        for name, value in node.items():
            if name.startswith("{" + _NS["r"] + "}") and value in mapping:
                node.set(name, mapping[value])


def _insert_copy(prs, slide, index):
    new = prs.slides.add_slide(slide.slide_layout)
    for node in list(new.element):
        new.element.remove(node)
    new.element.attrib.update(slide.element.attrib)
    for child in slide.element:
        new.element.append(deepcopy(child))
    _copy_rels(slide.part, new.part, new.element, slide.part, new.part)
    for node in new.element.iter():
        if _local(node) == "creationId":
            if "id" in node.attrib:
                node.set("id", "{" + str(uuid4()).upper() + "}")
            if "val" in node.attrib:
                node.set("val", str(uuid4().int % (1 << 32)))
    # python-pptx adds placeholders before copying. Discard the cached spTree.
    new.__dict__.pop("shapes", None)
    new.__dict__.pop("placeholders", None)
    order = prs.slides._sldIdLst
    order.insert(index, order[-1])
    return new


def _with_text(elem, text):
    """Keep paragraph formatting and use the template run style for newly authored text."""
    clone = deepcopy(elem)
    rpr = _find(clone, "a:r/a:rPr")
    if rpr is None:
        rpr = _find(clone, "a:endParaRPr")
    for child in list(clone):
        if _local(child) in ("r", "br", "fld"):
            clone.remove(child)
    for i, line in enumerate(text.split("\v")):
        if i:
            clone.append(ET.Element(qn("a:br")))
        run = ET.SubElement(clone, qn("a:r"))
        if rpr is not None:
            fmt = deepcopy(rpr)
            fmt.tag = qn("a:rPr")
            run.append(fmt)
        ET.SubElement(run, qn("a:t")).text = line
    end = _find(clone, "a:endParaRPr")
    if end is not None:
        clone.append(end)
    return clone


def _slice_paragraph(elem, start, end):
    """Split a long paragraph without flattening rich text or losing spaces."""
    clone = deepcopy(elem)
    offset = 0
    for node in list(clone):
        if _local(node) not in ("r", "fld", "br"):
            continue
        text = _find(node, "a:t")
        size = len(text.text or "") if text is not None else 1
        if offset + size <= start or offset >= end:
            clone.remove(node)
        elif text is not None:
            text.text = text.text[max(0, start-offset):end-offset]
        offset += size
    if start:
        props = _find(clone, "a:pPr")
        if props is None:
            props = ET.Element(qn("a:pPr"))
            clone.insert(0, props)
        for node in list(props):
            if _local(node).startswith("bu"):
                props.remove(node)
        before = next((i for i, n in enumerate(props)
                       if _local(n) in ("tabLst", "defRPr", "extLst")), len(props))
        props.insert(before, ET.Element(qn("a:buNone")))
    return clone


def _continuation_offset(text, limit):
    """Prefer sentences, then a measured line. Don't split decimals or strand punctuation."""
    forbidden = set()
    for token in re.finditer(r"[+−-]?\d+(?:[.,]\d+)*(?:[ \u00a0]?(?:[%‰‱℃℉°]|[a-zA-Z]+))?", text[:limit + 1]):
        forbidden.update(range(token.start() + 1, token.end()))
    # Include the adjoining unit, e.g. 元 or 万元, when it fits on one line.
    for i in range(1, min(len(text), limit + 1)):
        if text[i] in "。，、！？：；）】》”’.,;:!?)]}":
            forbidden.add(i)
        elif text[i - 1].isdigit() and text[i].isalpha():
            forbidden.add(i)
            if text[i] in "十百千万亿" and i + 1 < len(text) and text[i + 1].isalpha():
                forbidden.add(i + 1)
    candidates = [i for i in range(1, limit + 1) if i not in forbidden]
    return next((i for i in reversed(candidates) if text[i - 1] in ".!?;。！？；\v"),
                candidates[-1] if candidates else limit)


def _fit_pages(shape, paragraphs, theme):
    width, height = _geometry(shape)
    templates = shape.text_frame.paragraphs
    pages = [[]]
    used = 0
    items = []
    for item in paragraphs:
        if isinstance(item, str):
            items.extend(item.split("\n"))
        else:
            items.append(item)
    for i, item in enumerate(items or [""]):
        elem = (_with_text(templates[min(i, len(templates)-1)]._p, item)
                if isinstance(item, str) else deepcopy(item._p))
        while True:
            info = _paragraph(shape, elem, theme, width)
            if info["height_pt"] + used <= height:
                pages[-1].append(elem)
                used += info["height_pt"]
                break
            if pages[-1]:
                pages.append([])
                used = 0
                continue
            lines = int((height - info["spacing_pt"]) // info["line_pt"])
            if lines < 1 or width <= 0:
                raise ValueError(f"Shape {shape.shape_id} cannot hold one line at its current font size")
            text = info["text"]
            limit = info["line_ends"][lines - 1]
            # Prefer the last full sentence. Only fall back to a wrapped line if
            # no complete sentence fits the frame.
            split = _continuation_offset(text, limit)
            if split == len(text):
                pages[-1].append(elem)
                used = height
                break
            pages[-1].append(_slice_paragraph(elem, 0, split))
            elem = _slice_paragraph(elem, split, len(text))
            pages.append([])
    return pages


def paginate_pptx_text(prs, slide, shape, paragraphs, *, preset=None):
    """Write semantic paragraphs to a text box, inserting editable continuation
    slides immediately after the original. Accept strings or python-pptx paragraphs.
    Return the slides in order. A transition alone preserves existing animation
    timing. Paragraph fades extend to new text; custom motion can be replaced
    with an explicit preset. Slide-number fields are refreshed.
    """
    source = paragraphs.split("\n") if isinstance(paragraphs, str) else paragraphs
    pages = _fit_pages(shape, source, _theme(slide.slide_layout.slide_master))
    index = prs.slides.index(slide)
    slides = [slide] + [_insert_copy(prs, slide, index + i) for i in range(1, len(pages))]
    if isinstance(preset, str):
        preset = ({"transition": "fade", "animation": "paragraph_fade"}
                  if preset == "paragraph_fade" else {"transition": preset})
    config = {"shape_ids": [shape.shape_id], **(preset or {})}
    prior = _inherited_fade(slide, shape)
    # Reapplying the same automatic preset must keep the original group, too.
    if prior and config.get("trigger") == "after_previous" and "shape_ids" not in preset:
        requested = {"duration_ms": 450, "delay_ms": 0, **config}
        if all(requested.get(k) == v for k, v in prior.items() if k != "shape_ids"):
            config["shape_ids"] = prior["shape_ids"]
    original = _visible_paragraphs(shape)
    for target, contents in zip(slides, pages):
        box = next(s for s, _ in _shapes(target.shapes) if s.shape_id == shape.shape_id)
        body = box.text_frame._txBody
        for old in list(body.findall(qn("a:p"))):
            body.remove(old)
        body.extend(contents)
        body.bodyPr.set("wrap", "square")
        active = config.copy()
        if "animation" not in active:
            if prior and _visible_paragraphs(box) != original:
                active.update(prior)
            else:
                _resize_paragraph_ranges(target, box)
        apply_pptx_timing_preset(target, active)
    begin = int(prs._element.get("firstSlideNum", 1))
    for number, current in enumerate(prs.slides, begin):
        for fld in current.element.iter(qn("a:fld")):
            if fld.get("type") == "slidenum":
                txt = _find(fld, "a:t")
                if txt is not None:
                    txt.text = str(number)
    return slides
