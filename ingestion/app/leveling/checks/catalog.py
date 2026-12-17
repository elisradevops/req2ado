"""The catalog's yes/no questions: the wording a built-in category's check asks (app.kb.default_rubric), and the question a stored
rubric's old code check is turned into (app.leveling.checks.model). Every check is answered by the AI model (owner rule 2026-12-16: grading
is the knowledge base and the model only), so nothing here decides a check by itself.

_REFERENCE (a reference word followed by an identifier) is kept for the chat's notice of a reference inside a sentence
(app.chat.rewrite_check)."""

from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class CodeCheck:
    id: str
    # The yes/no question this check asks ("yes" is the pass).
    question: str


# A reference word followed by an identifier: "derived from SYS REQ 152", "Satisfies: SYS_1", "traces to SRS-4.2", and the Hebrew forms.
_REFERENCE = re.compile(
    r"(?:derived\s+from|derives\s+from|satisf(?:y|ies)|trace[sd]?\s+(?:to|from)|traceable\s+to|source\s*:|parent\s*:|allocated\s+from"
    r"|refines|verif(?:y|ies)\s+(?:the\s+)?requirement|נגזר(?:ת)?\s+מ|מקור\s*:|עוקב(?:ת)?\s+אחר|מתייחס(?:ת)?\s+ל)"
    r"\s*[:\-]?\s*(?:the\s+)?(?:requirement\s+)?([A-Za-z][\w.\-]*(?:\s+[A-Za-z]+)?\s*[_\-]?\s*\d[\w.\-]*)",
    re.IGNORECASE,
)


CATALOG: dict[str, CodeCheck] = {
    c.id: c
    for c in (
        CodeCheck("has_source_reference", "Does it refer to where it comes from (a source or parent requirement)?"),
        CodeCheck("has_verification_link", "Is it linked to a Test Case that verifies it (Tested By)?"),
        CodeCheck("has_identifier", "Does it have its own identifier?"),
        CodeCheck("has_measured_value", "Does it state a measured value with its unit?"),
        CodeCheck("no_placeholder", "Is it free of placeholders (TBD, TBR, XXX)?"),
        CodeCheck("uses_obligation_word", "Does it use the organization's obligation word?"),
        CodeCheck("no_vague_terms", "Is it free of vague words (fast, adequate, user-friendly)?"),
        CodeCheck("no_escape_clauses", "Is it free of escape clauses (where possible, if necessary)?"),
        CodeCheck("no_combined_needs", "Does it state one need, not two joined by and/or?"),
        CodeCheck("no_unclear_negation", "Is it free of negations that make it unclear?"),
        CodeCheck("no_unclear_pronouns", "Does every pronoun clearly name what it refers to?"),
        CodeCheck("active_voice", "Does it name who or what acts (active voice)?"),
        CodeCheck("no_open_ended_lists", "Is every list closed (no 'etc.', 'such as')?"),
    )
}
