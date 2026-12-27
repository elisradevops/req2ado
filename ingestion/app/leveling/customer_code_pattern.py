"""The customer's requirement code, learned from the file (no model).

A follow-up document's table cell can name the customer requirement a row derives from ("Revised input; see X-ABC-123"); another row's
cell holds no code at all ("Mechanical\\Open"). The code's shape differs per document, so it is read from the file before any item is built:

    study_code_columns(tables)   every table column (tables sharing a header label are one column) holding code-shaped words: how many rows
                                 have one, the shapes seen (most common first), a few real cells with the code marked, and the rows with none
    codes_in(cell, pattern)      the exact codes a learned pattern finds in a cell: "SHAPE-023#" and "(SHAPE-023)" give "SHAPE-023"; the
                                 longer "SHAPE-0231" is another code, never "SHAPE-023" cut short

A shape is the word's runs of letters (L) and digits (D) and its separators: "X-ABC-123" is L-L-D, "004.1-01" is D.D-D. The pattern keeps the
length range seen for each run, and refuses a match that is part of a longer word. Nothing here normalises a code: the customer's code is an
exact key, compared as written."""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from functools import lru_cache

from app.canonical.model import Table, plain_text_rows

_SEPARATORS = "-_./"
# A word: alphanumeric runs joined by single separators. A separator that ends the word ("SHAPE-023.") is not part of it.
_WORD = re.compile(r"[A-Za-z0-9]+(?:[-_./][A-Za-z0-9]+)*")
_RUN = re.compile(r"[A-Za-z]+|\d+|[-_./]")
_MAX_SAMPLES = 3
_MAX_LISTED_ROWS = 200


def fold_label(label: str) -> str:
    """The form a column heading is compared in: whitespace collapsed, case-folded."""
    return " ".join(label.split()).casefold()


def _runs(word: str) -> list[str]:
    return _RUN.findall(word)


def _code_like(word: str, whole_cell: bool) -> bool:
    """A word with a digit and a letter ("X-ABC-123", "SR12345"); or, as the whole cell, digits with a separator ("004.1-01"). A bare number
    ("2.0", "420") inside a sentence is not a code, and neither is a column of row numbers."""
    runs = _runs(word)
    if not any(r[0].isdigit() for r in runs):
        return False
    if any(r[0].isalpha() for r in runs):
        return True
    return whole_cell and any(r in _SEPARATORS for r in runs)


def _signature(word: str) -> str:
    return "".join("L" if r[0].isalpha() else "D" if r[0].isdigit() else r for r in _runs(word))


@dataclass(frozen=True)
class Segment:
    """One part of a code's shape: a run of letters or digits with the length range seen, or a separator."""

    kind: str  # "letters" | "digits" | "separator"
    text: str = ""  # the separator itself
    min: int = 0
    max: int = 0
    case: str = ""  # letters only: "upper" | "lower" | "mixed"


@dataclass(frozen=True)
class CodeShape:
    signature: str
    segments: tuple[Segment, ...]
    pattern: str
    example: str
    count: int  # codes of this shape


@dataclass(frozen=True)
class Sample:
    table_id: str
    row: int
    text: str  # the whole cell
    start: int  # where the code is in it
    end: int


@dataclass(frozen=True)
class NoCodeRow:
    table_id: str
    row: int
    text: str


@dataclass
class ColumnStudy:
    label: str  # the heading as first written
    rows: int = 0
    with_code: int = 0
    whole: int = 0  # cells that are nothing but the code
    shapes: list[CodeShape] = field(default_factory=list)
    samples: list[Sample] = field(default_factory=list)
    no_code: list[NoCodeRow] = field(default_factory=list)

    @property
    def share(self) -> float:
        return self.with_code / self.rows if self.rows else 0.0

    @property
    def identity_like(self) -> bool:
        """The code is the whole cell in every row that has one: the row's own identifier (a "Requirement ID" column), not a reference
        to another requirement written among other words."""
        return self.with_code > 0 and self.whole == self.with_code


def _case(letters: list[str]) -> str:
    if all(t.isupper() for t in letters):
        return "upper"
    if all(t.islower() for t in letters):
        return "lower"
    return "mixed"


def _segments(words: list[str]) -> tuple[Segment, ...]:
    """The shape of `words` (all one signature): each run's length range, in order."""
    columns = list(zip(*[_runs(w) for w in words]))
    out: list[Segment] = []
    for column in columns:
        first = column[0]
        if first in _SEPARATORS and len(first) == 1:
            out.append(Segment("separator", text=first))
        elif first[0].isalpha():
            out.append(Segment("letters", min=min(map(len, column)), max=max(map(len, column)), case=_case(list(column))))
        else:
            out.append(Segment("digits", min=min(map(len, column)), max=max(map(len, column))))
    return tuple(out)


def _quantifier(low: int, high: int) -> str:
    return f"{{{low}}}" if low == high else f"{{{low},{high}}}"


