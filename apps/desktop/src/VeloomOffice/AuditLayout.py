"""Align census evidence without interpreting business synonyms or altering the original census."""

from collections import Counter, defaultdict
from unicodedata import normalize

from openpyxl.formula.tokenizer import Tokenizer, TokenizerError
from openpyxl.utils import column_index_from_string, get_column_letter

from .AuditFormula import bounds


def _key(metric):
    label = normalize("NFKC", metric.get("path") or "").strip().casefold()
    unit = normalize("NFKC", metric.get("unit") or "").casefold()
    if unit:
        label = label.removesuffix(f"({unit})").removesuffix(f"[{unit}]").strip()
    return label


def _extent(sheet, block):
    left, top, right, end = bounds(block["range"])
    first = block.get("data_start") or top
    # A native table declares its own totals. For plain ranges require a vertical
    # aggregate over the preceding detail, not a bold row or a particular label.
    for table in sheet.get("tables", ()):
        if table.get("range") == block["range"]:
            return left, top + table.get("header_rows", 1), right, end - table.get("total_rows", 0)
    for item in sheet.get("summaries", ()):
        col, row, _, _ = bounds(item["cell"])
        if row != end or not left <= col <= right or row <= first or item.get("count", 1) != 1:
            continue
        try:
            for token in Tokenizer(item["formula"]).items:
                if token.subtype != "RANGE":
                    continue
                owner, sep, ref = token.value.rpartition("!")
                if sep and owner.strip("'").replace("''", "'").casefold() != sheet["name"].casefold():
                    continue
                if bounds(ref) == (col, first, col, row - 1):
                    return left, first, right, end - 1
        except (TokenizerError, ValueError, IndexError):
            continue
    return left, first, right, end


def _pairs(sheet, target, anchor_for):
    """Reserve the best-supported pairs across the sheet before matching bare anchors."""
    sources = sheet.get("blocks", ())
    candidates = target.get("blocks", ())
    keys = [Counter(_key(m) for m in b.get("metrics", ())) for b in candidates]
    scores = defaultdict(list)
    for i, block in enumerate(sources):
        before = Counter(_key(m) for m in block.get("metrics", ()))
        origin = anchor_for(block["range"].partition(":")[0], sheet["name"])
        for j, candidate in enumerate(candidates):
            common = sum(n for key, n in (before & keys[j]).items() if key)
            anchored = candidate["range"].partition(":")[0] == origin
            if common or anchored:
                scores[common, anchored].append((i, j))
    used, taken = set(), set()
    for rank in sorted(scores, reverse=True):
        pairs = [(i, j) for i, j in scores[rank] if i not in used and j not in taken]
        old_counts, new_counts = Counter(i for i, _ in pairs), Counter(j for _, j in pairs)
        for i, j in pairs:
            if old_counts[i] == new_counts[j] == 1:
                used.add(i)
                taken.add(j)
                yield sources[i], candidates[j], keys[j], rank[1]


def align_blocks(baseline, current, anchor_for):
    matches = {}
    for name, sheet in baseline.items():
        target = current.get(name, {})
        matched = matches[name] = {}
        for block, candidate, counts, anchored in _pairs(sheet, target, anchor_for):
            before = Counter(_key(m) for m in block.get("metrics", ()))
            unique = {_key(m): m["column"] for m in candidate["metrics"] if _key(m) and counts[_key(m)] == 1}
            columns = {}
            for metric in block.get("metrics", ()):
                key = _key(metric)
                if key in unique and before[key] == 1:
                    columns[column_index_from_string(metric["column"])] = column_index_from_string(unique[key])
            if anchored and [_key(m) for m in block.get("metrics", ())] == [_key(m) for m in candidate["metrics"]]:
                # Unchanged headers, including duplicate/blank fields in pivot views.
                columns = {column_index_from_string(m["column"]): column_index_from_string(m["column"])
                           for m in candidate["metrics"]}
            matched[block["range"]] = (candidate, _extent(sheet, block), _extent(target, candidate), columns)
    return matches


def match_area(layout, name, area):
    x, y, right, end = area
    for _, before, after, columns in layout.get(name, {}).values():
        if before[0] <= x <= right <= before[2] and before[1] <= y <= end <= before[3]:
            return before, after, columns
    return None


def relocate(ref, name, layout):
    """Translate mapped columns and detail ranges. Leave unrelated or ambiguous references alone."""
    if not layout.get(name):
        return None
    try:
        area = bounds(ref)
    except ValueError:
        return None
    # Formula and protection ranges may include the header or totals. Keep
    # match_area restricted to the data body when deciding chart coverage.
    left, top, right, end = area
    for original, (current, old, new, columns) in layout[name].items():
        x, y, last, bottom = bounds(original)
        if x <= left <= right <= last and y <= top <= end <= bottom:
            break
    else:
        return None
    if left not in columns or right not in columns or columns[right] - columns[left] != right - left:
        return None
    def shifted(row, is_end=False):
        if row > old[3] or (is_end and top <= old[1] and row == old[3]):
            return new[3] + row - old[3]
        return new[1] + row - old[1]
    start, stop = shifted(top), shifted(end, ":" in ref)
    _, first_row, _, last_row = bounds(current["range"])
    if not first_row <= start <= stop <= last_row:
        return None
    def point(text, col, row):
        return ("$" if text.startswith("$") else "") + get_column_letter(columns[col]) + (
            "$" if "$" in text[1:] else "") + str(row)
    a, sep, b = ref.partition(":")
    return point(a, left, start) + (":" + point(b, right, stop) if sep else "")
