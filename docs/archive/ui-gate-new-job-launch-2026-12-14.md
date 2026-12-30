# UI Delivery Gate (anti-slop v4.1.1, scoped): New job, Check and start, 2026-12-14

Scope: `frontend/src/pages/NewJobWizard.tsx` (destination while reading, engine note, Start-bar reasons and their fix actions, Start bar
not sticky below `sm`), `components/BuildPreview.tsx` ("Under #ID · Title"), `components/ReadingProgress.tsx` (stopped state). Design
rules: DESIGN.md, "A reading is never lost to a destination change" and the four entries after it.

Evidence comes from the isolated stack (`closure/run-closure.mjs`, scenario `launch`: synthetic files, stub model, mock Azure DevOps
behind a recording proxy, activation scope set to the SysRS branch). All 23 checks passed with no console errors. Screenshots are in
`closure/screens/launch-*.png`.

## Hard Gate (touched rules)

| Rule | Result | Evidence |
|---|---|---|
| R-02 em dashes | PASS | None in the new copy; the page's existing check (no em dashes) is in `NewJobWizard.test.tsx`. |
| R-03 overflow / mobile | PASS | `scrollWidth - clientWidth` = 0 at 1440, 768 and 375, both while reading and when ready. At 375 the Start bar is `position: static`, the page's last block, so it no longer covers the parent picker or Read again. At 1440 it stays `sticky`. |
| R-25 contrast | PASS | Only existing tokens (`text-ink-1/2/3`, `text-warning-ink`), already checked in DESIGN.md §13. |
| R-26 no dead controls | PASS | "Choose the project / area path / parent" move focus to that field; "Go to the failed reading" moves focus to that step's Read again. Unit tests, plus the browser check: `6.fixMovesFocus` = `dest-parent:INPUT`. |
| R-27 states | PASS | Reading: waiting / working / stopped / failed. Engine: "Checking which engine this area path uses." Parent: "#ID cannot be the parent in this area path (reason)". Each is tested. |
| R-32 keyboard | PASS | At 375: Tab reaches "Choose the parent", Enter puts focus in the parent ID field (`6.keyboardReachesFix`, `6.fixMovesFocus`). |
| R-35 run + click-through | PASS | Built and served: standalone Start, parent locked while reading, two area-path changes, an engine-boundary crossing and back, the keyboard fix. One Start made one job in every scenario, and no Azure DevOps write calls were recorded. |
| R-36 / R-38 claims | PASS | No new claims; the engine and parent lines state only the server's answers. |
| R-39 controls | PASS | Native `Button`s with visible text names. The new notes use `role="status"`. |

## Mobile checklist (touched items)

| Item | Result | Evidence |
|---|---|---|
| Targets 44 x 44 px | PASS | The new Start-bar buttons carry `max-md:min-h-11`, as the parent picker's do. |
| Fixed bars never cover content | PASS | The Start bar is not sticky below `sm`. |
| Verified at breakpoints | PASS | 1440 / 768 / 375 screenshots inspected: no clipping, no overlap, consistent spacing. |

## Consistency locks

- R-15 / R-16 wording: one name per thing. "Under #ID · Title" is the same form as the rail's Parent line and the picker. The new copy follows the page's voice: plain words, the reason first.
- Untouched blocks (outside this edit): Purpose-Gate techniques and Liveliness dials. No new visual technique, colour, motion or component style.

## Known limits

- The pre-existing "Read the file again" (no model connected) uses the small button without `max-md:min-h-11`. It is outside this edit, noted, not changed.
