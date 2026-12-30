# New job: reliable launch, report (2026-12-14)

Everything is uncommitted on `main`. Nothing was written to live TFS. The browser checks used synthetic files, a stub model and a mock
Azure DevOps behind a recording proxy.

## Verdict

- **Local launch: ready for synthetic intake, with one confirming run.** The real-model blocker is fixed. Run 7 (after the fix) read
  the whole 225-paragraph synthetic file on qwen3.6:35b: 200 requirements and 25 sections, exactly what the file holds. Runs 4, 5 and 6
  (before the fix) failed on part 2. Only one run has used the final code, and Start → review on the real model was not run (see
  "Still pending").
- **Real customer intake: not assessed.** Production uses another model route (LiteLLM/Open WebUI, Claude/GPT-class), and no customer
  document was used. Today's local results do not transfer to it either way.

## Fixed (and verified)

| Change | Verified by |
|---|---|
| The study's budget starts when the model takes its first call, not while it queues; a stalled queue stops it as "the model was busy" (does not hold Start) | 4 runner tests and the wizard waiting/stopped tests. **Real model, runs 4 and 5: the study finished inside its budget (1/1 window, `stopped_by: completed`).** In the earlier real runs it was cut by its deadline while queued. |
| Unambiguous overlaps resolved in code; the rest re-asked once with the conflict named; a specific failure ("placed the same text twice in part N") with Read again | 8 overlap tests, an integration test and the controller mapping. **Real model: the specific failure is shown, but nothing was resolved: see the blocker.** |
| Destination changes never re-read; a locked parent is re-checked by ID on an area-path change (kept, or cleared with the reason) | 4 wizard tests; browser `3.noReReadOnDestinationChange` (structure 1, study 1, layout 0) and `3.parentKeptSameEngine` |
| Parent found and locked while the file is read; "Under #ID · Title" above the tree | Browser `2.*`: locked 1.8 s after upload while reading, Start held with its reason, and the job row carries the parent |
| Engine boundary: only the missing reading is asked, with one line saying why; a structure reading never rides into a legacy job | Browser `4.*`: layout reading asked once, structure reading not asked again, legacy job queued without the reading. Orchestrator: `scoped` on the engine status. |
| Start bar: each reason has an action that moves focus to its field; the bar is not sticky below `sm`; 44 px targets on phones | Wizard tests; browser `6.*`: no sideways scroll at 1440, 768 and 375; keyboard Tab and Enter put focus in the parent ID field |

One Start made one job in every browser scenario, including a double press. The recording proxy saw no Azure DevOps write calls.

## Preserved and reverified

Full suites after all changes: ingestion 4,780 passed (no `-n`), orchestrator 3,073 passed, frontend 3,439 passed. One ingestion test was
updated on purpose: a re-ask now names the conflict. The earlier tree, item-details, accessibility, scoring and customer-ID fixes ran
inside those suites unchanged.

## Run 6 (diagnostic, with the new log detail)

- The study again finished inside its budget. The structure reading again stopped on part 2, at 277 s.
- The detail showed the cause, and it was neither resolver rule. Part 2 is given the sections part 1 left open as context (`w0.sec_1`,
  `w0.sec_1_4`). The model listed them again as new sections and gave each a title unit inside part 2:
  - "1" took the part's first requirement (SYS-14-05);
  - "1.4" took the heading "2 Subsystem Branch 2", which the part's own new section also claims.
- **Fix (in code, deployed):** a section whose key an earlier part opened is dropped from a later part's answer before validation.
  - The earlier part already placed its title, and the key is its identity, so this is certain.
  - Anything naming the key as parent keeps the earlier part's section.
  - A test rebuilt from run 6's exact shape failed with the live error before the fix and passes after it.
  - Full ingestion suite: 4,783 passed.
- **Not yet confirmed on the real model:** a run after this fix is needed to lift the blocker.
- **Likely cause in the wording (not changed):** the retry instructions say "every section you use as a parent must itself be listed in
  'sections'", which invites re-listing earlier parts' sections. Prompt changes go through the eval harness first.

## Run 7 (confirming, after the fix)

- The study finished inside its budget (1/1 window).
- The structure reading finished in 632 s: 6 parts, 7 model calls, 200 requirements, 25 sections and 0 findings. The file holds
  exactly 200 requirements under 5 Epics and 20 Features.
- The model re-declared the earlier parts' sections in every part (parts 1 to 4), and each time they were dropped in code. This is
  systematic behaviour, which supports changing the retry wording (follow-up).
- Part 1's first attempt also had a different overlap (heading unit 46 claimed whole by one section and from character 4 by another).
  The model fixed it itself on the re-ask.

## Still pending

1. **Resolved (run 7): overlaps on the real model.** Cause found in run 6 and fixed. For the record, runs 4 and 5 both stopped at
   part 2:
   - Attempt 1 placed unit 39, a plain requirement paragraph ("SYS-14-05 …") that is the first unit of the part, as both a section title
     and a requirement. It also listed heading unit 45 twice.
   - Attempt 2 listed heading units 45 and 46 twice each.
   - The resolver refused both kinds. Its conditions (same parent and title for a duplicate; the requirement's code present in the text)
     did not hold, and the deployed log could not say which.
   - A text-free log detail (keys, parents, code presence, unit kind) is now in the code and tested, but **not deployed**. One more run
     with it shows which rule to change.
2. Start → review on the real model was not run: the deployed app needs a real Azure DevOps sign-in. Start → job on the isolated stack
   (stub model) is verified.
3. Crossing into the legacy engine also asks the study again (the legacy study reads tables through the layout rulebook). This is
   expected, but the browser check does not count it.

## Evidence

- Real runs: `scratchpad/real-run/run4.log`, `run5.log`, `ingestion-runs45.log`.
- Browser: `closure/closure-results.json` (scenario `launch`, 23/23), `closure/screens/launch-*.png`.
- UI gate: `docs/ui-gate-new-job-launch-2026-12-14.md`.
- Rules: DESIGN.md, "A reading is never lost to a destination change" and the entries after it.
