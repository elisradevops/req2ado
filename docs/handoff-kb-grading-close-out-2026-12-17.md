# Hand-off: KB-graded quality — close-out (2026-12-17)

Branch `fix/sse-front-matter-assets`, PR #79 to main. Read this before starting the next task; it lists what is done, what was checked,
and the one step left that only production can run.

## Owner's rule (binding)

Grading uses only the KB and the AI model. The model reads each item with its parents and children. Each category is met ÷ judged in %;
the overall is the plain average of the graded categories; the tree shows only the overall. KB conditions use the KB's own definitions and
words, never invented ones; restatements are converged by the model during ingestion.

## Done

| Piece | Where | Evidence |
|---|---|---|
| KB conditions: self-contained statements, converge with the definition, grounding check | `a5da9f1d`, `bfe4a15a` | CI green; prompt evals on local Ollama |
| Rubric stable across rebuilds: sentence-level carry-over by method | `94a37ce7` | CI green; live check below |
| Stored profiles stamped with their method without a rebuild | `ingestion/app/kb/profile.py` `_stamp_condition_method` | unit test; org profile stamped live, `builtAt` unchanged |
| `checklist_scores` eval: a "does not apply" / "too little to judge" category counts as answered | `ingestion/tests/prompt_evals/cases.py` | family 4/4 on 3 repeats (local) |

### Live carry-over check (2026-12-17, local qwen3.6:35b, the org rubric's 101 real KB statements, nothing stored)

| Case | Model calls | Time | Held conditions |
|---|---|---|---|
| Nothing changed | 0 | 0 s | 21/21 kept |
| Two sentences added | 2 | 19 s | 21/21 kept, same ids and words |
| One sentence removed | 0 | 0 s | 21/21 kept |

The added restatement joined Necessary?'s "rationale and source recorded"; "name its verification method: test, analysis…" joined
Verifiable?'s "verification approach is inspection, analysis, demonstration, test…".

A category re-learns from scratch only when the converge or check prompt changes, or on an explicit refresh (`refresh=True` starts from
the documents by design).

## Known, not changed

Four KB sentences are ungraded on the org rubric. Grades are unaffected: each text-showable one is already covered by another condition.

| Sentence | Reason given | Assessment |
|---|---|---|
| "Requirement baselined: feasibility and testability accepted" | project records only | correct (an acceptance) |
| "Story/PBI ready: dependencies and interfaces known" | project records only | correct (a readiness gate) |
| "Requirement ready for review: proposed verification" | project records only | wrong reason; covered by Verifiable?'s verification-approach condition |
| "Measures: Metric, threshold/range, units, tolerance…" (Complete?) | placed under no condition | covered by Verifiable?'s "observable measure, threshold, tolerance" |

The check prompt's `text_can_show` wording already had its two attempts; a third prompt tweak is not the fix. If the owner wants the
reason corrected, it needs a structural step (e.g. a dropped sentence that restates an existing condition joins it), decided first.

## Left: prompt evals on the production route

Only production reaches the route. The image must contain PR #79 first (dev → prod only through published images).

Run inside the production ingestion container, once per production model family (the 2026-11-24 runs used `claude-opus-5-5` and
`OpenAI/gpt-5.4`; use the models the route offers today):

```
for F in classify_kb_statements synthesize_category_conditions verify_category_conditions judge_requirement_checks \
         draft_category_checks score_requirements_for_document; do
  python -m tests.prompt_evals.run --user-id <a user with a model connection> --model <model> \
    --family "$F" --repeat 3 --out /tmp/kb-grading-$F-<model>.json
done
```

The container's own `ORCHESTRATOR_URL` and `LLM_PROXY_BEARER` are used; every fixture is synthetic. Report per case: pass runs (x/3),
failed check names, provider blocks, wall time. Do not change prompts or settings in production.

## Never

Commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`; publish `docs/kb-study-2026-12-15.md` (company KB excerpts); write
the proxy's product name (say "the proxy"); add AI attribution to commits or PRs.
