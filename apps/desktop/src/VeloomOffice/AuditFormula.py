"""Recompute scalar formulas from source cells, never from other formula caches.

Only expressions whose Excel semantics we can establish are evaluated. Unsupported
functions, spills, external data and cycles stay visible to the caller.
"""
import operator
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP, localcontext

from openpyxl.formula import Tokenizer
from openpyxl.utils import range_boundaries
from openpyxl.utils.datetime import MAC_EPOCH, WINDOWS_EPOCH, from_ISO8601, to_excel

from .WorkbookXml import children, first


class Unknown(ValueError):
    """No independent answer for this expression."""


@dataclass(frozen=True)
class Error:
    code: str
    intentional: bool = field(default=False, compare=False)


def display(value):
    return value.code if isinstance(value, Error) else str(value) if isinstance(value, Decimal) else value


def cell_value(cell, epoch):
    raw = cell["value"]
    if raw is None:
        return None
    kind = cell["type"]
    if kind == "e":
        return Error(raw)
    if kind == "n":
        value = Decimal(raw)
        if value.is_finite():
            return value
    if kind == "d":
        return Decimal(str(to_excel(from_ISO8601(raw), epoch)))
    if kind == "b" and raw in ("1", "0", "true", "false"):
        return raw in ("1", "true")
    if kind in ("str", "s", "inlineStr"):
        return raw
    raise ValueError(f"Invalid value type {kind}")


def equal(a, b):
    if isinstance(a, Decimal) and isinstance(b, Decimal):
        # Permit Excel binary-to-text noise but never absolve a cent of difference.
        return a == b or (abs(a - b) < Decimal(".01") and Decimal(f"{a:.15g}") == Decimal(f"{b:.15g}"))
    return type(a) is type(b) and a == b


def bounds(ref):
    a, b, c, d = range_boundaries(ref)
    if (not a or not b) and ":" not in ref:
        raise Unknown(ref)
    if (a and not 1 <= a <= c <= 16384) or (b and not 1 <= b <= d <= 1048576):
        raise Unknown(ref)
    return a or 1, b or 1, c or 16384, d or 1048576


def address(ref, sheet):
    name, sep, coords = ref.removeprefix("=").rpartition("!")
    if sep:
        sheet = name[1:-1].replace("''", "'") if name.startswith("'") else name
    return sheet, bounds(coords)


_COMPARE = {"=": operator.eq, "<>": operator.ne, "<": operator.lt, ">": operator.gt,
            "<=": operator.le, ">=": operator.ge}
_ARITHMETIC = {"+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv,
               "^": operator.pow}
_PRECEDENCE = {**dict.fromkeys(_COMPARE, 1), "&": 2, "+": 3, "-": 3, "*": 4, "/": 4, "^": 5}


def _parse(formula):
    tokens = iter(t for t in Tokenizer(formula).items if t.type != "WHITE-SPACE")
    token = next(tokens, None)

    def advance():
        nonlocal token
        previous, token = token, next(tokens, None)
        return previous

    def parse(minimum=1):
        head = advance()
        if head is None:
            raise Unknown("Missing operand")
        if head.type == "OPERAND":
            result = (head.subtype, head.value)
        elif head.type == "OPERATOR-PREFIX":
            result = (head.value, ("NUMBER", "0"), parse(6))
        elif head.type in ("FUNC", "PAREN") and head.subtype == "OPEN":
            args = []
            if token and token.value != ")":
                args.append(parse())
                while token and token.subtype == "ARG":
                    advance()
                    args.append(parse())
            if not token or advance().value != ")":
                raise Unknown(head.value)
            result = ("CALL", head.value[:-1].upper(), args) if head.type == "FUNC" else args[0]
        else:
            raise Unknown(head.value)
        while token:
            if token.value == "%":
                advance()
                result = ("/", result, ("NUMBER", "100"))
            elif token.type == "OPERATOR-INFIX" and _PRECEDENCE.get(token.value, 0) >= minimum:
                op = advance().value
                result = (op, result, parse(_PRECEDENCE[op] + 1))
            else:
                break
        return result

    result = parse()
    if token:
        raise Unknown(token.value)
    return result


def _number(value):
    if value is None:
        return Decimal(0)
    if isinstance(value, (Decimal, bool)):
        return Decimal(value)
    raise Unknown("Non-numeric operand")