def pattern_of(segments: tuple[Segment, ...]) -> str:
    """The pattern for a shape. The only way a pattern is made: a rule stores its shape, never a pattern, so no text from outside is compiled."""
    parts: list[str] = []
    for segment in segments:
        if segment.kind == "separator":
            parts.append(re.escape(segment.text))
        elif segment.kind == "digits":
            parts.append(r"\d" + _quantifier(segment.min, segment.max))
        else:
            letters = {"upper": "[A-Z]", "lower": "[a-z]", "mixed": "[A-Za-z]"}[segment.case]
            parts.append(letters + _quantifier(segment.min, segment.max))
    # Not the middle of a longer word: no letter or digit right before or after, and no "-12" / ".4" tail that makes it a longer code.
    return r"(?<![A-Za-z0-9])(?<![A-Za-z0-9][-_./])" + "".join(parts) + r"(?![A-Za-z0-9])(?![-_./][A-Za-z0-9])"


@lru_cache(maxsize=256)
def _compiled(pattern: str) -> re.Pattern[str]:
    return re.compile(pattern)


def codes_in(cell: str, pattern: str) -> list[str]:
    """The distinct codes `pattern` finds in `cell`, in the order they appear."""
    found: list[str] = []
    for match in _compiled(pattern).finditer(cell or ""):
        if match.group(0) not in found:
            found.append(match.group(0))
    return found


def header_labels(grid: list[list[str]]) -> list[str] | None:
    """The table's heading row (its first row, when none of its cells is itself a code and the table has data), else None."""
    if len(grid) < 2:
        return None
    first = grid[0]
    if not any(cell.strip() for cell in first):
        return None
    for cell in first:
        words = _WORD.findall(cell)
        if any(_code_like(w, whole_cell=(w == cell.strip())) for w in words):
            return None
    return [cell.strip() for cell in first]


def _words_with_spans(cell: str) -> list[tuple[str, int, int]]:
    stripped = cell.strip()
    return [(m.group(0), m.start(), m.end()) for m in _WORD.finditer(cell) if _code_like(m.group(0), whole_cell=(m.group(0) == stripped))]


def study_code_columns(tables: Iterable[Table], *, min_share: float = 0.2) -> list[ColumnStudy]:
    """Every column that holds code-shaped words in at least `min_share` of its rows, the best covered first. Tables sharing a heading label are
    one column (a document of many small requirement tables); a table with no heading row has "Column N"."""
    studies: dict[str, ColumnStudy] = {}
    words_by: dict[str, dict[str, list[str]]] = {}  # column key -> signature -> the first code of each cell with that shape
    for table in tables:
        grid = plain_text_rows(table)
        labels = header_labels(grid)
        start = 1 if labels is not None else 0
        width = max((len(r) for r in grid), default=0)
        for c in range(width):
            label = (labels[c] if labels is not None and c < len(labels) else "") or f"Column {c + 1}"
            key = fold_label(label)
            study = studies.setdefault(key, ColumnStudy(label=label))
            seen = words_by.setdefault(key, {})
            for r in range(start, len(grid)):
                cell = grid[r][c] if c < len(grid[r]) else ""
                if labels is not None and fold_label(cell) == key and cell.strip():
                    continue  # a heading repeated mid-table
                study.rows += 1
                words = _words_with_spans(cell)
                if not words:
                    if len(study.no_code) < _MAX_LISTED_ROWS:
                        study.no_code.append(NoCodeRow(table.id, r, cell.strip()))
                    continue
                study.with_code += 1
                for word, _, _ in words:  # every code of the cell teaches its shape's length range, not only the first
                    seen.setdefault(_signature(word), []).append(word)
                _, begin, end = words[0]
                if cell[begin:end] == cell.strip():
                    study.whole += 1
                study.samples.append(Sample(table.id, r, cell, begin, end))
    out: list[ColumnStudy] = []
    for key, study in studies.items():
        if study.with_code == 0 or study.share < min_share:
            continue
        counts = Counter({signature: len(words) for signature, words in words_by[key].items()})
        for signature, count in counts.most_common():
            words = words_by[key][signature]
            segments = _segments(words)
            study.shapes.append(CodeShape(signature, segments, pattern_of(segments), words[0], count))
        top = study.shapes[0].signature
        study.samples = _pick_samples(study.samples, top)
        out.append(study)
    out.sort(key=lambda s: (-s.share, -s.with_code))
    return out


def _pick_samples(samples: list[Sample], signature: str) -> list[Sample]:
    """Up to three cells of the leading shape, each with a different code."""
    picked: list[Sample] = []
    codes: set[str] = set()
    for sample in samples:
        code = sample.text[sample.start : sample.end]
        if _signature(code) == signature and code not in codes:
            picked.append(sample)
            codes.add(code)
        if len(picked) == _MAX_SAMPLES:
            break
    return picked
