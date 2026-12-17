"""What the knowledge base states a category requires, in its own words (app.kb.conditions learns it; app.kb.profile stores it)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class ConditionQuote(BaseModel):
    # A sentence of the knowledge base, verbatim (whitespace normalised), and the document it is in.
    quote: str
    source: str
    # The row label or heading the quote belongs to, verbatim ("" for a whole sentence): a list item of a table cell means nothing
    # without it.
    context: str = ""

    def shown(self) -> str:
        return f"{self.context}: {self.quote}" if self.context else self.quote


class Condition(BaseModel):
    # Stable while its text is unchanged: a check names the condition it tests by this id.
    id: str
    text: str
    # Every KB sentence that states it (several documents may say the same thing); never empty.
    quotes: list[ConditionQuote] = Field(default_factory=list)
    # `rule`: every sentence stating it is a mandatory writing rule of the organisation; `condition`: a quality criterion.
    origin: Literal["condition", "rule"] = "condition"


class UngradedStatement(BaseModel):
    """A KB sentence that states something normative but is about no category a requirement is graded by (shown on the KB page, so
    nothing the KB says is dropped silently)."""

    quote: str
    source: str
    reason: str = ""