class Calculation:
    def __init__(self, book):
        self.epoch = MAC_EPOCH if book.date1904 else WINDOWS_EPOCH
        sheets = [s["name"] for s in book.sheets]
        self.sheets = {s.casefold(): s for s in sheets}
        self.values = {s: {} for s in sheets}
        self.formulas = {s: {} for s in sheets}
        self.names, self.computed, self.busy = {}, {}, set()
        self.spills = {s: set() for s in sheets}
        for item in children(first(book.root, "definedNames"), "definedName"):
            index = int(item.get("localSheetId", -1))
            scope = sheets[index] if 0 <= index < len(sheets) else None
            self.names[scope, item.get("name", "").casefold()] = item.text or ""

    def resolve(self, ref, sheet):
        key = ref.casefold()
        defined = self.names.get((sheet, key), self.names.get((None, key)))
        source, box = address(defined if defined is not None else ref, sheet)
        if source.casefold() not in self.sheets:
            raise Unknown(ref)
        return self.sheets[source.casefold()], box

    def result(self, sheet, key):
        if key in self.spills[sheet]:
            raise Unknown("Array dependency")
        formula = self.formulas[sheet].get(key)
        if not formula:
            return self.values[sheet].get(key)
        identity = sheet, key
        if identity in self.busy:
            raise Unknown("Circular reference")
        if identity not in self.computed:
            self.busy.add(identity)
            try:
                with localcontext() as context:
                    context.rounding = ROUND_HALF_UP
                    value = self._eval(_parse(formula), sheet)
                    self.computed[identity] = Decimal(0) if value is None else value
            finally:
                self.busy.remove(identity)
        return self.computed[identity]

    def _range(self, ref, sheet):
        source, (left, top, right, bottom) = self.resolve(ref, sheet)
        values = self.values[source]
        if (bottom - top + 1) * (right - left + 1) > len(values):
            points = (key for key in values if top <= key[0] <= bottom and left <= key[1] <= right)
        else:
            points = ((r, c) for r in range(top, bottom + 1) for c in range(left, right + 1))
        for key in points:
            yield self.result(source, key)

    def _eval(self, expr, sheet):
        op, val = expr[:2]
        if op == "RANGE":
            source, (left, top, right, bottom) = self.resolve(val, sheet)
            if left != right or top != bottom:
                raise Unknown("Array value")
            return self.result(source, (top, left))
        if op == "NUMBER":
            return Decimal(val)
        if op == "TEXT":
            return val[1:-1].replace('""', '"')
        if op == "LOGICAL":
            return val.upper() == "TRUE"
        if op == "ERROR":
            return Error(val)
        if op == "CALL":
            return self._call(val.removeprefix("_XLFN."), expr[2], sheet)
        a, b = self._eval(val, sheet), self._eval(expr[2], sheet)
        if isinstance(a, Error) or isinstance(b, Error):
            return a if isinstance(a, Error) else b
        if op in _COMPARE:
            if isinstance(a, str) and isinstance(b, str) and op in ("=", "<>"):
                a, b = a.casefold(), b.casefold()
            elif type(a) is not type(b) or isinstance(a, str):
                raise Unknown("Comparison coercion")
            return _COMPARE[op](a, b)
        if op == "&" and all(isinstance(v, str) for v in (a, b)):
            return a + b
        if op in _ARITHMETIC:
            if op == "/" and not _number(b):
                return Error("#DIV/0!")
            return _ARITHMETIC[op](_number(a), _number(b))
        raise Unknown(op)

    def _call(self, name, args, sheet):
        if not args and name in ("NA", "TRUE", "FALSE"):
            return Error("#N/A", intentional=True) if name == "NA" else name == "TRUE"
        if name in ("IF", "IFERROR", "IFNA") and len(args) in (2, 3):
            first_value = self._eval(args[0], sheet)
            if name == "IF":
                if isinstance(first_value, Error):
                    return first_value
                if _number(first_value):
                    return self._eval(args[1], sheet)
                return self._eval(args[2], sheet) if len(args) == 3 else False
            if isinstance(first_value, Error) and (name == "IFERROR" or first_value.code == "#N/A"):
                return self._eval(args[1], sheet)
            return first_value
        if name in ("ABS", "ROUND", "DATE"):
            if len(args) != {"ABS": 1, "ROUND": 2, "DATE": 3}[name]:
                raise Unknown(name)
            values = [_number(self._eval(arg, sheet)) for arg in args]
            if name == "ABS":
                return abs(values[0])
            if name == "ROUND":
                return round(values[0], int(values[1]))
            year, month, day = (int(v) for v in values)
            year += 1900 if 0 <= year < 1900 else 0
            when = datetime(year + (month - 1) // 12, (month - 1) % 12 + 1, 1) + timedelta(days=day - 1)
            if when.year <= 1900:
                raise Unknown("Excel leap date")
            return Decimal(str(to_excel(when, self.epoch)))
        if name not in ("SUM", "AVERAGE", "COUNT", "MIN", "MAX"):
            raise Unknown(name)
        total, count, extremum = Decimal(0), 0, None
        for arg in args:
            reference = arg[0] == "RANGE"
            for value in self._range(arg[1], sheet) if reference else [self._eval(arg, sheet)]:
                if isinstance(value, Error) and name != "COUNT":
                    return value
                if not reference:
                    value = _number(value)
                if isinstance(value, Decimal):
                    count += 1
                    total += value
                    if name in ("MIN", "MAX"):
                        fn = min if name == "MIN" else max
                        extremum = value if extremum is None else fn(extremum, value)
        if name == "COUNT":
            return Decimal(count)
        if name == "AVERAGE":
            return total / count if count else Error("#DIV/0!")
        return total if name == "SUM" else extremum or Decimal(0)
