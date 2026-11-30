# Canonical source structure: the contract (`Structure.contract()`)

This is what the new structure engine hands to its consumers: dedup, KB scoring, trace links and, later, the Azure DevOps mapping.
The engine is inactive: no consumer reads it yet. It is plain data.

Every reference (`*_ref`, `*_refs`, `notes`, `trace`, `context`, `left_out`) has the same shape:

    {"source": "block:<block id>" | "table:<table id>:row:<n>",
     "page": <int|null>,
     "start": <int>, "end": <int>,   # character offsets in that block's or row's original text (a removed revision bar counted)
     "text": "<the exact text>"}

## `requirements[]`
| Field | Meaning |
|---|---|
| `key` | Stable within one reading |
| `customer_id` | The identifier exactly as printed, or null. It is never invented |
| `customer_id_ref` | Where the identifier is printed (it can be in another table cell than the statement) |
| `statement` | The requirement's own verbatim statement: no notes, no trace, no other cells |
| `statement_refs` | The statement's spans. There is more than one when it continues across units or windows |
| `notes` | Notes, conditions and explanations that belong to it, verbatim, each with its own span |
| `trace` | Its trace references ("Satisfies: …", "Derived from: …"), verbatim, kept apart from the statement |
| `parent`, `parent_kind` | The key of its section (`"section"`) or of the requirement it refines (`"requirement"`), or null |
| `section_path` | The titles of its enclosing sections, outermost first |

## `sections[]`
`key`, `title` (verbatim), `parent` (the key of a section, or null), and `title_ref`.

## `context[]`
Text that describes a section or the whole document: `section` is that section's key, or null for the document. This includes any
text the model did not attach to a requirement. It is kept and shown, never dropped.

## `left_out[]`
Whole units that are not content: the title page, contents, revision history, page furniture.

## `findings[]`
Each finding has a `code`, a `unit` and `blocks_write`. Today the only finding is `coded_unit_not_a_requirement` (`blocks_write:
true`): a line that opens with one of the document's own code shapes but is not a requirement. Write-back must wait until a person
confirms it.

## Guarantees
- **Accounted for once:** every non-blank character of the document is in exactly one place, and the builder asserts it.
- **Verbatim:** text is never rewritten, translated or invented.
- **No silent changes:** a parent is never changed silently, and a requirement is never dropped or added silently.
- **Invalid reading:** an invalid model answer is asked once more. If it is still invalid, the reading fails with
  `StructureReadFailed`. There is no structure, so nothing can be written, and there is no fallback to another model or engine.
- **Same for every mode:** the structure is the same whatever the mode. AI Review may annotate requirements, but must not change
  `statement`, `customer_id`, `parent` or the requirement set.
