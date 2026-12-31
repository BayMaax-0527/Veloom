"""Describe native Excel formulas without evaluating, editing or expanding whole columns."""
from bisect import bisect_left, bisect_right
from collections import defaultdict
from graphlib import CycleError, TopologicalSorter
import re

from openpyxl.formula.tokenizer import Tokenizer, TokenizerError
from openpyxl.utils import column_index_from_string, get_column_letter, range_boundaries
from openpyxl.utils.cell import coordinate_to_tuple

from .WorkbookXml import link_issue

_CELL = re.compile(r"(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]*)")
_COL = re.compile(r"(\$?)([A-Za-z]{1,3})")
_ROW = re.compile(r"(\$?)([1-9][0-9]*)")
_SPILL = re.compile(r"(?<=[0-9])#(?=\s*[,;):+/*= -]|$)")
_TWO_ENDS = re.compile(r"(?P<sheet>'(?:[^']|'')+'|[^'!:]+)!(?P<start>[^!:]+):(?P=sheet)!(?P<end>[^!:]+)", re.I)
_DYNAMIC = {"INDIRECT", "OFFSET", "ADDRESS", "HYPERLINK", "EVALUATE"}
_AGGREGATES = {"SUM", "AVERAGE", "MAX", "MIN", "COUNT", "COUNTA", "SUBTOTAL", "AGGREGATE",
               "SUMIF", "SUMIFS", "COUNTIF", "COUNTIFS", "AVERAGEIF", "AVERAGEIFS", "SUMPRODUCT"}


def _address(text, row, col):
    """A1 or a row/column band to R1C1, plus bounds relative to the formula origin."""
    parts = text.split(":")
    if len(parts) > 2:
        return None
    points, out = [], []
    for i, part in enumerate(parts):
        match = _CELL.fullmatch(part)
        if match:
            abs_x, x, abs_y, y = match.groups()
        elif len(parts) == 2 and (match := _COL.fullmatch(part)):
            abs_x, x = match.groups()
            abs_y, y = "$", None
        elif len(parts) == 2 and (match := _ROW.fullmatch(part)):
            abs_y, y = match.groups()
            abs_x, x = "$", None
        else:
            return None
        xval = column_index_from_string(x) if x else (16384 if i else 1)
        yval = int(y) if y else (1048576 if i else 1)
        if xval > 16384 or yval > 1048576:
            return None
        c = xval if abs_x else xval-col
        r = yval if abs_y else yval-row
        out.append((("R" + str(r) if abs_y else f"R[{r}]") if y else "") +
                   (("C" + str(c) if abs_x else f"C[{c}]") if x else ""))
        points.append((r, c, not abs_y, not abs_x))
    return ":".join(out), (points[0], points[-1])


def _parse(formula, row, col):
    funcs, refs, pattern = [], [], ["="]
    opaque_stack = []
    spill_syntax = False
    try:
        tokens = Tokenizer(formula).items
    except (TokenizerError, IndexError, ValueError):
        # The openpyxl grammar predates Excel spill references (A1#).
        try:
            tokens = Tokenizer(_SPILL.sub("__vl_spill__", formula)).items
            spill_syntax = True
        except (TokenizerError, IndexError, ValueError):
            return formula, [], [], True
    for i, token in enumerate(tokens):
        if token.type == "WHITE-SPACE" and (not i or i+1 == len(tokens) or
                tokens[i-1].subtype not in ("RANGE", "CLOSE") or tokens[i+1].subtype not in ("RANGE", "OPEN")):
            continue
        value = token.value.replace("__vl_spill__", "#") if spill_syntax else token.value
        if token.type == "FUNC" and token.subtype == "OPEN":
            value = value.upper()
            funcs.append(value[:-1].removeprefix("_XLFN.").removeprefix("_XLWS."))
            opaque_stack.append(funcs[-1] in _DYNAMIC)
        elif token.type == "FUNC" and token.subtype == "CLOSE" and opaque_stack:
            opaque_stack.pop()
        if token.type == "OPERAND" and token.subtype in ("ERROR", "RANGE"):
            if match := _TWO_ENDS.fullmatch(value):
                value = match["sheet"] + "!" + match["start"] + ":" + match["end"]
            prefix, bang, ref = value.rpartition("!")
            implicit = ref.startswith("@")
            spill = ref.endswith("#") and not ref.startswith("#")
            ref = ref.removeprefix("@").removesuffix("#") if spill else ref.removeprefix("@")
            owner = prefix.strip("'").replace("''", "'")
            address = _address(ref, row, col)
            if token.subtype != "ERROR" or value == "#REF!":
                refs.append((owner, ref, address and address[1], value, any(opaque_stack)))
            if address:
                if prefix.startswith("'") and prefix.endswith("'"):
                    prefix = prefix[1:-1].replace("''", "'")
                value = prefix + bang + ("@" if implicit else "") + address[0] + ("#" if spill else "")
        pattern.append(value)
    return "".join(pattern), refs, funcs, not tokens


