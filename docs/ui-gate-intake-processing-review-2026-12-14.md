# UI Delivery Gate (anti-slop v4.1.1, scoped): intake → processing → review, 2026-12-14

Scope (plan `spicy-launching-stardust`, S4–S8): `components/JobStateCard.tsx` (new: running / failed / stopped state, Retry),
`pages/JobDetail.tsx` (card in place of the live view while the file is read; Resubmit hidden for failed and stopped jobs; review counts
line; "Change where items land"), `components/DestinationDialog.tsx` (new), `pages/NewJobWizard.tsx` (one setup screen: no setup reading,
"Start analysis", summary on request, State and Iteration in the destination), `components/ParentWorkItemPicker.tsx` ("Find parent" by ID
or title words), `components/FileDropzone.tsx` (the server's upload limit), `components/DestinationBar.tsx` ("Under #ID · Title"),
`utils/sourceRef.ts` + `SourceProvenance` (format and "Where" rows), `StatusChip` (Queued, Stopped).

Evidence: the isolated stack (`e2e/acceptance/run-closure-suite.sh`: synthetic files, stub model, mock Azure DevOps behind a recording
proxy). Scenarios `jobLifecycle` and `wizardFormats` take screenshots at 1440, 768 and 375; the overflow figure is
`scrollWidth - clientWidth` of the page. Screenshots were inspected by eye, not only measured.

## Hard Gate (touched rules)

| Rule | Result | Evidence |
|---|---|---|
| R-02 em dashes | PASS | None in the new copy (the wizard test's no-em-dash check covers the setup page). |
| R-03 overflow / mobile | PASS | Overflow 0 at 1440 / 768 / 375 on: setup, job while reading, failed job, review header, after a reload during the reading. |
| R-25 contrast | PASS | Existing tokens only (`text-ink-1/2/3`, `text-danger-ink`, `text-warning-ink`, `bg-hairline-strong`). No hex literal (the ratchet test passes). |
| R-26 no dead controls | PASS | Retry runs the same job (attempt 2 reached review in the browser run); "Choose another model" lists the allowed models; "Change where items land" opens the dialog; "Write a summary" calls the summary. Each has a unit test. |
| R-27 states | PASS | Job: queued / reading part N of M with counts and time left / loading (reopened page before the first event) / failed with the part named / stopped. Parent find: no match in scope, exact ID, title matches. Upload: file too large, with the limit. |
| R-32 keyboard | PASS | Focus moves to the state heading when a job stops while the page is open; the destination dialog traps and returns focus (dialog primitive). `keyboardAx` scenario. |
| R-35 run + click-through | PASS | Built and served; Start → job page in under 0.2 s for every format; forced failure at part 3 → Retry → review with 240 Requirements; reload during the retry reading shows the card in its first frame (0.12 s). |
| R-36 / R-38 claims | PASS | Every line states server facts: the part that failed, what was kept ("the file"), what was not ("the parts already read"), "Nothing was written to Azure DevOps". |
| R-39 controls | PASS | Native `Button`s with visible names; the card is a labelled region; the step list is an `<ol>` with done state in text and `data-done`. |

## Mobile checklist (touched items)

| Item | Result | Evidence |
|---|---|---|
| Targets 44 x 44 px | PASS | Card buttons and the parent picker's buttons carry `max-md:min-h-11`. |
| Fixed bars never cover content | PASS | The setup Start bar is static below `sm` (unchanged); the review write bar is unchanged. |
| Verified at breakpoints | PASS | 1440 / 768 / 375 inspected: no clipping, no overlap, no horizontal scroll. |

## Consistency locks

- One progress display: while the file is read the card replaces the older live view; its step list shows only while running, so a failed
  job no longer shows "File read ✓" in the card beside "Parse ✗" in the rail.
- One recovery action for a failed or stopped job: Retry (same job). Resubmit (a new job) stays for jobs in review and later.
- One name per thing: "Under #ID · Title" in the destination bar, the setup rail and the picker; "Queued" and "Stopped" on every chip.

## Known limits

- The page rail still names the first stage "Parse" and marks it ✗ for a job that failed while reading the structure (the rail maps the
  structure stage onto Parse). The card states the failure correctly. Low, S.
- The destination dialog screenshot at 1440 needs the 600 ms wait added to the harness to catch the dialog fully open.
- `.doc` / `.xls` setup screens were not captured on this host (no LibreOffice); they share the page with every other format.
