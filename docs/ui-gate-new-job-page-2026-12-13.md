# Anti-slop Delivery Gate: new-job page ("Check and start"), 2026-12-13

Rules: the vendored `antislop` skills in `ado-vcrm-sync/.claude/skills/` (R-01 to R-40). Scope: the new-job page's second step, the
"This file" card, the reading list, the rail's "What it will build", the mode cards and the Start bar. Evidence: the isolated stack
(mock Azure DevOps, stand-in model, the deployed ingestion image) with one small synthetic sample of every accepted extension (14
files: .docx .doc .pdf .rtf .md .txt .pptx .xlsx .xls .csv .png .jpg .tiff; .jpeg and .tif use the same readers), Chromium at 1440,
768 and 375 px, and the unit suites. Screenshots: `screens/fmt-*` in the session's closure harness folder (not kept in the repository).

## Hard Gate

| Rule | Result | Evidence |
|---|---|---|
| R-02 em dashes | PASS | 0 em dashes in the page text for all 14 formats (counted in the rendered page); the Start button reads "Looks right, start job". |
| R-03 overflow | PASS | `scrollWidth - innerWidth` = 0 at 768 and 375 for all 14 formats; no clipped text in the screenshots at 1440 / 768 / 375. |
| R-17, R-36, R-38 claims and content | PASS | Every count comes from the reading or the parse (requirements, Epics, Features, paragraphs, tables, figures); no invented figures. |
| R-23 assets | PASS | No new icons beyond lucide's Check / Circle / AlertTriangle for the reading states, each paired with words (screen-reader state text). |
| R-25 contrast | PASS | contrast-check.py: ink-1 on white 18.72, ink-2 on white 10.35, ink-3 on white 5.50, ink-3 on canvas 4.99, warning-ink on white 7.12, ok (done tick) on white 5.02. |
| R-26 dead controls | PASS | "More about this file" opens; "Try again" (study) asks again (unit test); "Read again" (structure) reads again (page tests); Start enables when every held reading is done (page tests, 14 formats). |
| R-27 states | PASS | Each reading has waiting / working (with "part N of M" where the server reports parts) / done (with its result) / failed (with its way out); the tree card has a reading state and a "no Epics or Features" state; a rate-limited study says so in words. |
| R-32 keyboard | PASS | All new controls are native buttons (Disclosure summary, `Button`); focus styles come from the shared components. Not re-run with a keyboard-only session here. |
| R-35 verified | PASS | Ran: unit suites (frontend 3,423, orchestrator 3,034, ingestion 4,754), the 14-format browser check, and the deployed local stack serves the new bundle. |
| R-39 semantics | PASS | One `role="status"` (the count "Reading the file: N of M done"); the timer outside it; each row's state also in words (`sr-only`); the tree list is a named `ul` ("Epics and Features"). |
| R-24, R-28, R-33, R-34, R-40 | N/A | No navigation, FAQ, script patching, theme toggle or new media on this page. |

## Purpose Gate

| Rule | Result | Evidence |
|---|---|---|
| R-06 monospace | PASS | Monospace removed from the file strip, mode-card estimates, the rail estimate, "More options" and the tree counts (now `tabular-nums`). Kept on model names and area paths (identifiers) and on the running clock (digits that must not shift). |
| R-16 jargon | PASS | "blocks" became "paragraphs"; "SSE" appears only in the rail's engine line, spelled out ("Semantic Structure Engine (SSE). A model reads the sections and requirements once; code builds the tree from that reading."). |
| R-05 repetition | PASS | One reading list instead of three status lines; the overview and "what the model learned" are folded; the asset line names only what needs a decision; the page's word count fell about 15% (294 to 251 words for the .docx sample). |
| R-04 icons | PASS | No decorative icons added. |

## Open findings (not fixed here)

1. **Long structure readings are cut off at 5 minutes** (owner-reported, 2026-12-13). The orchestrator's call to ingestion's
   `/structure/reading` has no timeout of its own, so Node's 300-second default ends it ("fetch failed"), while ingestion keeps the
   model busy for the whole reading. Planned next: an explicit limit, progress per part, stop on disconnect, a plain message.
2. **A .doc conversion failed in 2 of 4 runs** in the isolated stack ("could not be read: damaged or password-protected"), not
   reproducible outside it (in the same image, 3 rounds of 6 parallel `/ingest` calls and 3 rounds of 3 parallel conversions all passed). The converter discards LibreOffice's exit code and
   error output, so the cause is unknown and the message may be wrong.
3. At 375 px the sticky Start bar takes about a fifth of the screen (the destination line wraps); below 1024 px "What it will build"
   sits under the page, so the counts line in "This file" is the only tree summary above Start.
4. The stand-in model's readings say nothing about real reading accuracy (for example 2 of 4 requirements for the .txt sample).
