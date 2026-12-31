"""Estimate displayed numeric widths from workbook geometry and Excel formats."""
import re
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP, localcontext
from unicodedata import east_asian_width

from openpyxl.utils.datetime import WINDOWS_EPOCH, from_excel

from .AuditFormula import bounds
from .WorkbookXml import children, enabled, first


_LITERAL = re.compile(r'"([^"]*)"|\\(.)|\[\$([^\]-]*)[^\]]*\]|\[[^\]]*\]|_.|\*.')
_MASK = re.compile(r"([0#?,]+)(?:\.([#?0]+)(,*))?(E[+-]?0+)?", re.I)
_DATE = re.compile(r'"[^"]*"|\\.|\[[hms]+\]|\[[^\]]+\]|am/pm|y+|m+|d+|h+|s+|_.|\*.', re.I)


def _literal(text):
    return _LITERAL.sub(lambda m: next((v for v in m.groups() if v is not None), ""), text)


def _date_text(value, code, epoch):
    if value < 0 and epoch == WINDOWS_EPOCH:
        return "#####"
    when = from_excel(float(value), epoch)
    if not isinstance(when, datetime):
        when = datetime.combine(epoch, when)
    ampm = "am/pm" in code.lower()

    def part(match):
        token = match.group().lower()
        n = len(token)
        if token == "am/pm":
            return "AM" if when.hour < 12 else "PM"
        if token.startswith("[") and token[1] in "hms":
            return str(int(value * {"h": 24, "m": 1440, "s": 86400}[token[1]])).zfill(n - 2)
        if token[0] == "y":
            return str(when.year)[-2:] if n < 3 else str(when.year)
        if token[0] == "d":
            return str(when.day).zfill(n) if n < 3 else when.strftime("%a" if n == 3 else "%A")
        if token[0] == "m":
            if code[:match.start()].endswith(":") or code[match.end():].lower().startswith(":s"):
                return str(when.minute).zfill(n)
            return str(when.month).zfill(n) if n < 3 else when.strftime("%b" if n == 3 else "%B")
        if token[0] == "h":
            return str((when.hour % 12 or 12) if ampm else when.hour).zfill(n)
        if token[0] == "s":
            return str(when.second).zfill(n)
        return _literal(match.group())

    return _DATE.sub(part, code)


def _formatted(value, style, epoch):
    code = style["num_fmt"]
    if not code:
        return None
    # Split sections at unescaped semicolons only. Preserve offsets into the original.
    masked = _LITERAL.sub(lambda m: " " * len(m.group()), code)
    spans = [-1, *(i for i, c in enumerate(masked) if c == ";"), len(code)]
    section = 2 if not value and len(spans) > 3 else 1 if value < 0 and len(spans) > 2 else 0
    start, end = spans[section] + 1, spans[section + 1]
    mask, fmt = masked[start:end], code[start:end]
    if "general" in mask.lower() or mask == "@":
        return str(int(value)) if value == value.to_integral() and abs(value) < 10**11 else None
    if re.search(r"\[[<>=]", code):
        return None
    if style["date"]:
        return _date_text(value, fmt, epoch)
    match = _MASK.search(mask)
    if not match:
        return _literal(fmt)
    if _MASK.search(mask[match.end():]) or "/" in mask:
        return None
    integer, fraction, scale, exponent = match.groups("")
    trailing = len(integer) - len(integer.rstrip(",")) + len(scale)
    digits = len(fraction)
    with localcontext() as context:
        context.rounding = ROUND_HALF_UP
        amount = abs(value).scaleb(2 * mask.count("%") - 3 * trailing)
        if exponent:
            mantissa, power = f"{amount:.{digits}E}".split("E")
            text = mantissa + "E" + power[0] + power[1:].zfill(exponent.count("0"))
        else:
            whole, _, decimal = f"{amount:.{digits}f}".partition(".")
            whole = whole.zfill(integer.count("0"))
            if "," in integer.rstrip(","):
                whole = f"{int(whole):,}"
            while decimal.endswith("0") and fraction[len(decimal) - 1] == "#":
                decimal = decimal[:-1]
            text = whole + ("." + decimal if decimal else "")
    sign = "-" if value < 0 and section == 0 else ""
    return sign + _literal(fmt[:match.start()]) + text + _literal(fmt[match.end():])


class SheetDisplay:
    def __init__(self, book, part):
        self.styles = book.styles
        root = book.sheet_metadata(part)
        fmt = first(root, "sheetFormatPr")
        self.default_width = float(fmt.get("defaultColWidth", 64 / 7)) if fmt is not None else 64 / 7
        self.widths, self.styles_by_col, self.merged = {}, {}, {}
        for col in children(first(root, "cols"), "col"):
            width = 0 if enabled(col.get("hidden")) else float(col.get("width", self.default_width))
            for i in range(int(col.get("min")), int(col.get("max")) + 1):
                self.widths[i] = width
                self.styles_by_col[i] = int(col.get("style", 0))
        for merge in children(first(root, "mergeCells"), "mergeCell"):
            left, top, right, _ = bounds(merge.get("ref"))
            self.merged[top, left] = right

    def style(self, cell, row):
        style = cell["style"] if cell["has_style"] else int(row.get("s", self.styles_by_col.get(cell["column"], 0)))
        return self.styles[style] if style < len(self.styles) else self.styles[0]

    def measure(self, key, value, style, epoch):
        if style["shrink_to_fit"] or style["rotation"] or style["wrap"]:
            return None
        row, col = key
        width = sum(self.widths.get(i, self.default_width) for i in range(col, self.merged.get(key, col) + 1))
        if not width:
            return None
        text = _formatted(value, style, epoch)
        if not text:
            return None
        # Widths use the normal font's digit width. The renderer has the final say
        # on font substitution, scientific fallback, conditional formats and zoom.
        units = sum(2 if east_asian_width(c) in ("F", "W") else 0.5 if c in "., :/" else 1 for c in text)
        needed = round(units * style["font_size"] / self.styles[0]["font_size"] + 5 / 7, 2)
        if text == "#####" or needed > width:
            return dict(number_format=style["num_fmt"], value=str(value), formatted=text,
                        column_width=width, estimated_width=needed)
