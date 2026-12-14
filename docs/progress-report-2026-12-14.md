# req2ado progress report, 2026-12-14

For a reviewer who has not seen this work. All of it is uncommitted on `main` (115 files, about +4,100 / −1,000 lines), deployed only to
the owner's local Docker stack. Nothing is in production and nothing was written to Azure DevOps.

## 1. What was done

### Review page (job results)
- Customer IDs with dots or slashes (`3.2.1`, `A/B-7`) are no longer cut short.
- "Read again" button, progress banner fix, scoring fixes, five review-page issues, and the node-details dialog.
- Structure engine: authored section intros are kept; header rows of tables become headings.

### New-job page (the wizard's "Check and start" step)
- One reading list instead of four separate cards; the "What it will build" tree preview is back, drawn from the structure reading.
- Plain copy, no em dashes, the rate-limit message, sheets described by their columns.
- "Candidate C" renamed to its real name, the **Semantic Structure Engine (SSE)** (setting value `sse`; `candidate_c` still accepted).
- Checked on 14 file formats at 1440 / 768 / 375 px: tree shown, no horizontal overflow.

### Long readings no longer stall (owner finding: a large document "wasn't loading, no errors")
Root cause, from the model server's own log: the local model server answers one request at a time and holds one large model in memory.
The study, the structure reading, the AI summary and health probes were all sent at once; they queued inside the server while their own
time limits ran, and health probes swapped the 23 GB model out. Production has a different cause with the same effect: its proxy cuts
any single model call at about 300 s.

Fixes:
1. **The structure reading streams its progress** (ingestion → orchestrator → page, NDJSON). Its wait is bounded by silence, not by total
   time, and leaving the page stops it.
2. **Every structure call fits the 300 s cut.** A part is cut at 280 s and never re-sent as it was: it is split in two. Parts are sized
   by the model's measured speed (about 90 s each); a model not yet measured gets a small first part.
3. **A measured limit per model server, replacing a hand-set number.** One queue per server, shared by the API and the pipeline worker
   through Redis, most urgent first (structure part, then study, then the rest), so a call's time limit starts when it is sent.
   - The signal is a call's time compared with the same model's solo time for its tokens. Off-the-shelf adaptive limits (Envoy, Netflix
     concurrency-limits) need many short requests; these calls are few and take minutes.
   - The limit starts at 1. A full round at speed doubles it (then +1 at a time); one held-up call on an unconfirmed limit brings it
     back, and the next try waits twice as long. 429, 503 or a cut call halves it.
   - `LLM_SERVER_CONCURRENCY` is now only a ceiling (default 16). Health probes wait until the server has been idle for a minute.
4. **Waiting UI redesigned** to Nielsen Norman Group guidance for waits over 10 s:
   - one progress bar, no spinners;
   - "part 3 of 6 · 9 sections and 62 requirements found so far";
   - "about 2 min left" (a quarter added; shown only once the speed is measured);
   - a Stop button;
   - "Start opens when the file is read (about 2 min left)".
5. Switching mode no longer throws away a study in progress.

### Test infrastructure
Random Python crashes at test exit were onnxruntime's telemetry thread; turned off for tests (0 crashes in 8 runs afterwards).

## 2. Verification

| Check | Result |
|---|---|
| Ingestion suite (pytest) | 4,768 passed |
| Orchestrator suite (jest, includes Redis tests) | 3,072 passed |
| Frontend suite (vitest) | 3,433 passed |
| Isolated stack, slow one-at-a-time stand-in model, 225-paragraph file | Read in 6 parts, Start opened at 118 s; no overflow or spinners at 1440/768/375 |
| Limit simulation, two processes, real client + Redis | One-at-a-time server: never ran two at once. Four-slot server, ±30% noise: settled at about 4 |
| Real run on the owner's local model (`qwen3.6:35b`), same 225-paragraph synthetic file | Limit worked: tried 2, saw a held-up call, went back to 1. Every call 66–109 s (under the 280 s cut). **The file was not read; see section 3** |

Not verified: production (Claude/GPT-class models behind the proxy), and a real job run end to end after Start.

## 3. Open problems found by the real run (to plan next)

**A. The structure reading fails on "overlapping spans" (blocks the reading).**
- The engine checks that no two places in the model's answer claim the same characters (text is placed exactly once). The local model's
  answer for one part broke that rule, the same again when asked again, so the whole reading stopped.
- It happened on part 2 in one run and part 3 in the next, so it is intermittent, but 2 of 2 large readings failed.
- Direction to evaluate: resolve overlaps in code where the meaning is unambiguous, re-ask only that part with the conflict named, and
  measure the failure rate per model before and after.

**B. The study's time budget ignores the queue (the job starts without its study).**
- The study's budget is computed as characters × measured speed / 4 windows at once, plus one window. The clock starts when the study is
  asked, not when its first call is sent.
- On a one-at-a-time server, behind a structure part, it spent about 85 s of its 151 s waiting, then stopped having read nothing.
- Direction to evaluate: start the budget when the call is sent, and size it by the concurrency the server actually allows.

## 4. Other open items

- **Decision pending:** estimate the AI-review job time from the reading's requirement count and measured time per requirement; show no
  minutes until 3 runs exist. This changes the "estimates lean high" design rule.
- **High severity, very small fix, not done:** the production ingestion image includes onnxruntime with its telemetry on; inside a
  controlled-data enclave it will try to reach Microsoft's telemetry endpoint. One environment variable in the Helm chart fixes it.
- Intermittent `.doc` conversion failure in one test harness (not reproduced outside it; the converter discards LibreOffice's errors).
- Sticky bottom bar at 375 px covers part of the page while reading.
- A new model server starts at one call at a time, so a fresh production deployment is slower for its first few calls than before.

## 5. Next: simplify the new-job wizard

The owner has already investigated a simplification with ChatGPT. Current state, for that discussion:
- Two steps: Upload document, then Check and start.
- The second step holds:
  - the file card;
  - the reading list (study + structure reading, one bar);
  - mode choice (Standard / With AI review) with model picker;
  - destination (team project, area path, parent);
  - more options;
  - a "This run" summary and the "What it will build" tree;
  - a sticky Start bar.
- Start waits for the readings; the AI summary is optional and never blocks.

Questions for the reviewer:
1. Should fixing A and B come before the wizard simplification, or be planned together with it, since both change what the second step
   waits for?
2. Which parts of the second step does the simplification remove, merge or move?