def formula_pattern(formula, cell):
    """Canonical R1C1 pattern for an Excel '=...' formula at an A1 address."""
    return _parse(formula, *coordinate_to_tuple(cell))[0]


def _span(col, start, end):
    letter = get_column_letter(col)
    return f"{letter}{start}" + (f":{letter}{end}" if start != end else "")


def _cycles(nodes, successors, completed=None):
    """Iterative traversal reports real back-edges, including long same-column recurrences."""
    seen, active, stack, cycles = set(), {}, [], []
    for start in nodes:
        if start in seen:
            continue
        stack.append((start, iter(successors(start))))
        active[start] = 0
        seen.add(start)
        while stack:
            node, neighbors = stack[-1]
            target = next(neighbors, None)
            if target is None:
                stack.pop()
                del active[node]
                if completed:
                    completed(node)
            elif target in active:
                cycles.append([item for item, _ in stack[active[target]:]])
            elif target not in seen:
                seen.add(target)
                active[target] = len(stack)
                stack.append((target, iter(successors(target))))
    return cycles


class FormulaCensus:
    """Keep formula positions and reference patterns, never the source values or a dense cell grid."""

    def __init__(self, result):
        self.result = result
        self.names = {(item["scope"], item["name"].casefold()): item["formula"]
                      for item in result["defined_names"]}
        self.sheets = {s["name"].casefold(): s["name"] for s in result["sheets"]}
        self.tables = {t["name"].casefold(): (s["name"], t)
                       for s in result["sheets"] for t in s["tables"]}
        self.edges = {name: set() for name in self.sheets.values()}
        self.deps = result["dependencies"] = {"dynamic": [], "external": [], "unresolved": [], "name_cycles": []}
        self.grid = defaultdict(lambda: defaultdict(dict))
        self._inspect_links()

    def _inspect_links(self):
        """Check formula-bearing non-cell parts without treating chart consumers as calculation cycles."""
        def check(owner, where, expression):
            if not expression:
                return
            _, refs, _, unknown = _parse("=" + expression.removeprefix("="), 1, 1)
            if unknown:
                self.deps["unresolved"].append(dict(sheet=owner, cell=where, reference=expression))
            for prefix, _, _, token, _ in refs:
                if "#REF!" in token.upper():
                    self.result["broken_links"].append(link_issue(owner, where, token, "invalid_reference"))
                elif "[" in prefix:
                    self.deps["external"].append(dict(sheet=owner, cell=where, reference=token))
                elif prefix and any(n.strip("'").casefold() not in self.sheets for n in prefix.split(":")):
                    self.result["broken_links"].append(link_issue(owner, where, token, "missing_sheet"))

        for item in self.result["defined_names"]:
            check(item["scope"], item["name"], item["formula"])
        for sheet in self.result["sheets"]:
            name = sheet["name"]
            for chart in sheet["charts"]:
                check(name, chart["part"], chart["title_ref"])
                for series in chart["series"]:
                    for expression in series["formulae"]:
                        check(name, chart["part"], expression)
            for table in sheet["tables"]:
                for item in table["formulas"]:
                    check(name, table["name"], item["formula"])
            for link in sheet["hyperlinks"]:
                if not link["target"]:
                    check(name, link["cell"], link["location"])
            for item in sheet["validations"] + sheet["conditional_formats"]:
                for expression in item["formulas"]:
                    check(name, item["range"], expression)


    def _reference(self, sheet, cell, parsed, seen):
        owner, ref, bounds, token, opaque = parsed
        issue = lambda reason: self.result["broken_links"].append(link_issue(sheet, cell, token, reason))
        where = {"sheet": sheet, "cell": cell, "reference": token}
        if "#REF!" in token.upper():
            issue("invalid_reference")
            return
        if "[" in owner or (ref.startswith("[") and ref.split("]")[0][1:].isdigit()):
            self.deps["external"].append(where)
            match = re.match(r"\[(\d+)\]", owner or ref)
            if match and int(match[1]) > self.result["external_book_count"]:
                issue("missing_external_binding")
            return
        if owner:
            names = [self.sheets.get(s.strip("'").casefold()) for s in owner.split(":")]
            if None in names:
                issue("missing_sheet")
                return
            if len(names) == 2:
                ordered = list(self.sheets.values())
                begin, end = sorted(ordered.index(name) for name in names)
                names = ordered[begin:end+1]
        else:
            names = [sheet]
        # An OFFSET base can be the formula cell without a circular result.
        # Dynamic targets are listed separately, not asserted as resolved edges.
        if opaque:
            return
        if bounds:
            for name in names:
                yield name, bounds
            return
        key = ref.casefold()
        definition = self.names.get((names[0], key), self.names.get((None, key)))
        if definition is not None and key in seen:
            self.deps["name_cycles"].append(where | {"chain": list(seen) + [key]})
            return
        if definition is not None:
            _, refs, functions, unknown = _parse("=" + definition.lstrip("="), *coordinate_to_tuple(cell))
            if set(functions) & _DYNAMIC:
                self.deps["dynamic"].append(where | {"formula": definition})
            for nested in refs:
                yield from self._reference(sheet, cell, nested, (*seen, key))
            if not unknown:
                return
        table_key, _, selector = key.partition("[")
        table = self.tables.get(table_key)
        row, col = coordinate_to_tuple(cell)
        if not table_key and selector:
            for candidate in self.tables.values():
                left, top, right, bottom = range_boundaries(candidate[1]["range"])
                if candidate[0] == sheet and left <= col <= right and top <= row <= bottom:
                    table = candidate
                    break
        if table:
            name, model = table
            left, top, right, bottom = range_boundaries(model["range"])
            columns = [left+i for i, label in enumerate(model["columns"]) if label and
                       ("[" + label.casefold() + "]" in key or "[@" + label.casefold() + "]" in key)]
            if columns:
                left, right = min(columns), max(columns)
            elif selector and not selector.startswith("#") and not selector.startswith("[#"):
                self.deps["unresolved"].append(where)
                return
            current = "@" in selector or "#this row" in selector
            if current:
                top = bottom = 0
            elif "#headers" in selector:
                bottom = top
            elif "#totals" in selector:
                top = bottom
            elif "#all" not in selector:
                top += model["header_rows"]
                bottom -= model["total_rows"]
            yield name, ((top, left, current, False), (bottom, right, current, False))
            return
        self.deps["unresolved"].append(where)

    def begin(self, sheet):
        self.sheet = sheet
        self.rules = {}
        self.runs = defaultdict(list)
        self.summary_runs = {}
        sheet.update(formula_rules=[], formula_exceptions=[], formula_gaps=[], formula_count=0,
                     arrays=[], summaries=[])

    def add(self, row, cell, style):
        sheet = self.sheet
        name = sheet["name"]
        coord, col, formula = cell["cell"], cell["column"], cell["formula"]
        pattern, refs, functions, unknown = _parse(formula, row, col)
        attrs = cell["formula_attrs"]
        if attrs.get("t") in ("array", "dataTable") or attrs.get("ref") and attrs.get("t") != "shared":
            sheet["arrays"].append(dict(cell=coord, range=attrs.get("ref"), formula=formula, attributes=attrs))
        sheet["formula_count"] += 1
        if pattern not in self.rules:
            start_issue = len(self.result["broken_links"])
            rule = dict(anchor=coord, formula=formula, pattern=pattern, ranges=[], count=0,
                        references=[ref[3] for ref in refs], functions=sorted(set(functions)))
            sheet["formula_rules"].append(rule)
            resolved = []
            for ref in refs:
                for target, bounds in self._reference(name, coord, ref, ()):
                    resolved.append((target, bounds))
                    if target != name:
                        self.edges[name].add(target)
            rule["sheets"] = sorted({target for target, _ in resolved})
            self.rules[pattern] = (rule, resolved)
            for issue in self.result["broken_links"][start_issue:]:
                issue["ranges"] = rule["ranges"]
            where = dict(sheet=name, cell=coord, formula=formula)
            if dynamic := sorted(set(functions) & _DYNAMIC):
                self.deps["dynamic"].append(where | {"functions": dynamic})
            if unknown:
                self.deps["unresolved"].append(where)
        rule, resolved = self.rules[pattern]
        rule["count"] += 1
        runs = self.runs[col]
        if runs and runs[-1][1] == row-1 and runs[-1][2] is rule:
            runs[-1][1] = row
        else:
            runs.append([row, row, rule, formula])
        self.grid[name][col][row] = resolved
        aggregates = set(functions) & _AGGREGATES
        if aggregates:
            previous = self.summary_runs.get(col)
            if previous and previous[0] == pattern and previous[1] == row-1 and previous[2]["style"] == cell["style"]:
                record = previous[2]
                record["count"] += 1
                record["range"] = record["cell"] + ":" + coord
            else:
                record = dict(cell=coord, range=coord, count=1, formula=formula, functions=sorted(aggregates),
                              style=cell["style"], bold=style["bold"], fill=style["fill"],
                              borders=style["borders"], number_format=style["num_fmt"])
                sheet["summaries"].append(record)
            self.summary_runs[col] = (pattern, row, record)

    def end(self):
        for col, runs in self.runs.items():
            for ix, (start, end, rule, formula) in enumerate(runs):
                rule["ranges"].append(_span(col, start, end))
                previous = runs[ix-1] if ix else None
                following = runs[ix+1] if ix+1 < len(runs) else None
                between = previous and following and previous[2] is following[2] and (
                    previous[1] == start-1 and following[0] == end+1)
                if previous and previous[2] is rule and previous[1] == start-2:
                    self.sheet["formula_gaps"].append(dict(cell=_span(col, start-1, start-1),
                                                            neighboring_pattern=rule["pattern"]))
                if start == end and (rule["count"] == 1 or between):
                    self.sheet["formula_exceptions"].append(dict(
                        cell=_span(col, start, end), formula=formula, pattern=rule["pattern"],
                        kind="override" if between else "singleton"))

    def _completed(self, node):
        # Once a DFS finishes a cell, no later path can close a cycle through
        # it. Skip finished prefixes instead of rescanning each running SUM.
        sheet, col, row = node
        rows = self.positions[sheet, col]
        values = self.grid[sheet][col]
        values[row] = None
        start = self.processed[sheet, col]
        while start < len(rows) and values[rows[start]] is None:
            start += 1
        self.processed[sheet, col] = start

    def _successors(self, node):
        sheet, col, row = node
        for target, bounds in self.grid[sheet][col][row]:
            (y1, x1, dy1, dx1), (y2, x2, dy2, dx2) = bounds
            top, bottom = sorted((y1 + row*dy1, y2 + row*dy2))
            left, right = sorted((x1 + col*dx1, x2 + col*dx2))
            columns = self.column_numbers.get(target, [])
            for index in range(bisect_left(columns, left), bisect_right(columns, right)):
                x = columns[index]
                rows = self.positions[target, x]
                start = bisect_left(rows, top, lo=self.processed[target, x])
                for i in range(start, bisect_right(rows, bottom, lo=start)):
                    yield target, x, rows[i]

    def finish(self):
        self.deps["edges"] = [dict(source=name, target=target) for name, targets in self.edges.items()
                              for target in sorted(targets)]
        sorter = TopologicalSorter(self.edges)
        try:
            sorter.prepare()
        except CycleError:
            pass
        order = []
        while sorter.is_active():
            group = sorter.get_ready()
            order.extend(group)
            sorter.done(*group)
        self.deps["order"] = order
        self.deps["sheet_cycles"] = _cycles(self.edges, lambda sheet: sorted(self.edges[sheet]))
        self.positions = {(s, c): sorted(rows) for s, columns in self.grid.items() for c, rows in columns.items()}
        self.column_numbers = {name: sorted(cols) for name, cols in self.grid.items()}
        self.processed = defaultdict(int)
        nodes = ((s, c, r) for (s, c), rows in self.positions.items() for r in rows)
        self.deps["cycles"] = [[dict(sheet=s, cell=f"{get_column_letter(c)}{r}") for s, c, r in cycle]
                               for cycle in _cycles(nodes, self._successors, self._completed)]
