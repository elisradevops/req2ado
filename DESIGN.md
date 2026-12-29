# req2ado — Design Language

**Status: normative.** This file is the single source of truth for the visual
system. `frontend/src/index.css`'s `@theme` block is its machine-readable
projection. Where the two disagree, §1.8 names the disagreement explicitly —
an unrecorded divergence is a bug, not a style choice.

Two enforcement tests keep this document from drifting into fiction:
`frontend/src/design/palette.test.ts` and `frontend/src/design/tokens.test.ts`.
Both are ratchets: they fail on an *increase* in violations, never on the
existing baseline. See §15.

**This revision** folds in the four-screen design pass (New Job step 1, New Job
step 2, the running-job screen, the work-item detail panel + chat) and promotes
its hover/lift behaviour to an app-level interaction system (§6). It supersedes
the previous DESIGN.md wholesale. Sections were renumbered; do not cite section
numbers from the old revision.

Still superseded, still deleted, do not restore from `git log`:
`CLAUDE-DESIGN.md` (a tool-brief), the pre-rewrite Stitch `DESIGN.md` (its
screen inventory lives on in `docs/ui-inventory.md`), and
`docs/design-decisions.md` §"Visual language: Deep Indigo Enterprise" (stale:
MUI 6, a deleted `theme/tokens.ts`, cyan as the interactive accent). The rest of
`docs/design-decisions.md` — app-shell shape, split-view Job Detail, the
two-step wizard, area-path picker rationale, SSE approach — is unaffected and
remains current.

---

## §0 — What this app is, and why that constrains everything below

req2ado is a **traceability ledger** whose terminal action writes irreversibly
into a customer's Azure DevOps server. Three non-negotiables follow directly
from that sentence, and every rule in this document is downstream of them.

1. **Identifiers are set in mono, always.** A clause number, an ADO work-item
   ID, an area path, a job UUID, a model name — anything a human or a script
   might copy-paste and expect to match exactly — is `font-mono`. Prose is never
   mono; identifiers are never proportional.
2. **Exactly one colour means "this cannot be undone."** Signal-yellow
   (`--color-signal`). It appears nowhere else. If it appeared elsewhere, a user
   would habituate to it and stop reading it as a warning.
3. **No visual state may be ambiguous between "proposed" and "written."** A diff
   row, a lifecycle step, a status chip — each must be unambiguously readable as
   either a draft the system is proposing or a fact that now exists in ADO. This
   is the single most important thing the design protects, because the cost of
   confusing the two is a customer's production work-item tracker.

Every screen in §11 carries an explicit, always-visible restatement of (3). On
the wizard it is the footer line "Nothing reaches Azure DevOps until you approve
the proposed diff." On the running-job screen it is the locked note "Nothing has
been written to Azure DevOps. Writing only starts after you approve the diff."
These are not decorative reassurance — they are the product's core safety claim,
and removing them is a design regression.

### §0.1 — Two settled decisions. Do not re-litigate.

The design pass that produced §11 raised two conflicts with the existing system.
Both are resolved. They are recorded here so a future session finds the
resolution before it finds the temptation.

**Icons: `lucide-react` wins.** The mockup drew its own inline SVG symbol set.
The product already imports `lucide-react` in 29 files and this document has
mandated it as the only icon source since the previous revision. The custom set
is **not** adopted. §10 maps every icon the mockup invented onto a real
`lucide-react` export; use that table, do not hand-author SVG.

**The ETA is never capped. Only its presentation is softened.** See §11.2.3 for
the full rule. The short version: `frontend/src/utils/eta.ts` deliberately
removed its 40-minute upper clamp on 2026-08-05 (`docs/ui-progress-review.md`
§1) because for this product's real target case — 500+ page documents —
underselling wait time is worse than an intimidating honest number. The calmer,
ranged presentation this revision adopts derives its range **from the real,
uncapped estimate**. It must never clamp the underlying value.

> The mockup's own caption copy reads "Scaled from block and figure counts, then
> capped". **The second half of that phrase is wrong.** It is a bug in the
> mockup's prose, not a decision. Do not carry it into the product, the code
> comments, or a future revision of this file. (The *first* half becomes true
> under §11.2.3, which finally gives `figureCount` a real weight — as a fitted
> coefficient over this deployment's own completed runs, not a hand-picked
> constant. It was never true of the shipped code, which reads `blockCount`
> alone.)

**And the number is now measured, not guessed.** The revision that specified a
static `15 + blocks×0.5 + figures×2.0` formula plus a name-parsed model
multiplier is **reversed** — it predicted 434–564 minutes for a document that
really completed in ~90. §11.2.3 replaces it with a least-squares fit over real
completed-job durations, which requires persisting document size on the `Job`
row. That is a schema change, not a frontend tweak. Read §11.2.3 in full before
touching anything about the ETA.

---

## §1 — Token layer (normative)

**A value not in this section does not exist.** No component may introduce a
hex, a pixel size, a radius, a shadow, or a duration outside it.

### §1.1 — Colour

```css
@theme {
  /* 0. DELETIONS — make the system enforceable, not aspirational. */
  --color-*: initial;   /* deletes red-500, slate-200, etc. (~280 utilities) */

  /* 1. PRIMITIVES (restored after --color-*: initial) */
  --color-white: #ffffff;
  --color-transparent: transparent;
  --color-current: currentColor;
  --color-inherit: inherit;

  /* 2. SURFACES — four levels, no more. Depth beyond this is hairlines,
   *    never a fifth surface tone. */
  --color-canvas: #f1f4fa;          /* page background, behind everything */
  --color-surface: #ffffff;         /* cards, dialogs, popovers, inputs */
  --color-surface-alt: #f6f8fc;     /* recessed-inside-a-card / row hover */
  --color-surface-sunken: #eaeff7;  /* table headers, code blocks, track fills */
  --color-scrim: rgba(11, 18, 32, 0.45); /* dialog overlay */

  /* 3. HAIRLINES & CONTROL BOUNDARIES */
  --color-hairline: #dde4ee;         /* decorative dividers — exempt from 3:1 */
  --color-hairline-strong: #c9d2e2;  /* emphasised dividers, table rules */
  --color-field-border: #8494ab;     /* every input/select/checkbox border — 3.09:1 */

  /* 4. INK */
  --color-ink-1: #0b1220;            /* 14.2:1 on white — headings, primary text */
  --color-ink-2: #334155;            /* 10.4:1 — body, secondary */
  --color-ink-3: #5b6a80;            /*  5.49:1 on surface, 5.00:1 on canvas */
  --color-ink-on-dark: #e6eaf5;      /* text on rail / tooltip / toast / log */
  --color-ink-on-dark-dim: #c6d0e8;  /* secondary text on dark surfaces */

  /* 5. ACTION — primary affirmative action. Ink-black.
   *    Hover LIGHTENS: an ink-black button cannot meaningfully darken. */
  --color-action: #0b1220;
  --color-action-hover: #1b2438;
  --color-action-active: #05090f;
  --color-action-ink: #ffffff;       /* 14.2:1 */

  /* 6. ACCENT — indigo. The ONE interactive/selected colour. */
  --color-accent: #4f46e5;           /* 6.31:1 on white, 5.74:1 on canvas */
  --color-accent-hover: #4338ca;
  --color-accent-active: #3730a3;
  --color-accent-soft: #eef2ff;      /* selected-row / selected-card fill */
  --color-accent-soft-border: #c7d2fe;
  --color-accent-ink: #3730a3;       /* 8.85:1 on accent-soft */
  --color-accent-on-dark: #a5b4fc;   /* 8.4:1 on rail-900 */

  /* 7. FOCUS — aliases, so "focus ring colour" is one token, not a choice. */
  --color-focus: #4f46e5;
  --color-focus-on-dark: #a5b4fc;

  /* 8. RAIL — the app shell's nav rail. Nothing else. See §2. */
  --color-rail-900: #0f1b3d;
  --color-rail-hover: #17306b;
  --color-rail-active: #1b458f;
  --color-rail-indicator: #3b60c0;

  /* 9. SIGNAL — irreversible / confirm-to-ADO ONLY. Never a focus ring
   *    (#fde134 on white measures 1.31:1, failing WCAG 2.2 SC 1.4.11's 3:1
   *    floor). Never a stat-tile accent, never a status chip, never a toast. */
  --color-signal: #fde134;
  --color-signal-hover: #ffe95c;
  --color-signal-border: #e3c821;
  --color-signal-deep: #7a5c00;      /* 4.74:1 on signal */
  --color-signal-ink: #0b1220;       /* 14.2:1 on signal — CTA label */

  /* 10. SEMANTIC STATUS — fill / soft / border / ink quad per severity, so an
   *     Alert, a chip, and a toast at the same severity are provably the same
   *     colour. */
  --color-ok: #15803d;
  --color-ok-soft: #ecf7f0;
  --color-ok-border: #b7e0c3;
  --color-ok-ink: #15603a;

  --color-danger: #d1434b;
  --color-danger-hover: #b8323a;
  --color-danger-soft: #fbe9ea;
  --color-danger-border: #efc4c7;
  --color-danger-ink: #8a2229;

  --color-warning: #b45309;
  --color-warning-soft: #fdf6ec;
  --color-warning-border: #eed8b4;
  --color-warning-ink: #7a4f0b;

  --color-info: #2563eb;
  --color-info-soft: #eef3fd;
  --color-info-border: #c6d6f3;
  --color-info-ink: #1d4ed8;

  --color-live: #06b6d4;             /* streaming / in-flight ONLY */
  --color-live-soft: #ecfeff;

  /* 10b. JOB STATES — proposed / written / partly written / failed. Aliases of
   *     the status families above (no new hex), each always drawn with its own
   *     icon and words (§2, §13). Not ADO's work-item states (`state-*`). */
  --color-job-proposed: var(--color-info-ink);      /* + -soft, -border */
  --color-job-written: var(--color-ok-ink);         /* + -soft, -border */
  --color-job-partial: var(--color-warning-ink);    /* + -soft, -border */
  --color-job-failed: var(--color-danger-ink);      /* + -soft, -border */

  /* 11. DATA PALETTES — real ADO values, fallback only; the app fetches them
   *     live per project. Allowlisted for raw hex in exactly four files. */
  --color-wt-epic: #ff7b00;
  --color-wt-feature: #773b93;
  --color-wt-requirement: #009ccc;
  --color-state-new: #b2b2b2;
  --color-state-proposed: #b2b2b2;
  --color-state-active: #007acc;
  --color-state-resolved: #ff9d00;
  --color-state-closed: #339933;
  --color-state-removed: #7f7f7f;
```

### §1.2 — Type families

```css
  --font-display: 'IBM Plex Sans', 'Inter Variable', -apple-system, 'Segoe UI', sans-serif;
  --font-sans:    'IBM Plex Sans', 'Inter Variable', -apple-system, 'Segoe UI', sans-serif;
  --font-mono:    'IBM Plex Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
```

**Built — see §18.** The migration to one Plex family closes the seam between a
mono identifier and its proportional label: in a ledger UI those two sit
adjacent constantly (`§3.2.1` next to *Target acquisition time*, `WI-8842` next
to *Acquisition timing test*), and three unrelated families make that seam
visible. IBM Plex Sans and IBM Plex Mono share metrics and drawing, so the
identifier reads as the same voice as the sentence around it.

### §1.3 — Type scale

Nine rungs, numeric, closed set. `text-[Npx]` does not exist. `xs`/`sm`/`base`
keep Tailwind's exact px so existing call sites need no edit — only their
line-heights are pinned to integers.

```css
  --text-micro: 10px;   --text-micro--line-height: 14px;
  --text-micro--letter-spacing: 0.06em;  --text-micro--font-weight: 600;
       /* eyebrow labels, stat-tile captions, section eyebrows */

  --text-meta: 11px;    --text-meta--line-height: 15px;
  --text-meta--letter-spacing: 0.04em;
       /* field labels, badge text, mono ids in rows, the run meta line */

  --text-xs: 12px;      --text-xs--line-height: 16px;
       /* helper text, chips, dense table cells, map-row section titles */

  --text-sm: 14px;      --text-sm--line-height: 20px;
       /* DEFAULT UI TEXT — buttons, rows, labels */

  --text-base: 16px;    --text-base--line-height: 24px;
       /* prose only: Markdown body, the ADO-preview body, Wiki, Help */

  --text-title: 17px;   --text-title--line-height: 24px;
  --text-title--letter-spacing: -0.01em;  --text-title--font-weight: 600;
       /* dialog titles, card section headers, the run phase headline */

  --text-display: 22px; --text-display--line-height: 28px;
  --text-display--letter-spacing: -0.022em;  --text-display--font-weight: 700;
       /* PageHeader — the only page-level title */

  --text-metric: 24px;  --text-metric--line-height: 28px;
  --text-metric--letter-spacing: -0.02em;  --text-metric--font-weight: 600;
       /* StatTile / QualityGauge / ETA numerals only */

  --text-read: 15px;    --text-read--line-height: 24px;
       /* READING PROSE (added 2026-11-13) — requirement text in the item dialog, source excerpts, summaries.
          1.6 leading (WCAG 1.4.8). Lines capped at 68ch, never justified. Not for the tree or tables. */
```

### §1.4 — Spacing

**Decision: adopt Tailwind v4's dynamic scale explicitly. No named spacing
tokens.**

```css
  --spacing: 0.25rem;               /* 4px base; n and n.5 both legal */
```

Named tokens (`--spacing-cozy`, `--spacing-tight`) would create a *second*
vocabulary alongside the numeric one Tailwind cannot suppress — exactly the
drift this document exists to prevent. There is no arbitrary-spacing debt to
migrate: `(p|m|gap|space)[trblxy]?-\[[0-9.]+px\]` returns zero hits across
`frontend/src/**/*.tsx`.

**Permitted rungs:** `0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 8, 10, 12, 16`
(0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 24, 32, 40, 48, 64 px).

**Banned:** `p-7`, `p-9`, `p-11`, `p-13`, `p-14`, any `n.5` above `4.5`, and
every `p-[Npx]`. Above 16px the jumps are perceptual, not incremental — in a
dense tabular app, `p-7` vs `p-8` is noise a reviewer cannot adjudicate.

One named exception, so it does not read as an oversight: `ui/EmptyState.tsx`'s
`py-11` — an empty state is deliberately the least dense surface in the app.
Migrate to `py-12` in the next pass that touches that file.

### §1.5 — Radius

```css
  --radius-sm: 6px;      /* buttons, inputs, chips-that-are-not-pills, menu items */
  --radius-md: 10px;     /* cards, tiles, dialogs, popovers, alerts */
  --radius-lg: 16px;     /* full-bleed panels, the dropzone, hero surfaces */
  /* rounded-full stays a static Tailwind value, not a theme key — pills, dots,
     avatars, and progress-track caps only. */
```

Exactly four radius values exist app-wide: `sm`, `md`, `lg`, `full`. **Bare
`rounded` and `rounded-[Npx]` are banned** — bare `rounded` silently resolves to
Tailwind's deprecated 4px fallback, a fifth radius nobody chose.
`tokens.test.ts` enforces this.

### §1.6 — Elevation

```css
  --shadow-sm:      0px 1px 2px rgba(15, 27, 61, 0.05);
  --shadow-card:    0px 1px 2px rgba(15, 27, 61, 0.05),
                    0px 8px 20px rgba(15, 27, 61, 0.055);
  --shadow-raised:  0px 2px 4px rgba(15, 27, 61, 0.07),
                    0px 12px 26px rgba(15, 27, 61, 0.09);
  --shadow-popover: 0px 2px 4px rgba(15, 27, 61, 0.07),
                    0px 16px 34px rgba(15, 27, 61, 0.10);
  --shadow-dialog:  0px 24px 64px rgba(11, 18, 32, 0.32);
  --shadow-dock:    0px -2px 6px rgba(15, 27, 61, 0.06),
                    0px 12px 28px rgba(15, 27, 61, 0.14);
  --shadow-cta:           0px 1px 0px rgba(122, 92, 0, 0.22);
  --shadow-cta-attention: 0px 2px 8px rgba(200, 164, 0, 0.34),
                          0px 0px 0px 4px rgba(253, 225, 52, 0.28);
```

Eight values, seven tiers of meaning. §9 states what each one *means*; a tier may
only be used for its stated meaning, never borrowed because it looks about
right.

### §1.7 — Duration & easing

```css
  --duration-micro: 50ms;        /* high-frequency hover: row tint */
  --duration-instant: 90ms;      /* colour-only tint, and a button press */
  --duration-fast: 140ms;        /* default: frequent entrances (route, step, table), .liftable */
  --duration-base: 190ms;        /* entrance: dialog, popover */
  --duration-exit: 120ms;        /* ALL exits. Exits are always faster. */
  --duration-medium: 240ms;      /* panels, a rare arrival (a finished result), the stepper sweep */
  --duration-slow: 320ms;        /* layout: rail collapse, height, tab travel */
  --duration-progress: 400ms;    /* determinate progress fill, ease-out */
  --duration-spin: 1000ms;       /* one turn of a spinner icon */
  --duration-typedot: 1100ms;    /* chat typing dots */
  --duration-ambient: 1500ms;    /* skeleton shimmer, indeterminate loop */
  --duration-breathe: 2600ms;    /* confirm-CTA attention cycle */

  /* Motion by intent: aliases on the rungs above, no new values (§8.3). */
  --motion-feedback: var(--duration-instant);   /* a chip changing state */
  --motion-reveal: var(--duration-base);        /* a disclosure opening */
  --motion-milestone: var(--duration-medium);   /* a phase advancing */

  --ease-out:     cubic-bezier(0.22, 0.61, 0.36, 1);   /* entrances, presses */
  --ease-in:      cubic-bezier(0.4, 0, 1, 1);          /* exits */
  --ease-in-out:  cubic-bezier(0.4, 0, 0.2, 1);        /* layout, bidirectional */
  --ease-linear:  linear;                              /* ambient loops only */
}
```

**Never inline a `cubic-bezier(...)` or a bare `Nms`** in `duration-[…]` or
`animate-[name_Nms_…]`. Always reference the token.

### §1.8 — Reality check: where this document leads the code

This table is the honest diff between §1 and `frontend/src/index.css` as it
stands. Every row is a prescription the code has not caught up to yet. **Do not
silently delete a row — close it by changing the code, then move it to §18.**

| # | This document prescribes | `index.css` currently has | Impact |
|---|---|---|---|
| B | `--text-*: initial`, `--radius-*: initial`, `--shadow-*: initial`, `--duration-*: initial`, `--ease-*: initial` in `@theme` | only `--color-*: initial` is present | The colour scale is mechanically deleted; the other scales are not. Today they are enforced by `tokens.test.ts`'s regex ratchet instead of by the cascade. Adding the `initial` lines would make `text-3xl`, `rounded-2xl`, `duration-500` compile-time impossible rather than test-time detectable. |

Rows A (Plex) and C (`.liftable`) were closed in code earlier and are recorded in §18; their stale rows were removed here. Nothing else in §1 diverges. Every colour, spacing, radius, shadow, duration and
easing value above matches `index.css` exactly.

---

## §2 — Colour role table

| Role | Token(s) | Permitted surfaces | Forbidden |
|---|---|---|---|
| Page background | `canvas` | Body, behind all content | Inside a card |
| Card / dialog / input surface | `surface` | Cards, dialogs, popovers, inputs, table cells | Page background |
| Recessed inside a card | `surface-alt` | Row hover, sub-panels inside a card | Standalone page sections |
| Deepest recess | `surface-sunken` | Table headers, code blocks, progress tracks, quality-bar tracks | Any clickable element's rest state |
| Primary action | `action`, `action-hover`, `action-active` | The one affirmative CTA per view (Start job, Save, Configure) | Two `action`-coloured buttons competing in one view |
| Interactive / selected | `accent` family | Focus rings, selected rows/cards, active nav, links, checked inputs, the `.hoverable-row` rail, progress fills, stat-tile icons | Anything not currently interactive-or-chosen |
| Irreversible-write CTA | `signal` family | **Exactly one class of element**: the confirm-to-ADO CTA and its acknowledgement affordance | Focus rings, stat tiles, status chips, toasts, lifecycle steps, any other button |
| Brand panel (sign-in page) | `brand-blue`, `brand-yellow` | **Exactly one surface**: the non-interactive brand panel of `pages/Login.tsx`. Brand blue is its background; brand yellow is its mark tile and accent bar. | Any control, chip, status, link, focus ring or any other page. `brand-yellow` is **not** `signal` and never means "irreversible write" (§16.7); `brand-*` and `rail-*` (§16.8) are separate scopes. `design/brandTokens.test.ts` fails if any other file uses them. |
| Nav rail | `rail-*` | `components/AppShell.tsx`'s `<nav>` and its children — **and nothing else** | Buttons, inputs, selected table rows, progress bars — anywhere else |
| Dark status strip | `ink-1` as a background | **Exactly one element**: `components/NarrationTicker.tsx`'s bar (§11.3) | Any other dark surface; `ink-1` stays a text token everywhere else |
| Streaming / in-flight | `live` | A chip or icon **only while a stream is actually open** | A terminal status; anything static |
| Success | `ok` family | Completed steps, positive deltas, succeeded status, the BASELINE marker on the ETA band | Ambient decoration |
| Destructive / error | `danger` family | Failed status, delete actions, validation errors, the Stop control while streaming | Anything reversible-and-safe |
| Destructive option beside the main action (Reject) | `Button` `dangerGhost`: `danger-ink` text, no border, no fill; `danger-soft` on hover | A destructive choice that sits among other options, next to the yellow Write | A red outline or a filled red beside the yellow control: two loud colours competing |
| Required destructive confirm | `Button` `dangerSolid`: white on `danger`, `danger-hover` on hover | The confirm button of a `ConfirmDialog` `destructive` (Reject job, Delete, Cancel run) | Anywhere outside a confirm dialog |
| Guided secondary action | `Button` `outlineAccent`: `accent-ink` text, `accent` border, `accent-soft` on hover | The one way into the work on a page that already has its yellow commit (Review in risk order) | A second one on the same view; a commit action |
| Blocked primary action | `Button` `outline`: `action` text, `field-border` border | The write bar's **Fix N items** while something blocks the write (it goes to the blocker; it does not write) | The black `primary` or the yellow `cta` (neither means "go and fix") |
| Filter chip | Rest: `surface`, `hairline-strong` border, `ink-2` text. Selected: `accent-soft`, `accent-soft-border`, `accent-ink`, plus a check mark. The icon alone carries severity (`danger`, `warning`, `ok`, `ink-3`) | The review group chips (Fix before writing, Check, Clean, Structure) | A tinted fill by severity at rest; colour as the only sign of "selected" (WCAG 1.4.1) |
| Caution | `warning` family | Risk flags, quality categories below the passing band, non-blocking parse notes | Errors (use danger) |
| Informational | `info` family | Neutral system messages, the file-type badge, the ETA scope chip | Success or caution |
| ADO type/state colours | `wt-*`, `state-*` | Badges that mirror real ADO metadata | Anything not sourced from ADO data |
| Job state: proposed | `job-proposed` (+ `-soft`, `-border`); alias of `info` | A job in review: `StatusChip` "Diff ready" with `CircleDashed`, the job page's destination label "Writes to" | Without its icon and word; for a single item's ADO state |
| Job state: written | `job-written` (+ `-soft`, `-border`); alias of `ok` | A written job: `StatusChip` "Written" with `CircleCheck`, destination "Written to" | Without its icon and word; never `signal` (yellow means the write to come, not the written record) |
| Job state: partly written | `job-partial` (+ `-soft`, `-border`); alias of `warning` | A job in review that wrote some items in an earlier attempt (`createdItemCount > 0`): `StatusChip` "Partly written" with `CircleDotDashed` (job page and Jobs list), destination "Partly written to" | Without its icon and word; never `signal` |
| Job state: failed | `job-failed` (+ `-soft`, `-border`); alias of `danger` | A failed run: `StatusChip` "Failed" with `CircleX` | Without its icon and word |

**The dark-surface exception, corrected.** An earlier revision of this document
claimed the running-job **activity log** sat on `rail-900` as the one permitted
use of `rail-*` outside `AppShell.tsx`. That is not what the code does, and the
activity log it described no longer exists (§11.3). The one real dark surface
outside the nav rail is `components/NarrationTicker.tsx:22` —
`bg-ink-1 text-white`, the status strip welded to the bottom of the lifecycle
card.

**Direction chosen: document `bg-ink-1` as the exception; do not migrate
`NarrationTicker` to `rail-900`.** The two candidate fixes are (a) change one
class in `NarrationTicker.tsx` or (b) change one row in this table. Both are
small, but (a) is not actually free: the ticker's own text tokens (`text-white`,
`text-ink-on-dark-dim`) are contrast-measured against whichever ground they sit
on, so the migration would also require re-measuring and re-landing two §3 rows,
and `rail-*` is semantically "the navigation chrome" — a status strip inside the
content column is not navigation. `ink-1` (`#0b1220`) is already the app's
darkest ink and is *darker* than `rail-900` (`#0f1b3d`), so every existing
on-dark contrast pair only improves against it. Documenting reality costs zero
real-code churn and loses nothing, so that is the direction this revision takes.

The intent the old paragraph carried is still correct and still binding:
**surfaces of different kinds do not share a skin.** The narration ticker is
dark because it is live machine status; the cards below it (`FigureDescriptions`,
`SectionResults`, `CollapsibleWarnings`) stay on `surface` because they are
content. Adding a *third* dark surface requires an §17 change.

---

## §3 — Contrast ledger

Floors, WCAG 2.2:

- **Body text:** 4.5:1 against both `surface` and `canvas` (SC 1.4.3).
- **Focus rings, input/control borders, state-bearing icons:** 3:1 (SC 1.4.11).
- **Accent fill vs. either light surface:** 3:1.

Measured pairs in use. Any new colour pairing added under §17 must add a row
here with its computed ratio **before merge**.

| Pair | Ratio | Passes |
|---|---|---|
| `ink-1` / white | 14.2:1 | yes |
| white / `brand-blue` | 8.67:1 | yes (sign-in brand panel text) |
| white at 80% / `brand-blue` | 6.20:1 | yes (the panel's secondary line) |
| `brand-blue` / `brand-yellow` | 6.60:1 | yes (the mark tile; the yellow accent bar on blue is the same pair) |
| `ink-2` / white | 10.4:1 | yes |
| `ink-3` / `surface` | 5.49:1 | yes |
| `ink-3` / `canvas` | 5.00:1 | yes — retuned from `#64748b`, which was 4.33:1 on canvas, a real SC 1.4.3 failure on the app's own page background. Fixed with zero call-site churn since every use was already `text-ink-3`. |
| `accent` / white | 6.31:1 | yes |
| `accent` / `canvas` | 5.74:1 | yes |
| `accent-ink` / `accent-soft` | 8.85:1 | yes |
| `field-border` / white | 3.09:1 | yes — replaces `hairline-strong` at 1.52:1, a real SC 1.4.11 failure as an input border. |
| `signal-deep` / `signal` | 4.74:1 | yes |
| `signal-ink` / `signal` | 14.2:1 | yes |
| `accent-on-dark` / `rail-900` | 8.4:1 | yes |
| `focus` (`accent`) / white | 6.31:1 | yes — replaces the old `signal` focus ring at 1.31:1, a real SC 1.4.11 failure. |
| `ink-on-dark` / `rail-900` | 13.1:1 | yes — on-dark body text in the nav rail. |
| `ink-on-dark-dim` / `rail-900` | 9.9:1 | yes — on-dark secondary text in the nav rail. |
| `white` / `ink-1` | 18.4:1 | yes — `NarrationTicker`'s sentence (§2 dark-surface exception). |
| `ink-on-dark-dim` / `ink-1` | 11.6:1 | yes — `NarrationTicker`'s elapsed timer. `ink-1` is darker than `rail-900`, so every on-dark pair measured above `rail-900` also passes here. |
| `job-proposed` / `job-proposed-soft` (`info-ink` / `info-soft`) | 6.02:1 | yes — the "Diff ready" chip's word and icon (icon floor 3:1). On `surface-alt` (destination bar): 6.30:1. |
| `job-written` / `job-written-soft` (`ok-ink` / `ok-soft`) | 6.92:1 | yes — the "Written" chip's word and icon. On `surface-alt`: 7.14:1. |
| `job-partial` / `job-partial-soft` (`warning-ink` / `warning-soft`) | 6.63:1 | yes — the "Partly written" chip's word and icon. On `surface-alt`: 6.69:1. |
| `job-failed` / `job-failed-soft` (`danger-ink` / `danger-soft`) | 7.66:1 | yes — the "Failed" chip's word and icon. |
| white / `danger` | 4.55:1 | yes — the label of `dangerSolid` (the destructive confirm). On `danger-hover`: 5.91:1. |
| `danger-ink` / `surface` | 8.97:1 | yes — `dangerGhost` (Reject). On `canvas`: 8.14:1; on its `danger-soft` hover: 7.66:1. |
| `accent-ink` / `surface` | 9.93:1 | yes — `outlineAccent`'s label; its `accent` border on `surface` is 6.29:1. |
| `accent-ink` / `accent-soft` | 8.88:1 | yes — a selected filter chip's word. |
| `danger` / `warning` / `ok` / `ink-3` icon on `surface` | 4.55 / 5.02 / 5.02 / 5.50:1 | yes — the filter chips' severity icons (floor 3:1). |

`--color-hairline` is exempt from the 3:1 floor: it is a decorative divider, not
a control boundary. The moment a hairline is load-bearing — an input edge, a
focus indicator — it must be `--color-field-border` instead.

---

## §4 — Typography rules

- Sentence case everywhere, including labels. No ALL-CAPS copy. Capitals are for
  enum values the API returns (`BASELINE`, `SURVEY`) and identifiers, so a label
  never reads in the same voice as the data under it. Section and field labels
  (`LABEL_MICRO`, `FieldShell`, table headers, stat-tile labels) are
  `text-meta font-semibold` in `text-ink-3` (`text-ink-2` for a form field's
  label): size and weight carry the hierarchy, not case or tracking.
- **Size tokens through `cn`.** `lib/cn.ts` teaches tailwind-merge the custom
  size rungs (`text-micro`, `text-meta`, `text-title`, `text-display`,
  `text-metric`). Without it a later `text-ink-3` or `text-ok` silently deleted
  the size (a stat tile's label rendered 16px, a toned value shrank). Add a new
  size rung to that list too.
- `text-display` is reserved for `PageHeader` — one per page.
- `text-title` is the only size for dialog titles, card section headers, and the
  running-job phase headline. Do not reach for `text-display` inside a dialog.
- `text-metric` is for numerals only: `StatTile` values, the `QualityGauge`
  score, the ETA range. Never for a word.
- **Mono-identifier rule.** Any ADO work-item ID, job UUID, area or iteration
  path, clause number, model name, block index, or field name renders
  `font-mono`.
- **Tabular-numerals rule.** Any number that changes in place — elapsed timers,
  live counters, block/section/figure counts, percentages, quality scores —
  renders `tabular-nums` so digit width does not jitter as it updates.
- **Long hierarchical identifiers** (area paths, iteration paths, clause paths)
  render `font-mono text-meta` with `truncate` and a `Tooltip` carrying the full
  value. Never a condensed face; never smaller than `text-meta`.
- **Dates, times and durations (one formatter, `utils/formatDateTime.ts`).**
  Absolute: `12 Nov 2026, 17:55` (24-hour, `--` when missing). Elapsed clocks:
  `m:ss`, or `h:mm:ss` past an hour. Prose durations: `1 h 3 min`. Relative time
  ("5 min ago") only in lists, with the absolute value as the tooltip. Only
  identifiers are mono, so dates and relative times are not.
- Prose columns cap at roughly 62–66 characters. The ADO-preview body (§11.4)
  and the ETA rationale line both hold to this; a requirement description set
  full-bleed across the detail dialog's `max-w-[1180px]` is unreadable. This is
  why the dialog's chat pane is a fixed `w-[400px]` rather than a fraction —
  see §11.4.

---

## §5 — Layout, density, and category geometry

- **Page frame:** `main` content area `p-5` (`p-3` below `md`). App header is a
  fixed 52px bar. Nav rail is 220px expanded / 64px collapsed with
  `transition-[width] duration-slow`.
- **Below `md` (768px) the rail is an off-canvas drawer**, closed on load. A
  header button opens it (always with full labels), a backdrop button, `Esc` or
  following a link closes it, and the closed drawer is `invisible` so its links
  leave the tab order. While it is open the page behind it is `inert`, focus moves
  into it and returns to the header button on close, and widening past `md`
  closes it. Each connection shows its status in words (screen readers always,
  sighted users below `md`, where there is no hover tooltip). The in-rail collapse button is desktop-only. The three
  connection dots sit in one labelled **Connections** group; that group, with
  its visible heading and slightly tighter spacing, is the one change that also
  shows at `md` and up.
- **A page's actions come in three tiers, not N equal buttons** (job page: up
  to six actions by state). One primary (`cta`: "Write to Azure DevOps") with its
  counterpart decision beside it, before it (Reject, or Cancel run while running): text,
  icon and colour. Everything else is an **icon button** (`ui/IconButton`): the
  label is its accessible name and tooltip, 32px at desktop widths and 44px below
  `md`. The destructive one (Delete) is last in the tools. The DOM order is the
  visual order at every width, so keyboard and screen-reader order match what is
  seen. All stay visible; below `md` the tools sit on their own row, each with a
  short visible label beside its icon (there is no hover to show the tooltip).
  - **Where the decisions sit (W3, built 2026-11-13).** While a job is in review
    (`diff_ready`) its decisions are in the **write bar** (`components/WriteBar.tsx`):
    a bar sticky at the bottom of the review view that comes **after the tree** in
    DOM and tab order, so the order is tools (header), then the review, then the
    decisions. It carries the blocker count in text ("N items to fix before writing",
    `id="write-blocked-reason"`, the Write button's `aria-describedby`), Reject, then
    Write, the one signal-yellow control and the only "Write to Azure DevOps" button
    in the DOM, `softDisabled` while blocked; pressing it then takes the reviewer to
    the first blocker (§11.3.6). Below `md` it is a bottom bar: the count on its own
    line, then Reject and a full-width Write, each 44px tall. The "Skip to proposed
    items" link stays first in the page. A running job keeps its one decision,
    Cancel run, in the header before the tools; every other status has no decisions
    and no write bar. Category (§7): a Surface (`surface`, full `hairline-strong` border, `radius-md`,
    `shadow-dock`) that floats at the bottom of the scroll area, inset from the card above it
    (`mx-2`, `md:mx-4`; on a phone the page gutter does it) so it shares no edge with it, resting
    one page padding above the bottom edge (`sticky bottom-0`; `main` keeps its padding) and
    holding Actions at their own geometry. The left zone says what the write is made of:
    "N included · M left out" and "to <area path>", then the blocker count and, when Azure DevOps
    is not set up, the reason Write is unavailable, as text. (It was a flat footer, white on white
    and the width of the tree card, and read as that card's footer; tinting it did not help; §18.)
- **Long grouped lists fold below `md`.** The Integrity warnings card starts as
  its three group headings with counts (the red "Fix before confirming" count
  still shows), each opening its rows. The "N warnings need your attention before
  you approve" line is the first line of this card at every width (there is no
  separate banner or jump button, so the message is said once). At
  `md` and up every group starts open as before.
- **The diff tree also takes the two-line row when the *tree* is narrower than 800px** (the details pane can leave it 696px on a 1280px screen), measured on the tree itself, not the viewport; an unmeasured width is never narrow. At 696px the one-line row cut a Customer ID to "P…"; 856px fits it. Row height stays uniform, so virtualization is unchanged.
- **Dense lists become two-line rows below `md`** (diff tree: 64px rows, grip,
  Index, Flags and Status columns dropped; the details dialog still carries them).
  Line 1 is the type glyph and the title. Line 2 starts at the *title's* left edge
  (supporting text aligns with what it supports) and reads in order of what must
  never be lost: what the row will do first (wrapping hides the *last* chips), then the
  red "same tier" hazard text, then the rest. The needs-review triangle sits at the end
  of line 1, the same right edge on every row. (At `md` and up the Flags column draws
  two different signals with two glyphs: a flag for "needs review", a triangle with a
  count for quality issues; each has its own accessible name.) Rules behind it:
  - *Quiet by default.* The routine case is plain muted text ("New", "Links to
    WI-n"), not a filled pill; only exceptions get colour. A real link to a reused item stays an
    accent-coloured, underlined link; a near-duplicate's link stays muted (still underlined). "Near-duplicate of" shortens to "Dup of"
    on the phone (the full wording is the title and accessible name).
  - *Promote by tint.* A row that needs a decision gets a whole-row tint: amber
    for needs-review (quality issues, low grounding/quality/confidence), red for
    the same-tier hazard. The tint is never the only cue: it comes with the
    triangle glyph and its accessible name. The row's left edge is left to the
    hover/selected rail, and the selected fill wins over the tint.
  - *Never half-clipped.* Line 2 wraps whole chips; anything that does not fit
    drops out of sight whole and is in the details dialog. Status is placed so it
    always fits.
  - *Sized in rem.* The two-line row is 4rem, not 64px, so it grows with the
  reader's text-size setting instead of clipping.
- **At `md` and up the title keeps its room (R7, built 2026-11-13).** The desktop
  row is one 40px line; what follows the title used to squeeze it ("Operat…")
  while the Status cell of a New item sat empty. Now: (1) a new item's criteria
  chip ("criteria to review" / "criteria accepted"; neutral until accepted,
  since drafted text is not a warning) sits in the **Status** track,
  which is otherwise empty for a New item; the track is measured from this job's
  rows (action labels and criteria labels), never a global reserve, and holds one
  mark per row (a matched new item keeps its chip on the title line, since Status
  already says "New, matched WI-n"). (2) The title has a minimum,
  `min(12rem, 50%)` of its cell, so it scales with text size and never paints past
  a narrow cell. (3) Everything else after the title (the "Nested" hazard, the
  focused warning's reason chip, the excluded-ancestor eye, the lock, the customer
  id, in that order) sits in one group that wraps whole marks onto a second line
  that is cut away, bounded in rem (`max-h-6`), the same *never half-clipped* rule
  as the phone row: a mark that does not fit drops out of sight whole and is in the
  details dialog. Flags keep their 100px track.
- *Targets.* The matched-item link has a 24px-tall hit area. The details button is 44px (info glyph, not the external-link glyph
    that desktop uses), indent guides cap at three levels.
- **Card nesting cap:** a `Card` may never contain another `Card`. Depth beyond
  one level is carried by hairlines and `surface-alt`, never by stacked shadows.
- **Panes own their height.** A step, panel, or screen that is given the
  viewport must have at least one child that *wants* vertical space and grows to
  fill it (`flex:1; min-height:0`). A short stack floating in a tall column is
  the failure mode §11.1 exists to fix; capping the width only moves the void
  around.

A new component picks a **category** from §7, not a look. Concrete geometry per
category:

| Category | Geometry |
|---|---|
| Action | height `h-9` default / `h-8` compact / `h-10` CTA. Icon `h-4`. Radius `sm`. |
| Surface | radius `md`. `p-4` default card body, `p-5` page-level panel. |
| Input | height `h-9`. Radius `sm`. Leading/trailing icon `h-4`. |
| Navigation | rail item `h-10`. Tab trigger `h-9`. Stepper node 28px (`h-7 w-7`). |
| Chip / Badge | height `h-5` (`text-xs`) / `h-6` (`text-sm`). Radius `full`. |
| Row | `h-11` default table row / `h-9` dense-view row / `h-8` log line. |
| Overlay | Dialog / Popover / DropdownMenu / Tooltip: radius `md`; Dialog may use `lg` for full-bleed variants. Elevation per §9. |
| Feedback | Alert / Toast: radius `md`. Left accent bar 4px in the severity's fill colour. |

---

- **Geometry as shipped, and the hard floor.** Default `Button` is 34px tall and
  `sm` is the compact size; `IconButton` is 32px (44px below `md`). Whatever the
  size, no interactive target is under 24x24px (WCAG 2.5.8): smaller glyphs get a
  hit-area expander. Between page regions there is one gap. A prose column has
  one cap token, not two.

## §6 — The interaction system (`.liftable` / `.hoverable-row`)

**This is the app-level answer to "I do not see any row effects."** Hover
feedback is a system decision, not a per-component one. Exactly two classes
exist. Every repeated interactive surface in the product uses one of them, and
**nothing invents its own hover.**

The split is not stylistic, it is structural:

- **`.liftable` — elevation.** Answers *"this whole thing is one target."* Used
  on things with no neighbours to align against: mode cards, stat tiles, the
  dropzone, file-type affordances, chat suggestion buttons, the Add-child
  button.
- **`.hoverable-row` — fill plus a 2px accent rail.** Answers *"this is one of
  many, and it can also be selected."* Used on things in a list: document-map
  rows, parse-note rows, ADO path segments, `SectionStepList` rows, figure rows,
  quality-category rows, fact rows, diff-tree nodes. **Not** on
  `JobLifecycleSteps` — that is a horizontal `Stepper`, not a row list (§7).

A row cannot lift without shoving its neighbours, and a card has no neighbours
to align a rail against. Both read selection through the same accent, so
selection looks like one idea across the whole app.

### §6.1 — The CSS. Paste as-is.

Append to `frontend/src/index.css` after the `@theme` block. These values are
tuned; do not re-derive them.

```css
@layer components {
  .liftable {
    transition:
      transform    var(--duration-fast) var(--ease-out),
      box-shadow   var(--duration-fast) var(--ease-out),
      border-color var(--duration-fast) var(--ease-out);
  }
  .liftable:hover {
    transform: translateY(-2px);
    box-shadow: var(--shadow-raised);
    border-color: var(--color-hairline-strong);
  }
  .liftable:active {
    transform: translateY(0);
    box-shadow: var(--shadow-sm);
    transition-duration: var(--duration-instant);
  }
  .liftable:focus-visible {
    transform: translateY(-2px);
    box-shadow: var(--shadow-raised);
  }
  .liftable[aria-pressed='true'],
  .liftable[aria-checked='true'],
  .liftable[aria-selected='true'] {
    border-color: var(--color-accent);
  }

  .hoverable-row {
    position: relative;
    transition: background-color var(--duration-fast) var(--ease-out);
  }
  .hoverable-row::before {            /* the 2px accent rail */
    content: '';
    position: absolute;
    inset-block: 0;
    inset-inline-start: 0;
    width: 2px;
    border-radius: 2px;
    background: var(--color-accent);
    transform: scaleY(0);
    transform-origin: center;
    transition: transform var(--duration-fast) var(--ease-out);
  }
  .hoverable-row:hover { background-color: var(--color-surface-alt); }
  .hoverable-row:hover::before,
  .hoverable-row:focus-visible::before { transform: scaleY(1); }

  .hoverable-row[aria-selected='true'] { background-color: var(--color-accent-soft); }
  .hoverable-row[aria-selected='true']::before { transform: scaleY(1); }

  /* rows on a dark ground — the nav rail today; any future dark surface
     admitted under §2 */
  .hoverable-row.on-dark:hover { background-color: var(--color-rail-hover); }
  .hoverable-row.on-dark::before { background: var(--color-accent-on-dark); }
}

@media (prefers-reduced-motion: reduce) {
  .liftable,
  .liftable:hover,
  .liftable:active,
  .liftable:focus-visible { transform: none; }
  .liftable,
  .hoverable-row,
  .hoverable-row::before { transition-duration: 1ms; }
}
```

### §6.2 — Rules that come with the classes

1. **`.hoverable-row` never lifts.** No `translateY`, no `box-shadow`, no
   `scale`, ever. Rows live inside virtualised scroll containers
   (`react-virtuoso` / `react-window`), where a per-row shadow or transform
   causes a repaint storm. The rail grows on the `::before` pseudo-element via
   `scaleY`, which composites and does not touch layout. This rule predates the
   design pass and the design pass independently arrived at the same answer.
2. **`.liftable` never appears on a row.** If something is one of a repeated
   set, it is a row, regardless of how card-like it looks.
3. **Selection is never colour-only.** `.hoverable-row[aria-selected='true']`
   changes fill *and* pins the rail — two channels — and `aria-selected` must be
   set for real, not faked with a class. `.liftable[aria-pressed]` /
   `[aria-checked]` / `[aria-selected]` likewise drives its accent border off
   the real ARIA state.
4. **`.liftable:focus-visible` lifts.** Keyboard users get the same affordance
   as pointer users, in addition to — never instead of — the §7 focus ring.
5. **`.on-dark` is a modifier of `.hoverable-row`, not a separate class.** It
   swaps only the hover fill and the rail colour, so a dark-surface list behaves
   identically to a light one.
6. **Reduced motion means no displacement, not instant displacement.** The
   media query above zeroes the transform outright rather than only clamping the
   duration. See §8.

### §6.3 — Relationship to the existing `.lift`

`.lift` exists today only as a marker inside `index.css`'s reduced-motion block;
the actual transition and hover are spelled out at each call site (see
`ui/StatTile.tsx`'s `interactive` branch). `.liftable` supersedes it. Migration:
replace `lift transition-[transform,box-shadow,border-color] duration-base
ease-out hover:shadow-raised hover:-translate-y-px hover:border-hairline-strong`
with the single class `liftable`, then delete `.lift` from the reduced-motion
block once no call site references it. Note the deliberate value changes in the
new class: `duration-fast` (140ms) rather than `duration-base`, and `-2px`
rather than `-1px`. Both were tuned in the design pass; keep them.

---

## §7 — Interaction-state contract

Every interactive element declares all applicable states: rest, hover, active,
focus-visible, disabled, loading, selected. **A component missing one where the
category calls for it is a defect, not a style choice.**

Base transition on every interactive element:
`transition-colors duration-fast ease-out`, unless a row below overrides it or
§6 supplies it.

**Universal focus rule, all categories:**

```
Light surfaces:  outline: 2px solid var(--color-focus);         outline-offset: 2px;
Dark surfaces:   outline: 2px solid var(--color-focus-on-dark); outline-offset: 2px;
```

Applied in `@layer base` via `*:focus-visible`, with `.on-dark` scoping the dark
form. Offset is 2px, not 1px, so the ring clears the 6px `radius-sm` corner.
**Never `focus:outline-none` without a replacement ring.**

### Action — `Button`, icon buttons, `InfoTip` trigger, `DropdownMenu` trigger

| Variant | Rest | Hover | Active | Disabled | Loading | Selected |
|---|---|---|---|---|---|---|
| `primary` | `bg-action text-white shadow-sm` | `bg-action-hover shadow-raised -translate-y-px` | `bg-action-active scale-[0.98] shadow-sm` | `bg-canvas text-ink-3 border border-hairline shadow-none cursor-not-allowed pointer-events-none` | `<Spinner/>` prepended, label kept, `aria-busy="true"`, `pointer-events-none` | n/a |
| `outline` | `bg-surface text-action border border-field-border` | `bg-accent-soft border-accent text-accent-ink` | `bg-accent-soft-border scale-[0.98]` | as above | as above | `bg-accent-soft border-accent text-accent-ink` (toggle buttons only) |
| `ghost` | `bg-transparent text-ink-2` | `bg-surface-alt text-ink-1` | `bg-surface-sunken scale-[0.98]` | `text-ink-3 pointer-events-none` | as above | `bg-accent-soft text-accent-ink` |
| `danger` | `bg-surface text-danger border border-danger-border` | `bg-danger-soft border-danger` | `bg-danger-soft scale-[0.98]` | as `primary` disabled | as above | n/a |
| `cta` (irreversible only) | `bg-signal text-signal-ink border border-signal-border font-semibold shadow-cta` | `bg-signal-hover shadow-cta-attention -translate-y-px` | `bg-signal scale-[0.98] shadow-cta` | `bg-canvas text-ink-3 border border-hairline shadow-none` **plus a `Tooltip` naming the unmet precondition** | `<Spinner className="text-signal-ink"/>` | **attention** (§8) — only after the acknowledgement checkbox is ticked |

Transition property list:
`transition-[color,background-color,border-color,box-shadow,transform] duration-fast ease-out`.
Minimum hit target 24×24 CSS px.

**Soft-disabled (`Button softDisabled`).** An action that is not available *yet*, where the click is
itself useful (it says why, or takes the user to what blocks it). `aria-disabled="true"`, still
focusable and clickable, drawn like Disabled with the variant's colour dropped, so a blocked Write is
not the one yellow control (§0 item 2). The handler must check readiness itself. Use it only with the
reason in visible text beside it. A native `disabled` button is for actions with nothing to offer.

### Surface — `Card`, `SectionCard`, `StatTile`, `ModeCards`, `FileDropzone`, `EmptyState`

| State | Non-interactive (default) | `interactive` / `selectable` |
|---|---|---|
| Rest | `bg-surface border border-hairline rounded-md shadow-card` | same, plus `.liftable` |
| Hover | no change (banned) | handled by `.liftable` (§6) |
| Active | n/a | handled by `.liftable` |
| Focus-visible | only if focusable | universal ring **and** `.liftable`'s lift |
| Disabled | `opacity-60 pointer-events-none` | same |
| Loading | body → `<Skeleton/>`; border and shadow persist so layout does not jump | same |
| Selected | n/a | `border-accent bg-accent-soft shadow-raised` + `aria-checked`/`aria-selected` set for real |

`.liftable` is opt-in, never a default. A `StatTile`'s accent bar and icon are
`accent`, never `signal`.

### Input — `TextField`, `TextArea`, `Select` trigger, `Combobox` input, `Checkbox`, `FileDropzone`

| State | Utilities |
|---|---|
| Rest | `bg-surface border border-field-border rounded-sm text-sm text-ink-1 placeholder:text-ink-3` |
| Hover | `border-ink-3` (border only) |
| Focus-visible | `border-accent outline-2 outline-accent outline-offset-0` |
| Disabled | `bg-canvas text-ink-3 border-hairline cursor-not-allowed` |
| Loading | `Combobox` only: a "Loading…" row in the popover — never a spinner inside the field |
| Selected | `Checkbox` checked: `bg-accent border-accent` + white check. `Select` item: `bg-accent-soft text-accent-ink` + check |
| Invalid | `border-danger` + `aria-invalid="true"` + helper text `text-danger-ink` |

Label rung: `text-meta font-semibold text-ink-2` (sentence case, §4).

The dropzone is the one input that is also a Surface: rest
`border-1.5 border-dashed border-hairline-strong rounded-md bg-surface`, hover
`border-accent bg-accent-soft`, and it carries `.liftable`.

### Navigation — rail items, `Tabs` triggers, breadcrumb links, `Stepper` nodes, `JobLifecycleSteps` rows

| State | Rail item (dark) | `Tabs` trigger (light) | `Stepper` node |
|---|---|---|---|
| Rest | `text-ink-on-dark-dim bg-transparent` | `text-ink-3 border-b-2 border-transparent` | `border-hairline-strong bg-surface text-ink-3` |
| Hover | `bg-rail-hover text-white` | `text-ink-1 border-hairline-strong` | `border-accent` (only if navigable) |
| Active | `bg-rail-active` | `border-accent/60` | n/a |
| Focus-visible | `outline-accent-on-dark offset-2` | universal | universal |
| Disabled | `text-ink-on-dark-dim/50 pointer-events-none` | `text-ink-3 pointer-events-none` | pending steps are not focusable |
| Loading | n/a | n/a | current step: `<Spinner/>` replaces the numeral |
| Selected | `bg-rail-active text-white font-semibold` + 3px `bg-rail-indicator` left edge | `border-accent text-ink-1 font-semibold` | done: `bg-ok border-ok` + check; current: `bg-accent border-accent scale-[1.09]` + `pulse-ring` |

`ui/Stepper.tsx`'s `StepState` union is `'done' | 'current' | 'awaiting' |
'pending' | 'failed' | 'skipped'`. Every one of those six must map to a distinct
visual — `awaiting` (blocked on the user) and `pending` (not reached yet) are
different facts and may not share a paint.

`components/JobLifecycleSteps.tsx` is **not a row list at all**, and an earlier
revision of this document was wrong to say its rows carry `.hoverable-row`. It
is a thin wrapper around `ui/Stepper.tsx` rendered **horizontally** inside an
`overflow-x-auto` container with a right-edge mask fade, plus one trailing
`InfoTip` held outside the scroll container. Its nodes are therefore governed by
the **`Stepper` node** column of the table above — filled circles and the six
`StepState` paints — not by the Row category. It has no hover affordance today
and needs none: the nodes are not navigable. See §11.3. (**Prescribed change,
not yet built:** §11.3.5 replaces this stepper, while a job runs, with a
*navigable* vertical phase rail whose pending rows are focusable because they
show their purpose; the horizontal stepper remains for review state and below
`lg`. §18.1 tracks it.)

### Issues list — `IssuesList` (the item dialog, §11.4.5)

A `<ul aria-label="Issues">`, one row per issue: a severity icon (not colour alone), one plain sentence, an optional action button, and a
"Why" disclosure (`Disclosure`, §7 Navigation states). Absent, not empty, when the item is clean (§16.22). Rest `bg-surface`; severity is
carried by the icon and by the word, with the tint from `warning-soft` or `danger-soft` only for fix-level rows.

### Chip / Badge — `Chip`, `StatusChip`, `ModeBadge`, `ActionBadge`, `TagChips`, `IssueChips`, `TraceLinkChips`, `KbCitationChips`, `WorkItemTypeBadge`

| State | Utilities |
|---|---|
| Rest | `inline-flex rounded-full px-2 py-0.5 text-xs font-semibold` + its semantic `{soft, border, ink}` triple. **Never `shadow-*`.** |
| Hover | only if clickable or tooltipped: `brightness-[0.97] transition-colors duration-instant`. A static chip has no hover state. |
| Active | clickable filter chips only: `scale-[0.97]` |
| Focus-visible | clickable only: universal ring |
| Disabled | `opacity-50` |
| Loading | renders as a `Skeleton` pill of identical geometry |
| Selected | filter chips: `bg-accent text-white border-accent` |

Status chips (`StatusChip`) use the soft tone everywhere: soft fill, border and
tinted ink from the same semantic triple. A solid-filled status chip is not
used.

**Disclosure.** One shared component (`ui/Disclosure.tsx`): a heading holding
one button, a chevron that rotates 90 degrees, a summary in the same button, and
a region rendered only while open (`aria-controls` only then). **Loading.** A
known shape gets a `Skeleton`; an action in flight gets a `Spinner`; never a
bare "Loading..." line. **Help text.** An `InfoTip` carries a definition; a
consequence or an action is inline text.

`--color-live` on a chip is permitted only while a stream is actually open. A
terminal status must never be cyan.

### Row — every list, tree, log, and table row

| State | Utilities |
|---|---|
| Rest | `bg-transparent border-t border-hairline` (`border-t-0` on the first row) |
| Hover | `.hoverable-row` (§6). **No lift, no shadow, no scale.** |
| Active | `bg-surface-sunken` |
| Focus-visible | `.hoverable-row`'s rail **plus** the universal ring **inset** (`outline-offset: -2px`) so it is not clipped by the scroll container |
| Disabled | `text-ink-3 cursor-not-allowed`, hover suppressed |
| Loading | `Skeleton` row of identical height |
| Selected | `.hoverable-row[aria-selected='true']`. `aria-selected` is mandatory — colour alone may not carry selection. |

---

## §8 — Motion contract

Five named roles. Every animation in the app is exactly one of them. A new
`@keyframes` requires a new row here.

| Role | Meaning | Duration | Easing | Permitted properties | Banned |
|---|---|---|---|---|---|
| **Entrance** | An element that did not exist now exists | `--duration-fast` (140ms) for frequent arrivals: a route change fades `<main>`, a wizard step fades its container, a table's `<tbody>` fades once on first arrival. `--duration-base` (190ms) for dialogs and popovers, `--duration-medium` (240ms) for a rare arrival (a finished result). No per-row stagger. | `--ease-out` | `opacity`, `translateY(≤4px)`, `scale(0.97→1)`; a route, step or table fade is opacity only | On anything already on screen. On a whole-page route change, anything but opacity (no slide, no scale). On virtualised rows. On a step the person has already seen, on sort, filter or refresh. More than one nesting level animating at once. |
| **Exit** | An element ceases to exist | `--duration-exit` (120ms) — always shorter than its entrance | `--ease-in` | `opacity`, `scale(1→0.97)`, `translateY(≤4px)` | On unmount without user intent (an SSE data replacement is not an exit). On list items removed by a filter change — those disappear instantly. |
| **State-change** | The same element becomes different | `--duration-micro` (`.hoverable-row` tint) / `--duration-instant` (colour-only, and a button press) / `--duration-fast` (colour + shadow + `.liftable` + a disclosure chevron) / `--duration-medium` (the stepper sweep) / `--duration-slow` (layout) / `--duration-progress` (determinate bar fill, `transform: scaleX`) | `--ease-out` (pointer-driven) / `--ease-in-out` (layout) | `color`, `background-color`, `border-color`, `box-shadow`, `opacity`, `translateY(≤2px)`, `scaleY` on the row rail, `scaleX` on the progress fill and the stepper connector, `rotate(90deg)` on a disclosure chevron, `scale(0.97–1.09)`, `width` / `height` / `grid-template-rows` for disclosure | On a virtual-scrolled row's background. On any unenumerated property. Via bare `transition`. Never `filter` / `backdrop-filter`. |
| **Ambient / live** | Something is genuinely happening on a server right now | `--duration-ambient` (indeterminate progress), `--duration-typedot` (typedot), `--duration-spin` (spin) | `--ease-linear` (spin) / `--ease-in-out` (typedot, indeterminate) | `translateX`, `rotate` (Spinner only), `scale`, `opacity` | **Whenever nothing is actually in flight** — an outliving spinner is a correctness bug. On a loading placeholder (the skeleton is static since 2026-11-13). On reading prose. No ambient decoration: no idle pulsing, no breathing outside Attention. |
| **Attention** | The app is blocked on an irreversible human decision | `--duration-breathe` (2600ms), once, settling on the attention state | `--ease-in-out` | `box-shadow` only — `--shadow-cta` ↔ `--shadow-cta-attention` | Everywhere except the confirm-to-ADO CTA post-acknowledgement. Never more than one element at a time. Never on reversible-destructive actions (delete, cancel). Never on a toast. |

Existing keyframes, mapped: `fadeIn` / `dialogIn` / `popIn` / `fanDeal` →
Entrance. `fadeOut` / `dialogOut` / `popOut` → Exit. `spin` /
`typedot` / `indeterminate-progress` → Ambient. `ctaBreathe` →
Attention. `animate-pulse` (Tailwind's builtin) is removed, and the skeleton's
`shimmer` keyframe was removed on 2026-11-13 (research #7: a placeholder is static).

`popIn` / `popOut` are `dialogIn` / `dialogOut`'s scale-only counterparts for
Radix-anchored popovers, which carry their own `translate()` from Radix's popper
positioning; reusing the dialog keyframes would fight that transform.

### §8.1 — Reduced motion

The `@layer base` kill-switch (`0.001ms !important` on `animation-duration` and
`transition-duration`, `0s !important` on `animation-delay` and
`transition-delay`, `animation-iteration-count: 1`) is retained and
normative, plus three clauses:

1. **`transition-duration` is clamped, `transition-property` is not** — a
   `-translate-y-px` hover would still apply instantly. All lift routes through
   `.liftable`, whose reduced-motion block (§6.1) zeroes the transform outright,
   so "no motion" means no displacement rather than instant displacement.
   The same holds for a pointer press: `button:active` and `[role='button']:active`
   drop `scale` and `translate` (Button's `active:scale-[0.98]`), and
   `design/motionContract.test.ts` fails if a new `active:` or `hover:` scale or
   translate utility appears without its neutraliser.
2. **Attention has a non-motion fallback.** Freezing `ctaBreathe` at an
   arbitrary point in its cycle would leave the confirm-to-ADO CTA looking like
   its rest state as often as its attention state. Under reduced motion it
   renders a static `--shadow-cta-attention` plus a persistent
   `ring-2 ring-signal-border`. The one element the whole product hinges on may
   never silently degrade to nothing.
3. **Ambient loops keep `iteration-count: 1`,** so a `Spinner` freezes. A frozen
   spinner must therefore always be paired with `aria-busy` and visible text,
   never `aria-hidden` alone. The same applies to the running-job pulse: the
   phase headline and the meta line's freshness stamp carry the liveness claim
   in text, so the pulse is decoration on top of a fact, not the fact itself.

### §8.2 — Review-feedback motion

Three effects exist to confirm that a reviewer's action landed, and one marks a
second dialog arriving over the review wizard. Each is one of §8's five roles, and each is skipped under `prefers-reduced-motion` and where
the Web Animations API is missing (so the content just appears).

| Effect | Role | What moves | Where |
|---|---|---|---|
| **Count roll** | State-change | The digits of a count roll to the new value. Only counts the reviewer is driving down: the warnings card's gate line, the focus chip's "left of N", a row's "reviewed" count. | `ui/AnimatedNumber.tsx` (`@number-flow/react`) |
| **Done pop** | Entrance | A *Done* chip scales 0.6 → 1 on a spring when a kind completes. Exceeds Entrance's `scale(0.97→1)` allowance on purpose: it is a completion confirmation. | `ui/DoneChip.tsx` |
| **Stacked dialog** | Entrance / Exit | The item dialog opened above the review wizard. Owner-approved exception (decision 15): it must read as a different dialog. It is smaller and lower (`min(1060px, 100vw−180px)` × `min(720px, 100vh−160px)`, centre +32 px) and has its own backdrop colour `rgba(11,18,32,0.32)` over the review, which is pushed back `translateY(-10px) scale(0.94)`. Open: it rises `translateY(48px) scale(0.98)` → none over 320ms on a slight overshoot (`[0.34, 1.3, 0.64, 1]`); the review recedes over 320ms ease-out; the backdrop colour fades in over 240ms. Close: it drops back over 200ms ease-in; the review returns over 280ms ease-out; the backdrop fades out over 200ms. Esc, a backdrop click and X all play the exit before the dialog unmounts. Opened from the page tree it is a normal dialog. Under reduced motion, or without the Web Animations API, nothing moves and the layering is set at once. | `ui/motion.ts` `useDialogStack`, `ui/Dialog.tsx` `stacked` |
| **Item settle** | State-change | The details dialog's content fades 0.7 → 1 over 110ms, with no movement, when J/K/R moves to another item. Not on first open (the dialog's own entrance covers that), and not on a repeat within 300ms (§8.3). | `NodeDetailDialog.tsx` |

The Done pop and Item settle use `motion/react-mini` (the Web Animations API,
about 3 KB). The full `motion/react` components were evaluated and rejected: they
cost about 28 KB gzip for the same result. Rows leaving the tree after being
marked do not animate: the tree is virtualised, and §8 already restricts what a
virtualised row may animate.

**Dependencies.** `@number-flow/react` and `motion` are approved for this
purpose only. In tests `@number-flow/react` is mocked to render nothing, as its
light DOM does (`src/test/setup.ts`): the digits live in a shadow root, and the
number a test sees is `AnimatedNumber`'s visually hidden plain number (§13). A
sentence with a count in it is split across elements, so tests match it with
`fullText` (`src/test/textContent.ts`).

### §8.3 — One motion language (P16)

Components ask `ui/motion.ts` how to move: the duration and easing tokens, the
`ARRIVE` entrance classes, `useReplayOnChange` and `scrollBehavior()`. A
component never writes a bare duration or curve. The primitive's tokens are
asserted against `index.css`, and `design/motionContract.test.ts` fails if a
`@keyframes` is not named in §8.

The values below follow primary sources (fetched 2026-11-07): Carbon motion and
choreography, Atlassian motion, GitHub Primer motion tokens and loading pattern,
Salesforce Lightning kinetics, Fluent 2 and Windows motion, Material 3 tokens and
transition patterns, NN/g (animation duration 2020, usability 2014, skeleton
screens 2023, progress indicators 2014), Apple HIG motion, and WCAG 2.2 SC 2.2.2
and 2.3.3. Duration scales with the size of what moves and falls as the action
repeats: 50ms hover, 90ms press, 140ms frequent fades and chevrons, 240ms panels
and a rare arrival.

| Where | What moves | Rule |
|---|---|---|
| Route change | `<main>` fades in, `--duration-fast` | Opacity only, on the element that persists; replayed per path, never on first load, tab or query change. |
| Wizard step change | The step container fades in, `--duration-fast`; focus moves to the step heading | The steps share one container. Only a step not yet seen fades; going back is an instant swap. The heading reads "New Job, step n of N" (N is 2 in BASELINE, 3 in SURVEY) and takes focus because the control that had it is gone; the page title reads "Step n of N: <name> - New Job" and is restored on leaving. Switching mode on step 2 re-titles the page in place without moving focus. Nothing moves focus on first load. |
| Tables on first paint | The `<tbody>` fades once, `--duration-fast` | Jobs list and batch files. One block, opacity only, no per-row stagger: every row behaves the same at 5 rows or 500, and nothing replays on sort, filter or refresh. The Knowledge Base list does not animate (it re-renders on every search keystroke). |
| Stepper | The line sweeps to the next step in one `--duration-medium` pass; a step added late fades in | The half ending at the finished step runs linear, the half arriving at the next runs ease-out after it, so the line never stalls at a node. Emptying is instant. Steps present on first paint do not animate. |
| Current-step marker | The refresh icon spins once a second, linear, for four turns, then rests | No pulsing ring: two motions saying "working" read as noise, and a ring that replays on a remount reads as a restart. It stops under five seconds (WCAG 2.2.2) and hands over to a still "in progress" glyph (three dots), so it never rests as a refresh arrow that reads like a retry button; under reduced motion the dots are there from the start. The status text and the ticking elapsed clock carry "still working". |
| Progress bar | Fill (`scaleX`), `--duration-progress` (400ms), ease-out | A forward jump of a percent or more eases; a smaller change or any move backwards snaps. No shimmer: it would loop beside live content for more than 5s (WCAG 2.2.2). The ticking elapsed text carries "still alive". |
| Tree expand and collapse | The chevron turns, `--duration-fast` | Rows appear and leave at once. The tree is virtualised and a disclosure is a frequent action; the rows below jump either way, so fading only the new ones looked clunky. |
| Overview card | The chevron turns | The text appears and leaves at once. |
| Stat tiles | None | The number is there in the first frame. A count-up shows the wrong number for most of a second on every visit. Tiles do not lift on hover unless they are clickable. |
| "Diff ready" | The review area fades in once, `--duration-medium`; a polite status line announces it | Only when a job that was running on the page finishes; a job opened already finished stays still and silent. Focus is never moved. |
| Skeleton placeholder | Drawn only after `SKELETON_DELAY_MS` (1000ms), static | It is laid out at once (no jump) but `invisible` until the delay, so a load under a second shows nothing instead of a flash (Primer loading pattern, NN/g). One constant in `ui/Skeleton.tsx` covers every skeleton. No shimmer loop (research #7). Where the placeholder is the only content (job page, wiki), a `role="status" aria-busy` region with visually hidden "Loading…" text exists from the first moment, so assistive technology is not left in silence. |
| Skeleton to content | The job page cross-fades in, `ARRIVE.fade` (`--duration-fast`) | `useSkeletonCrossfade(loading)`: only when the placeholder was actually drawn (the load outlasted the delay); a fast load neither shows a placeholder nor fades. The Jobs list already fades its table once on first arrival (row above). The swap itself, and the "Loading…" status leaving, is the text equivalent. |
| Disclosure open | The region fades in, `--motion-reveal` (190ms), opacity only | Research #6. Only when the reader opens it, not for one open on first paint. Closing is instant (the content leaves the page at once); no height animation (row "Considered and not done" below). The chevron turn is unchanged. |
| Drop box fan (owner decision, 2026-11-27) | `fanDeal`: the four file-kind tiles (`.file-fan`, `FileTypeFan`) deal in once, as one movement (no stagger), `--duration-medium`, opacity and `translateY(8px)`. Then State-change only: while the drop box is hovered or focused the fan opens a little (`translateX`/`rotate` ×1.12–1.15, `translateY(-3px)`), and while a file is dragged over it opens wide (×1.35–1.4, `translateY(-6px)`), `--duration-base` `--ease-out`; the legend tiles take the accent border | Motion that answers the person (pointer, keyboard, drag), never idle: nothing moves while the box waits (§8 Ambient: no idle decoration). The drag state is also said in words ("Release to upload") and colour, so the motion is never the only signal. Under reduced motion the fan rests fanned with no deal-in and no opening (`index.css`). |
| Phase advance | The finished phase's glyph and name, and the new current one's, fade in once, `--motion-milestone` (240ms) | Research #4. `PhaseRail` compares each row with the previous commit, so nothing animates on first paint. The rail has no connector line, so there is no fill. The page's one polite region already announces the step change (§13), so the rail adds none. |
| Count tick | The review group counters ("Check · 10") and the write bar's "N items to fix before writing" roll to their new value (`AnimatedNumber`) | Research #2. A visually hidden plain copy of the number is the button's or sentence's text (the animation is `aria-hidden`, §13), so the change is announced with it; number-flow snaps under reduced motion. Never on scores in the dialog (the reviewer is reading them). |
| Job state chip | Colour eases at `--motion-feedback` (90ms) when a status changes on the page (Diff ready, Writing, Written) | The word and icon change with it, so colour is never the only cue. |
| Confirm-to-ADO attention | The shadow eases from rest to the attention shadow once, 2600ms, and stays | The rule itself holds the attention shadow and the animation uses a `backwards` fill, so the end state is the resting state and the button's own hover and press shadows still apply. The reduced-motion fallback shows the same state, so both modes end alike. Not a loop (WCAG 2.2.2). |
| Running job: live dot | A halo around the dot fades out once per real server update (`BEAT`, `--duration-slow`), at most one per 2 seconds | Opacity only, never a loop. A hollow ring with a neutral plain-text note after 60 seconds of silence (§11.3.2). Replaces an endless ping. |
| Running job: activity feed | A line fades in once, `--duration-fast`, when it arrives after first paint | Lines already there on first paint do not animate. A labelled `role="log"`, `aria-live="off"`. |
| Running job: finished step | The step's check fades in once when it appears after first paint | Not a rolling or looping tick. |
| Button press, row hover | `--duration-instant` (90ms) press; `--duration-micro` (50ms) row tint | Feedback on the most frequent actions is the fastest motion in the app. |
| Item settle (J/K) | Opacity 0.7 to 1, 110ms, no movement | Skipped when the previous step was under 300ms ago, so a held key stays still. |

Ticking clocks (the model-call "so far" line, the elapsed meta line) are plain
text with no motion class and sit outside every live region.

**Reduced motion and JavaScript.** CSS smooth scrolling is cleared by the
kill-switch; JavaScript motion is gated separately: `scrollBehavior()` returns
`auto` under the media query, and the J/K settle and the Done pop check it
themselves.

**Considered and not done, with the evidence.** A slide or scale on route change
(Fluent: "use a quick fade transition instead of moving or sliding"; NN/g: more
frequent means more subtle and shorter). Animating `height` for tree or card
disclosure (Atlassian and web.dev: layout work every frame; `motion` reports
clipping and a snap on `height: auto`). Any per-row stagger (no source supports
animating the first N rows and not the rest; Carbon caps a stagger at 500ms
total and Fluent drops it for large groups). A first-paint count-up (no source
supports it in a professional tool; Atlassian: "if motion makes the interface
feel slower without helping users understand context, shorten it or remove it").
A shimmer or pulse on live content (WCAG 2.2.2 and Lightning: "avoid repeated
pulsing motions"). WCAG 2.2.2 is not documented as satisfied by honouring `prefers-reduced-motion`,
so a loop beside usable content is bounded under five seconds instead (the
current-step spinner, the confirm-button attention).

**Rules from the daily-review research (P18, enforced in `design/motionContract.test.ts`).**
Motion aliases `--motion-feedback`, `--motion-reveal` and `--motion-milestone` sit on existing rungs
(no new values), and each has a consumer; there is no `--motion-dismiss` or stagger token, because nothing
uses one. No `animate-`, `transition` or `ARRIVE` on an element carrying `text-read` (the prose a reviewer
is reading never moves). The ambient tokens (`--duration-ambient`, `--duration-breathe`) appear only in
`LivenessDot`, `ui/ProgressBar` and `ProgressBanner` (indeterminate wait), and `--duration-breathe` only on
`.cta-attention`; an `infinite` loop only in those and in `Spinner` and the chat typing dots. The research
asked for ambient loops on `LivenessDot` alone; the wait indicators listed below are kept as §8.3 already
justified them. No per-row stagger: a delay is either a loop's phase offset (the typing dots) or at most
200ms, and never multiplied by an index. Every animated state change above has a text or live-region
equivalent. Not supported by a fetched source, and so not cited as fact: that a stagger or a FLIP improves
task performance (the research says so itself).

**Loops that remain, and why.** The
indeterminate progress segment appears only when a step has no estimate, the chat
typing dots live only while a reply is pending, and a spinner inside a button
marks the control that is busy. Each is a wait indicator, not decoration, and
WCAG 2.2.2 counts a loading animation as essential when the person cannot
interact during it. The indeterminate segment and the typing dots sit beside
usable content during long waits, so they are the next candidates if a pause
control or a bounded loop is wanted; they were not changed.

**The utilities.** `duration-<token>` classes are real utilities, defined once in
`index.css` with `@utility`. Tailwind does not generate them from `--duration-*`,
and until they were defined those classes ran at the 150ms default.
`design/motionContract.test.ts` fails if source uses one that is not defined.

**Not done.** A persistent completion banner already exists on the job page
("Diff ready for your review"). Changing the document title on completion has no
primary source and was not built. `.hoverable-row::before` and the StatTile accent
bar use `left-0`, which is wrong in right-to-left layouts (pre-existing).

---

## §9 — Elevation semantics

Each tier has exactly one meaning. Using a tier for any other reason is a defect.

| Tier | Meaning |
|---|---|
| `shadow-sm` | Rest state of a flat interactive control (input, non-elevated chip-button, file-type affordance), and `.liftable`'s pressed state |
| `shadow-card` | Rest state of a surface sitting above canvas (Card, StatTile, SectionCard, the ETA card) |
| `shadow-raised` | That same surface, lifted because a pointer is over it or it is focused — i.e. `.liftable:hover` / `:focus-visible` |
| `shadow-dock` | A surface floating at the scroll edge, inset from the content and above what scrolls under it (the review's Write bar). Falls up and down, since it floats |
| `shadow-popover` | A floating, anchored surface (Select / Combobox / DropdownMenu popover, Tooltip) |
| `shadow-dialog` | A floating, modal surface that blocks the page (Dialog, ConfirmDialog, the item-detail panel) |
| `shadow-cta` / `shadow-cta-attention` | The confirm-to-ADO CTA's rest / attention states — nowhere else |

No shadow on any element smaller than 24px in either dimension. No shadow on
chips, badges, inputs, or table rows.

---

## §10 — Iconography

**`lucide-react` is the default icon source.** Do not hand-author inline SVG, do
not add a *third* icon package, do not adopt the mockup's custom symbol set (see
§0.1). Every symbol in §10.1 resolves to a `lucide-react` export.

**`react-bootstrap-icons` is a second, deliberately-scoped source — it is in
use and stays.** A previous revision of this document asserted it was an unused
dependency that "must be removed in the same PR that next touches icon usage."
That was factually wrong and the instruction is withdrawn. One component imports
it, with a stated rationale in the code:

| File | Imports | Why not lucide |
|---|---|---|
| `components/WorkItemTypeBadge.tsx:1` | `Award`, `Trophy`, `ListCheck`, `Circle` | Mirrors Azure DevOps' own work-item-type marks. |

**File-type icons are Fluent 2 System Icons (owner decision, 2026-11-27).** `components/FileTypeIcon.tsx` draws one consistent glyph
style for every kind of file (Word, PDF, Excel, PowerPoint, Text, Rich text, Images, Archives, Code, Email, Video, Audio, Other, Folder),
each kind in its own colour, so every icon has the same size and the colour says the format. The glyphs are Microsoft's Fluent 2 System
Icons (MIT; `components/fileTypeGlyphs.LICENSE.md`), filled style, generated by `scripts/sync-file-type-glyphs.mjs`
(`fileTypeGlyphs.generated.ts`) and drawn inline (single-colour, no ids), at Microsoft's native 20 px drawing in rows and 32 px on tiles.
**Sizes:** the bare glyph at 20 px in lists and the SharePoint tree and 24 px in an upload list; on a tile tinted in its colour at 32 px on
the uploaded document's line and 48 px for the document card and a file's detail. **Drop boxes** (`DropBoxPrompt`): the fanned kinds
(`FileTypeFan`, motion in §8), "Drop your requirements document", "or **Choose a file** · up to 40 MB" (drawn as a button, not a second
control: the whole box is the control), then `FileTypeLegend`: equal tiles by group, each the group's tile, its name and the extensions it
takes ("Word .docx .doc", "PDF .pdf", "Excel .xlsx .xls .csv", "Text .txt .md"), a list named "File types you can drop"; an accepted
extension in no group is listed under "Other", never hidden. While a file is dragged over, the headline says "Release to upload". They
replace the Bootstrap `filetype-*` glyphs on coloured tiles.

**The scope rule:** `react-bootstrap-icons` is permitted **only** for ADO work-item-type marks, inside `WorkItemTypeBadge`; file-type
icons come **only** from `FileTypeIcon`. Everything else is `lucide-react`. Reaching for another source anywhere else is an §17 change,
not a judgement call.

Three permitted sizes: `h-3.5` (inline with `text-xs` / `text-meta`), `h-4`
(default, inline with `text-sm`), `h-5` (headers, empty states). Default
`strokeWidth={1.75}`, or `2` where a component needs legibility at `h-3.5`.

Icons never animate on hover. An icon's colour may change with state; its
geometry may not.

### §10.1 — Mockup symbol → `lucide-react` export

Every symbol the design pass invented, mapped to the real import. The right-hand
column is what you type. Names marked **in use** already appear somewhere in
`frontend/src`; prefer them over synonyms so the codebase stays consistent.

| Mockup symbol | Meaning in the mockup | `lucide-react` export | Notes |
|---|---|---|---|
| `i-upload` | Drop / browse for a document | `Upload` | **in use** |
| `i-doc` | A document, a file, the Wiki nav item | `FileText` | **in use** |
| `i-blocks` | Text blocks stat tile (paragraphs, list items, table rows) | `LayoutGrid` | Four squares. `Blocks` also exists but reads as toy bricks. |
| `i-sections` | Sections stat tile, document-map header, provenance | `AlignLeft` | Three decreasing rules — the same glyph the mockup drew. |
| `i-figure` | Figures stat tile, figure rows, figure thumbnails | `Image` | **in use** |
| `i-depth` | Heading levels stat tile (deepest heading nesting) | `Layers` | |
| `i-pulse` | Job is running; the Start-job button | `Activity` | |
| `i-check` | Completed step, done state, passing verdict | `Check` | **in use** |
| `i-terminal` | — | **none** | Withdrawn. It headed the activity-log card, which was superseded before it was built (§11.3). Do not introduce it. |
| `i-chat` | Chat panel header | `MessageSquareText` | **in use** — prefer over `MessageSquare`. |
| `i-stop` | Stop a streaming reply | `Square` | **in use**, rendered `fill-current`. |
| `i-chip` | Model selector; Settings nav item | `Cpu` | Use for the model selector. Settings nav keeps its existing icon. |
| `i-alert` | Parse warnings, active flags, "worth knowing" header | `TriangleAlert` | **in use** — this repo uses the new name, not the `AlertTriangle` alias. |
| `i-spark` | SURVEY mode mark; "suggest a better title" | `Sparkles` | **in use** |
| `i-target` | Dedup check; Requirement work-item mark; "make it testable" | `Target` | |
| `i-flag` | Starting state; missing-rationale prompt | `Flag` | |
| `i-pencil` | Edit item, edit text | `Pencil` | **in use** |
| `i-send` | Send a chat turn | `SendHorizontal` | **in use** |
| `i-refresh` | Replace document; "markdown becomes ADO HTML" note | `RefreshCw` | **in use** |
| `i-arrow` | Next step, breadcrumb separator | `ArrowRight` | |
| `i-link` | Relationships, trace links | `Link2` | **in use** |
| `i-tag` | Classification chips | `Tag` | |
| `i-folder` | KB / SharePoint folder | `Folder` | **in use** — this is a *folder in the knowledge base*, not the ADO team project. The two were conflated in an earlier revision; see `i-project` below. |
| `i-project` | Team project, destination, the Jobs nav item | `Briefcase` | **in use** — `components/DestinationBar.tsx:1`, `components/AppShell.tsx:3` (Jobs nav), `pages/JobsList.tsx:3`. This, not `Folder`, is the project/destination glyph. Use it anywhere a destination is named. |
| `i-clock` | Run time, iteration path | `Clock` | |
| `i-list` | BASELINE mode mark; `.md` file type | `List` | |
| `i-close` | Close the detail panel | `X` | **in use** |
| `i-plus` | Add child item; "will be created" | `Plus` | **in use** |
| `i-lock` | Nothing written yet; the Write step | `Lock` | |
| `i-book` | Knowledge base | `Book` | |
| `i-route` | ADO path preview; the Lifecycle card header | `Route` | |
| `i-gauge` | Quality group; judged-against provenance | `Gauge` | |
| `i-tree` | Area path, Epic mark, hierarchy | `Network` | The hierarchy idea. The Jobs nav item is **not** this — it is `Briefcase` (`i-project`). |
| — | Knowledge-base file tree | `FolderTree` | **in use — one site only**: `pages/KnowledgeBase.tsx:3`. An earlier revision claimed it was in use for the diff tree and the Jobs nav item; it is used by neither. The diff tree (`components/DiffTree.tsx`) uses per-row disclosure chevrons, not a tree glyph. |
| `i-sun` / `i-moon` | — | **none** | Mockup-document chrome only. The product has no theme toggle (§16.18). |

**Missing but load-bearing.** These carry real meaning in shipped code and were
absent from the table above, which meant a designer reading only this document
would have invented substitutes for glyphs that already have an answer.

| Meaning | `lucide-react` export | Where |
|---|---|---|
| Disclosure — expanded / collapsed | `ChevronDown` / `ChevronRight` | **in use, and the app's single most-used pair** (9 and 8 sites). `CollapsibleWarnings.tsx:3`, `FigureDescriptions.tsx`, `SectionResults.tsx:2`, `ProgressBanner.tsx`, `NodeDetailDialog.tsx:2`. Down = open, right = closed. Never rotate one glyph with a transform (§10: icon geometry does not animate) — swap the element. |
| Step / list item not yet reached | `Circle` | **in use** — `ProgressBanner.tsx`'s `SectionStepList`, at `text-ink-3/50`. The "pending" counterpart to `Check`. |
| Neutral explanatory note | `Info` | **in use** — the `other` warning taxonomy in `CollapsibleWarnings.tsx:3`; general non-risk notices. Not `TriangleAlert`, which asserts risk. |
| Content the parser read but the model may have dropped | `FileSearch` | **in use** — `CollapsibleWarnings.tsx:3`, for both the `dropped-block` and `external-reference` taxonomies. |
| Prev / next through a filtered list | `ChevronUp` / `ChevronDown` | **in use** — `NodeDetailDialog.tsx:2`'s stacked header pager. |

---

## §11 — Screen specifications

These four screens are the design pass's structural output. Each entry names the
real files that implement it. Where a section says a thing "changes," it changes
relative to what is on `main` today.

### §11.1 — New Job, step 1: Upload

**Files:** `pages/NewJobWizard.tsx` (`step === 1` branch),
`components/FileDropzone.tsx`, `ui/StatTile.tsx`, `ui/Stepper.tsx`.

**The problem being fixed.** Step 1 was a short vertical stack floating in a
full-viewport column, so the page read as mostly empty and capping the width
only moved the void around. And four bare totals (`682 · 24 · 39 · 4`) never
answered the question a reviewer actually has, which is *what did the parser
actually read?* **Built (§18).**

**The structure.** A **two-pane split that owns the viewport by construction.**
Both panes want vertical space, so none is left over.

```
┌─ PageHeader "New job" ────────────────── Stepper (1 of 3) ─┐
├───────────────────────────┬───────────────────────────────┤
│ LEFT  (grows)             │ RIGHT (fixed-ish)             │
│                           │  ┌──────────┬──────────┐      │
│  no file yet:             │  │ Text     │ Sections │      │
│                           │  │ blocks   │          │      │
│    ┌───────────────────┐  │  ├──────────┼──────────┤      │
│    │   dropzone,       │  │  │ Figures  │ Heading  │      │
│    │                   │  │  │          │ levels   │      │
│    │   flex:1          │  │  └──────────┴──────────┘      │
│    └───────────────────┘  │  ┌───────────────────────┐    │
│                           │  │ Worth knowing before  │    │
│  parsed:                  │  │ you run it            │    │
│    file identity row      │  │  · note rows          │    │
│    ─────────────────────  │  └───────────────────────┘    │
│    Document map           │                               │
│    §n · bar · n · figs    │  safety line ──── [Configure] │
│    (scrolls, flex:1)      │                               │
└───────────────────────────┴───────────────────────────────┘
```

**Left pane** is the dropzone before a file lands and the **document map** after
it. The map is the honest answer to "what did it read": one `.hoverable-row` per
section, four columns — `§n` clause number (`font-mono text-meta text-ink-3`),
section title (`text-xs text-ink-2`, truncated), a relative block-count bar
(`h-[7px] rounded-full bg-surface-sunken`, fill `bg-accent` at 72% opacity so it
reads as data rather than as a control), the block count (`font-mono
tabular-nums`), and a figure count with an `Image` icon, dimmed to 28% opacity
when zero. Above the map sits the file identity row: filename and a `font-mono
text-meta` line, with a `Replace` outline button pinned right. **Built (§18),
with one real data gap:** the meta line originally specified "size, parse
duration, and section count" — parse duration is not tracked anywhere in this
stack (no timestamp captured around the `/ingest` call, nothing on `Job`) and
was not fabricated to fill the gap; shipped as size + section count. No
file-type badge either — `FileTypeIcon` (already used elsewhere in this same
row) covers that signal without a second, redundant badge chip.

**Right pane** is the parse readout, in a real two-pane grid alongside the
left pane now (not pinned to a literal floor via `margin-top: auto` inside
its own column — the Next Step button sits at the bottom of the right
column's own flex stack, which reads the same in practice). Four `StatTile`s
in a 2×2 grid, **built (§18)**, each carrying:

- an **icon** in the tile's eyebrow row, `h-3.5` in `--color-accent`, per §10.1;
- a **one-line meaning** below the numeral, `text-xs text-ink-3` — "Paragraphs,
  list items and table rows." / "Heading-level groups." / "Images the vision
  model will describe." / "Deepest heading nesting found."

This is a deliberate reversal of "explain it in a tooltip." A number a reviewer
must hover to understand is a number they will misread. `StatTile`'s props grew
accordingly: `icon?: LucideIcon` and `hint?: ReactNode`, alongside the existing
`value` / `label` / `accent` / `tone` / `interactive`. All four tiles carry
`.liftable` (built, §6/§18).

Below the tiles, a **"Worth knowing before you run it"** card, **built (§18)
with one presentational simplification**: a plain icon+sentence list rather
than `.hoverable-row` rows (nothing in this card is clickable or navigable,
unlike the document map's rows, so the hover affordance `.hoverable-row`
implies would be a fake one — DESIGN.md §12's own rule against implying an
action that does nothing). The load-bearing fact renders `font-semibold
text-ink-1`, the explanation `text-ink-2`, matching the spec. These are real
derived facts, not raw counts or invented risk — exactly 3 possible notes,
each only when its underlying count is nonzero: table count ("N tables
detected. Every row counts as its own block..."), figure count ("N figures
found. Survey mode describes each one with a separate vision-model call..."),
and open-TBD placeholder count, which carries real risk and is the one note
using `TriangleAlert`/`--color-warning`; the other two use a neutral `ink-3`
glyph. The card never renders empty: with no file it shows the exact copy
this paragraph specifies, "Drop a document and this fills with what the
parser found in it" (a plain conditional render, not a literal `EmptyState`
component — same visual result).

**Placeholders read as `--`, never as `0`.** A zero claims a real, confirmed
answer. `StatTile` renders `--` in `tone="dim"` while `parseStatus` is
`'idle'` or `'parsing'`. This is already the behaviour in `NewJobWizard.tsx`
(`preview?.blockCount ?? '--'`) and it is now normative.

**Footer.** *Correction (2026-11-12): the shipped label is **Configure**
(`NewJobWizard.tsx:571`), not Next Step; the paragraph below records the earlier
decision and its reasoning.* Built, with one deliberate naming deviation: the primary button
stays labelled **Next Step**, not renamed to **Configure**. This step's real
action is "advance to the next screen" — destination/mode configuration
genuinely lives on step 2, so relabeling it to match this section's mockup
would describe a capability the button doesn't have in this app's real
two-step IA. No separate "§0.3 safety line" was added — that section doesn't
exist in this document (a dangling cross-reference, not a built-or-not
question); the button's own disabled state (`disabled={!preview}`) already
gates on the same precondition a safety line would have named.

### §11.1b — The Jobs list (built 2026-11-13)

The list answers "what is today's?" before "what is every job?". Rows are grouped, each group headed `Title · count`:
**Running now** (a job that is queued, running or writing, whatever day it started: the one the user is waiting on), then **Needs you** (a Diff ready or Failed job from the last 7 days), then **Today**, **Yesterday**, **This week**, **Earlier** by the
reader's local day, newest first. A job is in exactly one group; empty groups are not drawn. Pure logic in `utils/jobGroups.ts`
(`now` injected; one pass plus one sort, so 20,000 jobs group in well under a second).

- **Stale is a label, never an action.** A job still Diff ready after 7 days (`STALE_AFTER_DAYS`) gets a "Stale · 14 days" chip and falls
  out of Needs you into its day group, so 60 old proposals do not bury today's. Nothing is archived, hidden or deleted for being old
  (owner decision, 2026-11-12). The tooltip says the proposal was computed against Azure DevOps as it was then.
- **"Hide stale" is a view, not an action.** A checkbox "Hide stale (50)" appears only when some proposal is stale; off by default,
  remembered per user (localStorage, guarded), and when on the list says "50 stale hidden". Nothing is sent to the server: the jobs are still
  there, and the checkbox brings them back.
- **Columns drop as the width shrinks** so the row never clips and Document and Status always stay: Area Path below 1400 px, Mode and Items
  below 1100 px, and the id, Created and the row actions below `md` (those actions were hover-only, so a touch screen never had them). Area Path
  shows its leaf ("Customer Requirements") with the whole path in the tooltip: the leaf is what tells areas apart. Each day group is its own
  `tbody` with a row-group header; each row is named for a screen reader by job, file and state.
- **One clock.** Staleness, grouping and the "Diff ready" tile are judged against one time, read once per change of the list, so they cannot
  disagree. The tile counts the proposals still worth acting on (the "Needs you" ones); "Hide stale (N)" counts the stale jobs that the
  search and status filter would otherwise show, so it never promises jobs the filter already hides.
- **A short job id** (first 8 characters, `font-mono`, §0 item 1) is the first column: the text the job's address starts with, so two
  uploads of the same file name can be told apart and matched to a page.
- **Re-runs both ways.** A file name already run says "Re-run of <short id>"; the older job says "Replaced by re-run <short id>",
  muted (`replacedByRerun`, the inverse of `rerunOf` in `utils/jobGroups.ts`). Both are the same filename heuristic: the name is the only
  link the list has, so the older job is never changed or hidden by it.
- **Review progress.** A Diff ready job says "N of M reviewed" under its status, the same count as its Write bar (new items still in the write,
  excluded subtrees left out). The server computes it for the jobs in review on the requested page only (`review-progress.ts`), null otherwise.
- **One word per state.** The tile, the filter and the chip all say **Diff ready** (not "Awaiting review" in two places and "Diff ready" in
  a third). A finished write is **Written** (§12).

**Step 1 notes, built 2026-11-13.** The "Worth knowing" card leads with an earlier run when the job list has a job whose file name matches
(case aside): "You already ran a file with this name: job 4270e8be, Diff ready, 3 hours ago (and 2 other times). If it is the same file, open
that job instead of starting another." The name is all the list carries, so the wording never says "this file", it links to the job, and it
never blocks. A file with no headings says what the leveler really does: clause numbering gives structure where the text has it, and only
with none is everything one Epic and one Feature (`leveling/tree_builder.py`, the grouping-without-headings rule).

**The rail does not claim a destination the form has not got.** With only a project chosen, "Lands" says "Not chosen yet". Below `lg` the rail
comes after the Start action bar (step 2 in both modes since §11.2.6), so the bar carries a "Lands in <destination>" line itself.

**Step 3 keeps the "This run" rail (owner decision, 2026-11-12; built 2026-11-13).** Same two columns as §11.2.5: the question and Start on the
left, the file, mode and destination (`RunFacts`, shared with step 2) and the estimate on the right. A new job starts from the last started
job's project and area path (`utils/lastJobChoices.ts`; per user, localStorage, only for a wizard nobody has touched in the tab). Its mode is
not restored (D1, 2026-11-20): BASELINE is always preselected and the last job's mode card carries a "Last used" label only. A SURVEY run
forecast above `COST_CONFIRM_TOKENS` (default 250,000; 0 never asks) asks "Start a large SURVEY run?" with its tokens, cost or "no price is
set for this model", and the model.

### §11.2 — New Job, step 2: Configure

**Files:** `pages/NewJobWizard.tsx` (`step === 2` branch),
`components/ModeCards.tsx`, `utils/eta.ts`.

**The problem being fixed.** The step read as a two-column form, which made the
mode choice — the one decision that changes both the output shape and the run
time by an order of magnitude — look the same size as picking an iteration path.

**The structure.** Not a form. A decision with three parts, stacked, each under
its own question heading:

1. **"How should it read the document?"** — the hero.
2. **"Where do the items land?"** — an ADO path, read left to right.
3. The cost, as a calibrated range.

**Superseded 2026-11-25 by §11.2.6:** step 2 is one page in both modes, there is no step 3 and no "Stop waiting". The paragraph below still
describes the file-check card shown when no reading of the file is available (a spreadsheet, or a study that failed).

**The step count follows the mode (P5, 2026-11-20).** BASELINE has two steps, "Upload document" and "Check and start"; SURVEY
has three, "Upload document", "Configure & review" and "Confirm understanding" (it waits there for the optional AI summary). The
stepper lists only the mode's own steps (no skipped step), and the heading and page title count them. BASELINE's step 2 is one page:
mode cards, destination, then what was read from the file (the overview and "How this file is read"), "More options", and the
sticky Start bar ("Back", "Looks right — start job", held until a destination is chosen); the "This run" rail stays on the right
without an action. Switching to SURVEY on that page turns it into "Configure & review" with "Continue", and the reading moves to
step 3. In both modes the card "How this file is read" (the
pre-study) is asked as soon as the file is parsed (with the model chosen at that moment, normally the default) and holds Start
while it reads, showing the elapsed time. "Stop waiting" lets Start go: the job then reads the file's layout itself when it starts.
When the job will use a different model than the one that read the file, the card says so and offers to read again with it.
Under the rule sentences the card checks the rules against the file: per table, a counts strip in plain text
(`Epic 4 · Feature 39 · Requirement 235 · Not imported 68 rows`), then two closed `Disclosure`s: "Show examples" (up to three items
per type, each with its row number in the file and "↳ under <parent>") and "Rows not imported (N)" (counts per reason first, then
up to twenty rows with their row number, text and reason, and "+M more"). File text keeps `dir="auto"` and is never translated. A
document's counts are estimates from its typed headings and always say "about"; a document has no not-imported list. A rulebook
stored before this breakdown existed shows one muted line, "Read again to see the breakdown."; a skipped or empty study shows
nothing extra. An edit's answer carries fresh counts. The "writes nothing, you approve the diff first"
line sits beside the primary action on every step that has one, the Start bar included.

A thin **document strip** runs above all three: file icon, filename, a
`font-mono` summary (`682 blocks · 24 sections · 39 figures · depth 4`), and a
ghost `Change document` button. It carries step 1's answer forward so the
reviewer never has to go back to check it.

#### §11.2.1 — Mode as hero

`ModeCards` stays a `role="radiogroup"` of two stacked cards, each `.liftable`
with `aria-checked` driving the accent border. Each card gains a **live output
preview** — the same source clause, rendered the way that mode would write it
into ADO, under a `sample-cap` eyebrow reading "What lands in Azure DevOps":

- **BASELINE** shows the clause verbatim, mono, clause number and all —
  demonstrating "the document is the requirement set."
- **SURVEY** shows a synthesized title, rewritten requirement prose, and a
  `font-mono text-meta` provenance line (`quality 82 · well-formed · from
  §3.2.1`) — demonstrating what distillation actually produces. `well-formed`
  is deliberate, not a placeholder: see §11.4.3 for why no requirement-writing
  standard's name (or its acronym) ever appears in product copy, including here.

This is the single highest-value change on the screen: the difference between
the two modes is a *shape* difference, and no amount of description copy
communicates it as fast as showing both shapes.

Each card ends with a cost row: a `Clock` icon plus the mode's time range, and a
model-cost chip (`ok` "No model cost" for BASELINE, `warning` "Uses your model
quota" for SURVEY). **The SURVEY model picker lives inside the SURVEY card,** not
in a separate Options box — an option that only applies to one mode belongs to
that mode. It is labelled `Model` and uses the `Cpu` glyph. The list is the live
`GET /jobs/models` answer, which now carries `recommended` (the admin-configured
default, only when the user is offered it) and per-model `details`. The option for
the recommended model reads "<model> · Recommended", the empty option reads
"Default (<model>)", and one muted `text-meta` line under the picker states only
what the app did or measured: whether figures are described or skipped, speed
against the typical job and the share of runs that finished (both from this
deployment's own SURVEY history, shown only from 3 runs and worded "from N recent
runs"), or "Not enough runs yet on this deployment". **No quality claim is ever
made about a model**, and nothing is read from a static per-model table: the
production model list is dynamic. If the extras fail the plain list renders.
Under each mode's time range a muted line says what the estimate is based on
("Based on N completed jobs in the last 90 days, M on this model", or "Rough
guess: no completed jobs to learn from yet"); BASELINE's flat minute has none.

**The wizard keeps its draft.** `NewJobWizard` and `BatchJobWizard` mirror their
state (file(s), parse result, mode, model, destination, step) into an in-memory
store (`store/newJobDraftStore.ts`, `store/batchJobDraftStore.ts`), so a trip to
another page (the Knowledge Base, to fix a file) and back resumes where the user
was. Cleared on a started job or batch, a replaced file and logout; a reload
starts fresh (a `File` cannot be stored). A parse that was still running when the
user left is dropped, a restored model that is no longer offered falls back to
Default, and a restored project keeps its restored area path.

**Amended 2026-11-25 (§11.2.6).** The cards are named **Standard** and **With AI review** and sit side by side from `md`, compact:
radio, name, time range, one line. The live output preview is removed: both modes now build the same tree, so there is no shape
difference left to show. The model-cost chip is removed: "No model cost" became false when Standard started using a model to read the
file and write titles. In the row under the cards, "Both modes use AI to read the file." sits under Standard, and the `Model` picker
sits under With AI review, shown only in that mode. Everything else above (the picker's list, its one factual line, no quality claim,
"Last used", the draft) is unchanged.

#### §11.2.2 — Destination as a breadcrumb, not a field stack

The four destination inputs (team project, area path, iteration path, starting
state) become a single horizontal **path bar** of `.hoverable-row` segments,
each showing a sentence-case `text-meta` key with its icon and the chosen value
beneath. Read left to right, it mirrors how Azure DevOps itself reads.

**Extend `components/DestinationBar.tsx` — do not build this fresh.** The
component already exists (35 lines) and already implements most of the idea: a
bordered `bg-surface-alt` strip, a `Briefcase` glyph in `--color-accent`, a
sentence-case `text-meta` key, the team project in `text-ink-1`, a `›` separator,
the area path in `font-mono text-xs` (the §0.1 identifier rule, already
honoured), and an `InfoTip` explaining that reuse-matching is scoped to that
exact area path. Its own header comment says it was written to be shared by
**both** the wizard and `JobDetail` — but it is currently rendered at exactly
one site, `pages/JobDetail.tsx:737`, and the wizard never imports it. That is
the gap to close.

**Built (§18), partly.** *Correction (2026-11-12): the wizard does not render
`DestinationBar`. It imports only `formatDestinationPreview` from it
(`NewJobWizard.tsx:13`, `:777`) and keeps its own pickers; a code comment there
declines the full bar. `JobDetail.tsx` renders the bar. The shared implementation
therefore covers the one-line preview, not the segmented path bar.*

- The area-path segment's value is `font-mono` (§0.1, identifier rule).
- The **optional** iteration segment, when unset, says **"Project default"** in
  muted words rather than going blank. (It was drawn hatched until 2026-11-13;
  both daily-user reviews read the hatch as a stuck loader. §16.9 now names one
  gradient, the progress fill.) The state chip reads "Work item state: Proposed" so a written
  job's chip is not taken for the job still being a proposal.
- Directly beneath, a **path preview** strip restates the resolved destination
  as one `font-mono` string (`Radar Systems \ Radar Systems\EW Suite \ Rev C ·
  state Proposed`). *Shipped without the one-sentence-of-consequence clause
  this paragraph originally specified* ("Proposed keeps new items out of
  sprint metrics...") — starting state is fetched live per-project from ADO's
  own configurable workflow (`StatePicker.tsx`/`getStates`), an open,
  org-defined list, not a small fixed enum a sentence could safely be written
  for. A destination the reviewer cannot read back is a destination they
  cannot check; that part is built.

#### §11.2.3 — The estimate: measured, not guessed, and still uncapped

**This is a hard rule. Read all of it before changing anything about the ETA.**

`frontend/src/utils/eta.ts` computes **today**:

```
BASELINE: 1 minute, flat
SURVEY:   max(15, 15 + blockCount * 0.5) minutes   — floor only, NO ceiling
```

The 40-minute ceiling that used to sit on the SURVEY branch was **deliberately
removed on 2026-08-05** (`docs/ui-progress-review.md` §1), and that removal
stands. For this product's stated target case — 500+ page documents — a capped
estimate is not imprecision, it is misdirection: an engineer who expects 40
minutes and is still waiting three hours later will cancel a job that was
working correctly the whole time. **Underselling wait time is worse than
overselling it.** The presentation may soften how the number *reads*. It may
never change what the number *is*.

What changes in this revision is **where the number comes from**. It is no
longer a hand-picked formula. It is a least-squares fit over this deployment's
own completed SURVEY runs, blended against a conservative default while there
is not yet enough real data to fit anything. The no-cap rule is untouched.

##### §11.2.3.a — Why the hand-picked formula was reversed, and why it is not being re-tuned

The previous revision of this section specified a static linear formula with
hand-picked coefficients — `raw = 15 + blockCount×0.5 + figureCount×2.0`, then
a `0.85×–1.3×` model multiplier parsed out of the model *name*. Against the
same 682-block / 39-figure document this document uses throughout, it predicted
**434 minutes** on an unknown model and **564 minutes** on `qwen2.5:32b`.

That document is `AirPro_BP_ICD_Revision_0.3.docx`. It really ran, in SURVEY
mode. It **really completed in about 90 minutes.** The formula was wrong by
roughly **5×**, in the intimidating direction.

This is the *second* time a hand-picked constant in this section has been shown
wrong against reality — the first was an audit finding that the mockup's own
displayed placeholder numbers did not match the output of the formula the same
mockup claimed to implement. Two independent falsifications of the same
technique is enough evidence about the technique, not about the constants.
**Therefore this revision does not pick a third set of coefficients from a
single data point.** Fitting `0.5` down to `0.13` because one document came in
at 90 minutes would be exactly the same mistake with a better-looking number:
one observation, no error bars, presented to the user as though it were
knowledge.

The system already has the only thing that can settle this — it runs the real
pipeline, on real documents, and records when each run started and finished.
What it does not do is **write down what the document was**. That is the whole
gap, and §11.2.3.b closes it.

**The name-parsed model multiplier is removed outright**, not re-tuned.
`MODEL_SIZE_PATTERN`, `MODEL_SIZE_SMALL_MAX_B`, `MODEL_SIZE_LARGE_MIN_B`,
`MODEL_SPEED_MULTIPLIERS` and `modelSpeedMultiplier()` are all superseded. The
argument that killed them was already sitting in the previous revision's own
justification: `qwen3:4b` parses as `small` and would earn `0.85×`, and
`llm-client.interface.ts:53-59` records it producing **40+ minute calls**. A
heuristic whose own supporting evidence includes a counterexample is not a
signal. Guessing a model's speed from the characters in its name is strictly
worse than observing how long that model actually took (§11.2.3.d), and
strictly worse than a neutral `1.0×` when it has never been observed at all.

##### §11.2.3.b — What the `Job` row must persist, and where

**Nothing about a job's size is written down today.** Verified, not assumed:
`orchestrator/prisma/schema.prisma`'s `Job` model has no `blockCount`, no
`figureCount` and no `model` column; `blockCount`/`figureCount` are computed
transiently in `jobs.controller.ts`'s `preview()` handler and thrown away with
the HTTP response; and `SubmitJobInput.model` carries a comment
(`jobs.service.ts:43`) that says so in as many words — *"Per-job LLM model
override (SURVEY only). Not persisted on the Job row."* A duration can be
computed for a finished job; nothing correlates it with what was processed.

**Five new nullable columns on `Job`.** All nullable, following the same
convention `userId`, `warnings` and `figureDescriptions` already use in this
model — historical rows predate the column and must keep loading, so the
absence of a value is data ("this job is not a usable sample"), never an error.

```prisma
// Document size as measured by ingestion's own parse, persisted so a
// finished job can be used as a real training sample for the wizard's
// ETA (§11.2.3.c) -- previously these were computed for /jobs/preview's
// response and thrown away, leaving no way to correlate a job's actual
// duration with what it actually processed. Written by pipeline.worker.ts
// from the SAME CanonicalDoc the pipeline goes on to level, never from a
// client-supplied number. Nullable: historical jobs predate this column,
// same convention as warnings/userId/figureDescriptions.
blockCount   Int?
figureCount  Int?
// The EFFECTIVE model this job ran under -- job.model ?? the orchestrator's
// configured default, i.e. the value pipeline.worker.ts already resolves at
// its `const model = job.model ?? deps.defaultLlmModel` line, not the
// possibly-empty per-job override. The override alone would record `null`
// for every job that used the default and make the largest, most useful
// cohort invisible to the per-model adjustment. Always null for BASELINE,
// which runs no model at all. Nullable: historical jobs predate this column.
model        String?
// Real pipeline wall-clock boundaries, in the ONE interval the wizard's
// estimate actually predicts: from the worker picking the job up to the
// diff being ready for review. Deliberately NOT createdAt -> completedAt --
// see §11.2.3.b's "what interval" note; completedAt is set only by
// confirm(), so that span includes unbounded human review time.
startedAt    DateTime?
diffReadyAt  DateTime?
```

**Where they are written: the pipeline worker, not the submit handler.** The
brief for this section assumed job-creation time. That is the wrong place, and
the code says why:

- **At submit, the counts are not in hand.** `JobsController.submit()` receives
  a file buffer and form fields. It has no block or figure count. It could
  accept them from the client — the wizard *did* call `/jobs/preview` a moment
  earlier — but those numbers would then be client-supplied and unverified,
  attached to a file the server never re-checked. A user could submit document
  A with document B's counts, or any number at all, and poison the fit for
  every other user. The alternative, having `submit()` call
  `ingestionClient.ingest()` itself, buys trustworthiness by paying a full
  parse — including figure extraction on a large PDF — synchronously inside
  the upload request, and then paying it *again* in the worker.
- **At the worker, they are already there, for free.** `pipeline.worker.ts`
  already awaits `deps.ingestionClient.ingest(...)` and holds the resulting
  `doc`; it already reads `doc.figures` to build `figureDescriptions`.
  `doc.blocks.length` and `doc.figures.length` are two property reads on an
  object it has anyway. It already resolves the effective model at
  `const model = job.model ?? deps.defaultLlmModel`. And it already issues a
  `prisma.job.update` at the `status: 'running'` transition and another at the
  `status: 'diff_ready'` transition — the exact two moments the timestamps
  belong to. **The entire change is added fields on updates that already
  happen. No new query, no new parse, no new round trip.**

So: `startedAt` **and `model`** join the `{ status: 'running' }` update;
`blockCount`, `figureCount` and `diffReadyAt` join the `{ status: 'diff_ready',
… }` update that already writes `warnings`, `kbCitations` and
`figureDescriptions`. **`model` is deliberately written at `running`, not
`diff_ready`** — this deviates from an earlier draft of this section, which
put it at `diff_ready` alongside the other three. A job that fails mid-`/level`
(the longest, most failure-prone stage) never reaches `diff_ready` at all, so
that placement would leave every such job's `model` permanently null — and a
later resubmit of exactly that job (the one a user is most likely to want to
resubmit) would silently drop the override it's supposed to preserve. Both
`job.model` and `deps.defaultLlmModel` are already in scope at the earlier
`running` transition, so moving the write costs nothing. See §18's ledger for
the closed-migration record of this deviation.

**What interval — and why `completedAt` is the wrong end of it.** This is the
single most important correction in this section, and it invalidates the
obvious implementation. `Job.completedAt` is set in **exactly one place** —
`jobs.service.ts:1201`, inside `confirm()`, alongside `confirmedAt` — a fact
`job-retention.service.ts:16` already states in its own comment
(*"`completedAt` is only ever set on confirm()"*). `confirm()` runs when a
**human clicks approve**, after reading the diff. `completedAt - createdAt`
therefore measures *pipeline time + however long the reviewer took*, and a
reviewer may take three minutes or three days. Fitting a document-size
regression on that quantity would be fitting human lunch breaks. It would also
be systematically biased upward, which the range presentation would then
faithfully render as a confident, terrible number.

The interval the wizard's card is actually promising is **"how long until I can
review this"** — submit to `diff_ready`. Hence `diffReadyAt`.

`startedAt` is separate from `createdAt` for the matching reason at the other
end: a job sits in BullMQ until a worker frees up, and queue wait scales with
*system load*, not with the document. Fitting on `diffReadyAt - startedAt`
models the work; `startedAt - createdAt` is a real part of the user's wait but
belongs to a different question (queue depth), and folding it in would smear
load noise into coefficients that are supposed to describe documents. Note this
honestly rather than hiding it: on today's single-user deployment queue wait is
effectively zero, so the two definitions currently agree; if that stops being
true, the card gains a queue term, it does not quietly redefine this one.

**Sample eligibility is `diffReadyAt IS NOT NULL`, not `status = 'succeeded'`.**
A second correction with real consequences. Because `succeeded` is only ever
reached through `confirm()`, filtering on it would discard every job whose diff
was **rejected** — even though that job ran the full pipeline and produced a
perfectly valid duration measurement. Rejection is a judgement about the
*output*, not about how long the machine took. Excluding those runs would throw
away real samples in a system that has almost none, and would bias the
remaining set toward documents the model happened to handle well.

**One live bug this exposes, worth fixing alongside:** `JobsService.resubmit()`
reconstructs a `submit()` call from the stored `Job` row and **does not pass
`model`** — the field is simply absent from its argument object. A resubmitted
job therefore silently reverts to the default model, which is a bug today
(before any of this) and becomes a data-integrity bug afterwards, since the
`Job` row would record a model the user did not choose. Once `model` is
persisted, `resubmit()` has the value available and must pass it through. This
is a real defect found while verifying this section, not a consequence of it.

##### §11.2.3.c — The computation: ordinary least squares, shrunk toward a conservative default

This stays a **pure, deterministic computation.** No LLM is asked to guess a
duration. It is a database aggregation followed by arithmetic that fits in a
screen, and it is fully specified here.

**Sample set.** SURVEY jobs only (BASELINE has no estimate to fit — §11.2.3.e),
with `diffReadyAt` and `startedAt` both non-null and `blockCount` and
`figureCount` both non-null, ordered newest first, limited by **both** a
trailing window of `ETA_WINDOW_DAYS = 90` **and** a cap of
`ETA_WINDOW_MAX_SAMPLES = 50` — whichever admits fewer rows.

*Why 90 days:* infrastructure moves. A GPU swap, an Ollama upgrade, a different
default model — each invalidates older timings, and none of them announces
itself to this code. A quarter is long enough for a low-volume deployment (this
one) to accumulate a usable `n`, and short enough that last year's hardware
stops anchoring today's estimate. Old data **fades**; it is never permanently
authoritative. *Why the 50-cap on top:* one busy week must not outvote the
three quieter months around it.

A consequence to accept rather than engineer around: if the deployment goes
quiet for a quarter, `n` decays back toward zero and the estimate drifts back
to the conservative default. That is correct — a stale fit is worse than an
admitted absence of data — and the shrinkage below makes it a slope, not a
cliff.

**The fit.** For each sample `i`, let `y_i` be the observed duration in minutes
(`(diffReadyAt - startedAt) / 60000`), `b_i` its block count, `f_i` its figure
count. Fit

```
y ≈ a + β·b + γ·f
```

by ordinary least squares. With three unknowns this is one 3×3 linear system —
the normal equations `(XᵀX)·θ = Xᵀy`, written out in full:

```
| n     Σb     Σf   |   | a |     | Σy   |
| Σb    Σb²    Σbf  | · | β |  =  | Σby  |
| Σf    Σbf    Σf²  |   | γ |     | Σfy  |
```

Six sums and three cross-sums, accumulated in a single pass over the rows, then
a 3×3 solve by Cramer's rule or plain Gaussian elimination. **No matrix library,
no ML dependency, no iterative solver.** Any backend engineer can implement this
from the block above in about forty lines.

**Three guards, in order.** OLS on real data can and will produce nonsense here,
and the failure modes are predictable enough to name:

1. **Singular / near-singular system.** If `|det(XᵀX)|` is below a relative
   epsilon, there is no unique solution — every sampled document was
   effectively the same size, or worse, `f` is a near-perfect linear function of
   `b`. That second case is not hypothetical: **bigger documents have more
   figures**, so `b` and `f` will be strongly collinear in almost any real
   sample, and collinear inputs make the individual coefficients wildly
   unstable even when the fit as a whole is fine. Treat the 3-parameter fit as
   unavailable and fall to guard 2.
2. **Any coefficient non-positive** (`β ≤ 0`, `γ ≤ 0`, or `a < 0`). More blocks
   cannot mean less time; a negative intercept is a fit extrapolating through
   the floor. This is the specific pathology small samples produce, and it must
   never reach a user. Fall back to a **two**-parameter fit on a single work
   term: let `u_i = b_i + r·f_i`, where `r` is the figure-to-block ratio the
   bootstrap below itself asserts (`BOOTSTRAP_FIGURE_BLOCK_RATIO`, derived from
   the two constants rather than written out as a literal — Part B moved the
   block weight and deliberately left the figure weight alone, so `r` is no
   longer the 4 this section used to spell out). The *ratio* claim — a figure is
   a separate vision call, a whole round trip on a slower modality — survives
   the reversal of the *scale*. Fit `y ≈ a + μ·u`. A 2×2 solve is far more
   stable under collinearity and is still entirely data-driven.
3. **The 2-parameter fit also degenerate** (`μ ≤ 0`, or fewer than 2 distinct
   `u` values). Then there is no usable fit at all: treat the effective sample
   count as **0** and return the bootstrap unmodified.

**The bootstrap default.** Used alone when `n = 0`, and blended in whenever `n`
is small:

```
bootstrap(b, f) = BOOTSTRAP_BASE_MINUTES
                + b × BOOTSTRAP_MINUTES_PER_BLOCK
                + f × BOOTSTRAP_MINUTES_PER_FIGURE
```

| Constant | Value | Why |
|---|---|---|
| `BOOTSTRAP_BASE_MINUTES` | `10` | Fixed per-run overhead that does not scale with the document: upload, parse, the area-path backfill check, the work-item-type catalog fetch. |
| `BOOTSTRAP_MINUTES_PER_BLOCK` | `0.175` | Calibrated so the one document whose real duration is known lands near it (`0.10`), then re-derived ×1.75 for Part B's three-stage per-branch generation — see the recalibration paragraph below. |
| `BOOTSTRAP_MINUTES_PER_FIGURE` | `0.40` | ~`2.3×` the block weight (it was `4×` before Part B raised the block side alone). The **ratio** is the surviving claim from the previous revision: a text block is one span of an already-batched text pass, a figure is a separate vision-model call. Its current value is *derived* from these two constants, never re-typed. |

Calibration, shown in full so the next session can check it rather than trust
it — the 682-block / 39-figure document that really ran in **~90 minutes**,
under the pre-Part-B pipeline it was measured on:

```
10 + 682×0.10 + 39×0.40  =  10 + 68.2 + 15.6  =  93.8 min
```

93.8 against a real 90 — **4% high**, which is the correct direction to be wrong
(§0.1: underselling is worse than overselling).

**Part B recalibration.** Part B split SURVEY's per-branch generation from one
LLM call into three ordered stages (skeleton → whole-document figure/table
mapping → content authoring), so that same document now costs meaningfully more.
Not 3× more, though: decode — the dominant term — is *split* between stages
rather than repeated, while prefill is paid ~3× and two new document-wide
barriers replace what used to be end-to-end branch parallelism. That works out
to ~1.6×, rounded up to **1.75×** for the barrier effect and for §0.1's
direction-to-be-wrong-in. Hence `0.10 → 0.175`, and the same document projected
forward:

```
10 + 682×0.175 + 39×0.40  =  10 + 119.35 + 15.6  =  145.0 min
```

`BOOTSTRAP_MINUTES_PER_FIGURE` deliberately does **not** move: the per-figure
cost is vision captioning, which happens during parse and which Part B never
touched, and the new mapping stage batches per *branch*, not per figure. That
145 is a projection, not a measurement — the self-tuning fit is what replaces it
with real numbers. No pipeline-version column was added to discriminate pre- and
post-Part-B samples: the 90-day / 50-row window already exists for exactly this
class of regime change, and while post-Part-B samples are few the shrinkage
holds most of the weight on this (now higher) bootstrap, so the transient errs
high rather than low.

**These three constants are explicitly not knowledge.** They are one document's
worth of calibration, wearing the shape of a formula. They must be commented as
such at their definition — *unvalidated, single-observation, used only until
real data exists* — and they are the one thing in this section that a future
revision may adjust without ceremony, because nothing is claimed for them. They
are load-bearing **right now**: the account reset wiped every historical job, so
`n = 0` is the literal current state of this deployment and the bootstrap is
what every user sees until the first SURVEY run finishes.

**The blend.** Never a threshold, never a cliff:

```
w         = n / (n + ETA_SHRINKAGE_K)
estimate  = w × fitted(b, f) + (1 − w) × bootstrap(b, f)
```

with `ETA_SHRINKAGE_K = 8`. *Why 8:* three unknowns need more than three points
to mean anything; at `n = 8` there are five residual degrees of freedom, which
is the point at which a fit stops being an interpolation of its own inputs — and
`n = 8` is also exactly where this blend hands real data half the weight. At
`n = 24` the bootstrap still holds 25%. At `n = 2` it holds 80%, so a
two-sample "regression" cannot move the number much, which is the entire point.
`n` here is the **effective** count after the guards above: a rejected fit
contributes `n = 0`, not a silent pass-through.

**The per-model adjustment.** Once a specific model has real history, compare
what it *did* against what the formula *said*:

```
ratio_m    = mean over that model's samples of ( y_i / estimate(b_i, f_i) )
w_m        = n_m / (n_m + ETA_MODEL_SHRINKAGE_K)
adjusted_m = clamp( w_m × ratio_m + (1 − w_m) × 1.0 , 0.5 , 2.0 )
```

with `ETA_MODEL_SHRINKAGE_K = 5`. *Why 5 and not 8:* this estimates a **single**
scalar, not three, so it earns trust faster — but one lucky run still must not
swing it, and at `n_m = 1` the ratio carries only 1/6 weight. **A model with no
history gets exactly `1.0` — neutral, not a guess.** That is the direct
replacement for the deleted name-parsing heuristic, and it is better in both
directions: it uses observation where observation exists, and it declines to
invent where it does not.

The `[0.5, 2.0]` clamp bounds **one multiplicative input** against a single
pathological sample. It is emphatically **not** a cap on the estimate — §16.21
is intact, the estimate itself has no ceiling, and this bound sits at the same
place in the pipeline (and for the same reason) as the previous revision's
bounded model multiplier.

**The final value:**

```
E = max(SURVEY_MIN_MINUTES, estimate(b, f) × adjusted_m)
```

`SURVEY_MIN_MINUTES` is still applied **last**, so a `0.5×` model adjustment
cannot drag a small document to nothing. It was 15 until 2026-11-13 and is now
**2**: at 15 the estimator returned the same 15 minutes (11-19) for 8, 50 and 200
blocks, hiding the fit's own answer, while an 8-block file ran in about 5. The 2
is a judgement (a run always parses and makes at least one model call), not a
measured value, and sits well below anything the fit produces for a real
document. It is a floor, never a ceiling: there is still no last operation
ceiling, and there never will be.

##### §11.2.3.d — This is a server computation with an API in front of it

**The frontend performs no arithmetic.** It receives numbers and formats them.
This is not a style preference: the sample set is a Postgres aggregate over
every user's jobs, and the browser has neither the rows nor any business
holding them.

Two surfaces, because the wizard needs the number at two different moments:

**1. `POST /jobs/preview` — extended, no new round trip.** It already parses the
file and already returns `blockCount`/`figureCount`; it gains an `estimate`
object computed from those same counts, for the mode and model currently
selected (on first render: SURVEY, model unset).

**2. `GET /jobs/estimate?blockCount=&figureCount=&mode=&model=` — new, cheap.**
The reviewer can change the mode toggle or the model dropdown *after* the file
is parsed, and re-uploading a 40 MB PDF to re-price it would be absurd. This
endpoint takes the already-known counts as query parameters and runs only the
aggregate + arithmetic — no file, no parse. It is the only new route this
section requires.

Both return the same object:

```jsonc
{
  "mode": "survey",
  "estimateMinutes": 145.0,    // E, uncapped
  "lowerMinutes": 108.8,       // E × 0.75, server-applied
  "upperMinutes": 181.3,       // E × 1.25, server-applied
  "basis": "bootstrap",        // "bootstrap" | "blended" | "fitted"
  "sampleCount": 0,            // n, after the §11.2.3.c guards
  "modelSampleCount": 0,       // n_m for the requested model
  "modelAdjustment": 1.0,      // adjusted_m, for the tooltip
  "windowDays": 90
}
```

`basis` is not decoration — it is what the scope chip's copy switches on
(§11.2.3.e), so honesty about provenance is carried in the payload rather than
re-derived in the view. `sampleCount` is reported **after** the guards, so a
rejected fit reports `0` and says `bootstrap`, never `fitted` with a number the
guards threw away.

The range multipliers `0.75` / `1.25` move **server-side** with this change.
They are properties of the estimate's uncertainty, not of its rendering, and
splitting them across the wire was how the previous revision ended up with a
frontend constant nobody could audit against the value it modified.

**Caching:** the aggregate changes only when a job reaches `diff_ready` —
minutes to hours apart. Cache the solved coefficients in memory with a 60-second
TTL so flipping the model dropdown does not re-scan the table per keystroke. The
counts are per-request; only the fit is cached.

**Everything above lives in the orchestrator** (it owns the database). It must
not be reimplemented as a client-side query, a shared package that reaches for
Prisma from the browser bundle, or a duplicate copy of the arithmetic in
`eta.ts` "so the UI can be responsive." `eta.ts` keeps `formatEtaMinutes` and
gains `formatEtaRange`; it loses `computeEtaMinutes` entirely.

##### §11.2.3.e — Presentation

The wizard's cost card shows **the number and its scope. Nothing else.** The
calibrated band, its axis and tick labels, the BASELINE comparison diamond, the
legend and the derivation paragraph specified two revisions ago remain
**removed** — not collapsed, not behind a toggle, not de-emphasised. That
decision was about visual complexity and is independent of where the number
comes from; it survives this revision unchanged. The only thing a reviewer needs
from this card is how long they will be waiting.

**BASELINE stays flat, and stays flat *deliberately*.** `BASELINE_FLAT_MINUTES
= 1`, no fit, no history, no sample query. BASELINE runs **no model at all** —
the fact `ingestion-http.client.ts:11` records ("BASELINE never touches an
LLM") — so it performs no vision call per figure and selects no model. A fit
over figure counts and model names would be modelling work that does not happen.
This is the same reasoning as the previous revision and it is unaffected by the
change in method: the server returns the flat value for `mode=baseline` and
skips the aggregate entirely.

**Amended 2026-11-25.** Standard now uses a model twice: the file study on the new-job page (before Start, so not in the job's time) and
one batched pass that writes short requirement titles. It still makes no vision call and has no per-figure cost, so the flat minute
stands; "runs no model" no longer does, and is not said in product copy.

**Permitted (presentation):**

- Render a **range** rather than a single figure, from the server's
  `lowerMinutes` / `upperMinutes`, both passed through `formatEtaMinutes()` so a
  large value reads `1h 57m`, not `117 min`. **This helper does not exist and
  must be written from scratch** — `eta.ts` exports exactly two functions today
  and there is no range helper at any layer. It is now purely a *formatter*:
  `formatEtaRange(lowerMinutes, upperMinutes): { lower: string; upper: string }`,
  taking two server-provided numbers rather than deriving them.
- Frame it with the word "typically" — `1h 10m – 1h 57m` `typically, once it
  starts` — so the number reads as an expectation, not a promise.
- Set the numerals in `text-metric font-mono tabular-nums` and the unit in
  `text-xs text-ink-3`, so the range is calm rather than alarming.
- Show a **scope chip**, and switch its copy on `basis`. The chip can no longer
  claim a fixed rate per block or figure — there is no longer a fixed rate — so
  it names the inputs *and* the evidence behind them:

  | `basis` | Chip copy |
  |---|---|
  | `bootstrap` (`n = 0`) | `SURVEY · 682 blocks, 39 figures · no completed runs yet` |
  | `blended` / `fitted` (`n > 0`) | `SURVEY · 682 blocks, 39 figures · from 12 previous SURVEY runs` |
  | BASELINE, any basis | `BASELINE on 682 blocks · no model runs` |

  The counts stay, because they are still what the number is computed *from*
  and the reviewer must be able to see that a bigger document costs more. What
  is added is `n`, because under this design `n` is the difference between a
  measurement and a placeholder, and the reviewer is entitled to know which one
  they are looking at. The model name **leaves the chip**: it no longer always
  affects the number (`modelAdjustment` is exactly `1.0` for an unobserved
  model), and naming an input that had no effect is the same false attribution
  the BASELINE row has always avoided. It moves into the tip, where its actual
  influence can be stated.

- Give the chip an `InfoTip` that states, in one breath: that the estimate comes
  from this deployment's own completed runs and improves as more finish; that
  with no history yet it falls back to a conservative default; that a figure
  costs more than a block because each is a separate vision call; and that a
  range is shown because a single number this far out would be false precision.
  When `modelSampleCount > 0` it also names the model and its observed
  adjustment. The "why" lives in the hover; it does not disappear, and it does
  not get a paragraph on the card.
- A one-line note under the range **only in the `bootstrap` case** — "the first
  few runs use a conservative default" — because that is the state where the
  number is weakest and the user has no other way to learn it.

**Forbidden:**

- **Clamping the estimate, at any layer.** Not in the orchestrator's
  computation, not in the API response, not in `NewJobWizard.tsx`, not in a
  `Math.min` anywhere between them. A data-driven number can grow arbitrarily
  large for a genuinely enormous document, and that is the number the user gets.
  The removed 40-minute cap is not permitted to return in a new coat because the
  number now has a regression behind it — a fitted value that is then clipped is
  a lie with better provenance. The **only** bounded quantity is
  `adjusted_m ∈ [0.5, 2.0]` (§11.2.3.c), and it is bounded to protect the
  estimate from one bad sample, not the user from a big number.
- **Clamping any single input's contribution independently** — a ceiling on the
  figure term, on the block term, or on `blockCount` before it enters the fit.
  Same failure as the 40-minute cap: a huge document reporting a number a
  smaller document could also produce.
- **Guessing a model's speed class from its name.** No size regex, no substring
  heuristics ("it says `mini`, so it's fast"), no provider-name assumptions, no
  defaulting to fast because most local models are small, and no defaulting to
  slow to be "safe." A model with no observed history is exactly `1.0×`. Neutral
  is the honest answer and it is the only permitted one. This is the same rule
  as the previous revision reached by a better route: it used to be the fallback
  *inside* a name-parsing heuristic; it is now the whole behaviour, because the
  heuristic is gone.
- **Fitting on `completedAt`.** §11.2.3.b. It measures human review latency and
  will look completely reasonable while being wrong.
- **Filtering the sample set on `status = 'succeeded'`.** §11.2.3.b. It silently
  discards every rejected job's perfectly valid duration.
- **Any client-side re-derivation of the estimate**, including a "quick local
  approximation while the request is in flight." Show the previous value, or
  show nothing. Two formulas is how the last one drifted from its own mockup.
- **A band, axis, tick scale, comparison marker, or legend on the cost card.**
  The apparatus is gone and the fixed-axis rule that governed it went with it.
  Do not re-derive a chart from this section's history; a future revision that
  wants one argues for it from scratch.
- **Hardcoded time strings anywhere in the UI.** Unchanged by this revision and
  still a live bug — it is a *separate* defect from where the number comes from,
  and it is **wider than one file**. Every site below states a time figure that
  no formula produced, and five still carry the *removed* 40-minute cap:

  | Site | String, verbatim | Problem |
  |---|---|---|
  | `components/ModeCards.tsx:11` | `estimate: '≈ 3–5 min · no model cost'` | Contradicts `BASELINE_FLAT_MINUTES = 1`. |
  | `components/ModeCards.tsx:15` | `description: '… 15-40+ min on real documents.'` | Dead cap, in the mode picker's own body copy. |
  | `components/ModeCards.tsx:16` | `estimate: '≈ 15–40 min · uses your model quota'` | Dead cap, on the very control the reviewer uses to choose. |
  | `pages/NewJobWizard.tsx:312` | `Alert`: `'SURVEY mode can run 15-40+ minutes depending on document size.'` | Dead cap, shown the instant SURVEY is selected. |
  | `pages/NewJobWizard.tsx:347` | `InfoTip`: `'… which scales with document size -- typically 15-40+ minutes.'` | Dead cap, in the tooltip attached to the real estimate. |
  | `components/ProgressBanner.tsx:208` | `InfoTip`: `'… typically 15-40+ minutes for a real document.'` | Dead cap, on the running-job screen, where the wait is already happening. |
  | `utils/labels.ts:122` | `JOB_STATUS_LABELS.running.description`: `'… SURVEY can take 15-40+ minutes.'` | Dead cap, in a shared label map reused across the jobs list and detail header. |

  **Fix:** none of these may carry a time figure. `MODE_COPY` drops `estimate`
  entirely and the mode card's cost row reads the server's range; the prose
  sites state the *shape* of the cost ("scales with document size — figures
  dominate, because each is a separate vision call") and let the computed range
  carry the number. Grep for `15-40`, `15–40` and `3–5` before closing this.
- Any **illustrative number copied out of the mockup or out of this section.**
  `145 min` → `1h 49m – 3h 1m` is what the *bootstrap* gives for the
  682-block / 39-figure document, and it stops being the answer the moment the
  first real SURVEY run finishes. (It read `93.8 min` → `1h 10m – 1h 57m` until
  Part B's recalibration above — which is the point.) The computation is the specification; every
  number rendered anywhere comes out of it at runtime.

**Tests.** `utils/eta.test.ts` shrinks: `computeEtaMinutes` no longer exists
there, so its coefficient, multiplier and floor cases move server-side. What
remains on the frontend is `formatEtaMinutes` (unchanged) and `formatEtaRange`
formatting two server-provided numbers, including the degenerate
`lower === upper` case. Note that the existing test file carries a now-false
comment at `eta.test.ts:16-18` — *"a real ~682-block document's true estimate is
well over 300 minutes"* — which is precisely the claim §11.2.3.a reversed; it
must be corrected, not just deleted with the assertion around it.

The new server-side suite covers: the bootstrap returned exactly when `n = 0`;
the blend weight at `n = 8` being 0.5 within float tolerance; a fit with a
negative coefficient falling to the 2-parameter form; a singular system falling
all the way to bootstrap and reporting `basis: "bootstrap"`, `sampleCount: 0`;
the floor surviving a `0.5×` model adjustment on a one-block document; a large
document producing a value well above 40 minutes with **no** clamp anywhere;
`modelAdjustment === 1.0` for a model with zero samples; a per-model ratio from
one sample moving the estimate by no more than 1/6 of its distance from `1.0`;
jobs outside the 90-day window being excluded; and **rejected jobs with a
non-null `diffReadyAt` being included** — the §11.2.3.b regression that a
`status = 'succeeded'` filter would silently reintroduce.

#### §11.2.3.f — Knowledge-base readiness (SURVEY only)

**Files:** `components/KbReadinessStrip.tsx`, rendered by `pages/NewJobWizard.tsx`
in a `SectionCard` titled "Knowledge base" under the mode cards, **only when
SURVEY is selected** (BASELINE never reads the KB).

A user must learn *before* starting whether grounding is on. The strip shows
`N files · M chunks` counting **only files known to hold vectors** (a file with no
stored chunk count, an older ingest, is not vouched for and is never counted as
ready; if every file is like that the chip reads "N files · chunk count unknown"),
and the SharePoint state (`SharePoint connected` / `token expired` / `can't reach
SharePoint` / `not connected`, with "adding files will fail" where it matters).
An empty KB reads "Your knowledge base is empty — this run won't be grounded
against your standards." Files whose chunk count is `0` read "N files have no
vectors and cannot ground this run", files with no stored count read "N files
have no stored chunk count, so they may not ground this run", and the
re-ingest instruction ("Re-ingest it/them in Knowledge Base (SharePoint folder).")
is said **once**, after the last file warning. The link "Fix in Knowledge Base"
(followed by the plain text "Your draft is kept.") appears **only when something
needs fixing**. The strip also appears on step 3 under "Your knowledge base". It is
**informational only**: it never disables `Start job`, and a failed lookup
degrades to "Couldn't check your knowledge base right now." — never to a false
"healthy."

Step 3 also offers "Write it again" for the optional AI summary. The button stays
mounted and is `aria-disabled` (not `disabled`) while a summary is being written,
because a natively disabled button drops keyboard focus.

**Revised 2026-11-19.** The SharePoint problem is said once, as the chip ("SharePoint token expired", "can't reach SharePoint"); the
extra "adding files will fail" sentence under the chip is removed. Step 3's document overview shows four to five lines: the definition
line and the "no AI was used" line are dropped (the structure line and the `No …` lines stay).

#### §11.2.4 — Footer

`Back` (outline) and `Start job` (primary, with the `Activity` glyph). The
`Start job` button is **not** the `cta` variant and never carries `signal` —
starting a job writes nothing to ADO. `signal` belongs only to the confirm-to-ADO
step much later in the flow (§16.7).

#### §11.2.5 — Step 2 layout rule (prescribed; not yet built — §18.1)

**Evidence (2026-11-12, live run at 1440×900 and 1920×1080).** The right column was 2.1–2.6× taller than the
left (three blocks for BASELINE, five for SURVEY), leaving 460–650 px empty under the left column. The primary
action sat below the fold in both modes, and at 1920×1080 for SURVEY. The estimate appeared in two cards. No
file name or "Change document" control was on the step, although §11.2 specifies the document strip.

**The rule.** The two columns have different jobs, and a block's column follows its job:

- **Left: the decision path, in the order an engineer decides.** (1) "How should it read the document?" — the
  two mode cards, each keeping its per-mode range so the two can be compared; the model picker stays inside the
  SURVEY card (§11.2.1). They stay stacked: side by side would leave each card about 300 px at 1440 px, too narrow
  for its "What lands in Azure DevOps" example (revisit only if measured width allows). (2) "Where do the items land?" — team
  project and area path. (3) **More options**, collapsed: iteration, starting state, duplicate scope. The
  collapsed line shows the current values (`Iteration: project default · State: Proposed · Duplicates: this
  area path and below`), so a folded choice is never an unknown one. The question headings sit on the canvas,
  not inside cards, so the mode cards are the only cards (§16.15).
- **Right: a quiet summary rail, `lg` and up, sticky.** It reads back what was chosen and holds the action:
  the document strip (file icon, name, `font-mono` counts, ghost **Change document**), mode and model, the
  resolved destination as one `font-mono` string, **one** estimate (the selected mode's range, "typically",
  the basis line, the `InfoTip`), one knowledge-base readiness line (SURVEY, §11.2.3.f), the §0 safety line,
  then Back and Continue / Start job. The rail's range is a read-back of the number the selected mode card
  shows — one number, two presentations, never two computed figures.
- **No warning tone for the normal case.** The "SURVEY scales with document size" sentence is not an `Alert`
  with `warning` colour: a cost that is the ordinary result of choosing SURVEY is information (§11.3.2 applies
  the same rule to waiting). The sentence moves into the estimate's `InfoTip`.
- **The primary action is above the fold at 1440×900 in both modes** (measured on 2026-11-12: Start job at
  y=570 of 900 for BASELINE, Continue at y=539 for SURVEY; before, y=1062 and y=1235). Below `lg` the rail
  stacks after the decision path and the actions come last.
- **A disabled primary action says why.** The destination it needs can sit below the fold on the left, so the rail
  states what is missing ("Choose a team project and an area path to continue.") until it is filled in.

**Revised 2026-11-19 (say each thing once).** (1) The estimate is shown **twice at most**: the selected mode's range on its card and the
same number in the rail. The "SURVEY · n=23" basis chip and its second `InfoTip` on the card are removed; the basis ("Based on N jobs") is
said once, beside the rail's number. (2) **The "What lands in Azure DevOps" example is generic.** It is labelled "Example" and uses
placeholders, never a realistic clause, section number, unit or score (`1.1 The system shall <requirement text, copied word for word>.` for
BASELINE; a `<short title>`, `The system shall <the requirement, rewritten as a clear "shall" statement>.` and `from §<section>` for SURVEY),
because a realistic-looking sample is read as real output. §11.2.5's rule that an example stays is kept; only its content changes.
(3) The sticky Start bar is styled as the Write bar's dock (§11.6: `z-10`, full border, `shadow-dock`) so content does not show through it.

**Revised 2026-11-25 (§11.2.6).** The mode cards sit side by side (the example that needed the width is gone, §11.2.1). The document
strip moves out of the rail to under the page title. The rail holds "This run" (mode, where it lands, the time) and "What it will build".

#### §11.2.6 — One page: what was read, the decisions, and what it will build (built 2026-11-25)

**Why.** Both modes now study the file with a model before the job starts (the owner's decision of 2026-11-25), and the study proposes
structure changes the user must decide. A second step for one mode, and a way to skip the study, no longer fit.

**Files:** `pages/NewJobWizard.tsx`, `components/FileStudyPanel.tsx`, `components/AboutFilePanel.tsx`, `components/BuildPreview.tsx`,
`utils/buildPreview.ts`, `components/ModeCards.tsx`, `ui/Dialog.tsx` (`placement="right"`). The reading comes from the pre-study response's
`details.reading` (ingestion `app/study/reading.py`).

**Order, one page in both modes:** page title → a thin file strip (icon, name, `font-mono` counts, ghost "Change document") → "What was read
from the file" → "How should it read the document?" → "Where do the items land?" → "More options" → the sticky Start bar. Section headings
sit on the page, not in cards; the decision list and the mode cards are the only bordered items (§16.15).

- **While the study runs** the section is "Studying the file": one sentence and the three things it does, in a `role="status"` region, with the
  elapsed time outside it ("1:05 so far · Start waits for it"). The list says what happens; it does not tick off steps, because the server
  reports none and a tick would be a guess. Start is disabled with "Start waits for: …" beside it. Mode and destination stay editable.
- **No "Stop waiting".** The study is required: the tree is built by what it learned.
- **No model, no start.** When the study was skipped for want of a model, Start is disabled and the bar says "An AI model is needed to read
  the file, in both modes. Connect a model, then read the file again.", with "Read the file again".
- **A failed study holds Start too (2026-11-26).** The section becomes "The file could not be studied": one warning with the cause in plain
  words (the server's reason when it gives one, never its bare "Internal server error"), "Try again. If it keeps failing, choose a faster
  model or ask your administrator.", and a "Try again" button; the bar says "Start waits for the file study. Try again above." It replaces
  the old fallback card, which no longer appears for a failed study.
- **When it is read:** a check mark, "Read as <kind>", and one `tabular-nums` line of counts (`121 requirements · 120 with IDs · 10 Epics ·
  25 Features`, counted as the job will build them, a removed level taken off); a ghost "About this file" button. Then the study's changes
  to the file's structure, if any: a header "N changes to the file's structure · M undone" with "Applied unless you undo them before
  Start.", and one row per change, said as done ("Renamed “Requirements” to “Vireo Television Set (VTS)”", "Removed the level “General”")
  with a "Why?" that opens the reason in place and an outline **Undo** (`RotateCcw`); an undone row reads "Kept “General” as the file has
  it" with **Apply again**. Changes apply by default (owner rule R4, 2026-11-26, replacing "a decision never applies itself"); the user's
  undos are saved with the rulebook on Start.
- **What the tree never has (owner rules, 2026-11-26), whatever the file:** a Feature or Requirement without a parent (R1: code completes
  the ladder, then AI places each such item among the parents code offers, reported as "Placed by AI"); an Epic or Feature with no
  requirement below it that the file does not state (R2: its text goes into the item above as context; a placeholder such as "None." or an
  empty section is left out and listed; one the file states with content, such as a Feature holding Test Cases, is kept and marked "No
  requirement under it"); a generic container level left in place (R3: renamed or removed by the study); a title over 255 characters (R6:
  AI names it, or it is cut after a whole word with "…", the full text kept in the description). Same-type nesting stays allowed (R5).
- **"About this file"** is a dialog sliding in from the right (full screen on a phone) holding all the detail: how it was read (kind, cover,
  the context kept as the top Epic's description), requirements and IDs (the code shape, that the code becomes the Customer ID), examples
  with "↳ under …", what was left out with page ranges, and what was fixed automatically. It has no tree.
- **The rail** (`lg` and up, sticky): "This run" (mode, where it lands, the time), then "What it will build": the Epics and Features with
  their requirement counts, recomputed as changes are undone or applied (a rename in `accent-ink`, a removed level gone with its children
  moved up, an undone change marked "as in the file" in `text-xs text-ink-3`), a footer with the totals and any removed level. The list scrolls inside its card (`max-h`, not a clipped
  box: rows keep `min-h`). Hidden while the study runs. Once a project is picked, each row's type icon is the project's own Azure DevOps
  icon and colour (`GET /ado/work-item-types`, through the real type names), exactly as the review tree draws it; before that, and when
  the catalog cannot be read, the built-in icons (owner finding, 2026-11-26).
- **The Start bar:** one row: Back, then one column holding what Start waits for (the destination still missing, the reading, the
  missing model) above the §0 safety line, then "Looks right — start job" (primary, `Activity` glyph, never `signal`). On a phone the column
  drops under the two buttons, so they share a row. A large With AI review run still asks first (§11.1b).

**Changes, 2026-12-13 (owner decisions; supersede the matching lines above)** (`ReadingProgress.tsx`, `FileReadingCard.tsx`,
`BuildPreview.tsx`, `NewJobWizard.tsx`, `ModeCards.tsx`, `utils/fileFacts.ts`, `document-profile.ts`, ingestion `reading_outline`):

- **One reading list.** Every reading Start waits for is one row in "This file": "Reading the file's layout" (legacy engine only),
  "Studying the document" and "Finding sections and requirements" (the Semantic Structure Engine). Each row says waiting, working
  (with "part N of M" where the server reports parts), done (with its result) or failed (with "Try again" / "Read again"); the state
  is also said in words for a screen reader. One count ("Reading the file: 1 of 2 done") is the only status region; one timer, outside
  it. A row is ticked only when that reading has really finished, so the old "no ticks" rule no longer applies. Once all are done, one
  line says what was read ("File read: 14 requirements under 4 Epics and 11 Features."), with only what needs the reviewer under it (a
  figure or table in no item, a table read as the file states it, sections holding no requirement). The rail's separate structure line
  and the "step 1 of 2 / step 2 of 2" wording are gone.
- **A long reading is waited for, never cut off, and shown as a long wait** (owner findings 2026-12-13; NN/g, "Progress Indicators Make a
  Slow System Less Insufferable" and "Response Times: The 3 Important Limits": a looped animation only for 2 to 10 s; past 10 s a
  percent-done indicator, the steps, the time remaining with extra time allowed, a way to stop, and the work done so far).
  - One bar for all the readings (`role="progressbar"`), no spinners: a working row is a filled dot, a done row a tick.
  - "Finding sections and requirements" streams: "part N of M · 5 sections and 23 requirements found so far", with "Stop". The rail
    says "Found so far: …" until the tree can be drawn (a tree from a half-read file would place unread text wrongly).
  - Time left ("about 7 min left", a quarter added and rounded up) once the model's speed is measured; until then the time so far,
    never a guessed figure. The Start bar says "Start opens when the file is read (about 7 min left)."
  - The optional AI summary is one quiet line while written; "Write it again" appears once there is a summary to replace (kept, inert,
    while a rewrite the reviewer asked for is written, so focus is not lost).
  - Switching mode keeps a study in progress (the mode decides only whether a study runs).
  - Failures say why: a part too slow for the model even in small pieces ("Choose a faster model"), an answer that could not be used,
    a dropped connection, or "You stopped the reading."
- **Model calls fit the route's time limit** (production's proxy cuts a call at about 300 s). A structure part is a bounded call kind,
  cut at 280 s like a study rung and never re-sent as it was: it is read as two halves. Parts are sized by the model's measured speed
  (`STRUCTURE_PART_TARGET_SECONDS`, 90 s per part), a small first part on a model not measured yet.
- **A model server's limit is measured, not set** (owner, 2026-12-13: a hand-set number goes stale silently). `orchestrator/src/modules/
  llm/adaptive-limit.ts` + `server-limiter.ts`:
  - One queue per model server, shared by the API and the pipeline worker through Redis (leases renewed while held, so a dead process's
    slots come back within a minute), most urgent first: a structure part, then a study window, then the rest. A call's time limit
    starts when it is sent. Redis unreachable: each process counts its own calls and retries Redis after 30 s.
  - The signal is a call's time against the same model's solo time for its tokens (written tokens, plus read tokens at a tenth),
    learned from calls that ran alone with their model loaded. Envoy's and Netflix's adaptive limits judge many short requests per
    100 ms; these calls are few and minutes long, so one finished call must be enough evidence.
  - Starts at 1. A full round at full speed while calls wait raises it (doubling until the first sign of load, then +1); a raised
    limit is on trial until a round confirms it, and one held-up call (1.6x or more) brings it back, with twice the rounds needed next
    time. Once confirmed, two held-up calls in the last four lower it. 429, 503 or a cut call halves it. Calls under 10 s never lower it.
  - `LLM_SERVER_CONCURRENCY` is only a ceiling (default 16). A health probe waits until the server has had no real work for a minute.
- **A reading is never lost to a destination change** (owner mission, 2026-12-14). Destination fields (project, area path, parent) are
  not part of any reading's key. What the destination decides is the engine, so it decides which readings are needed: the Semantic
  Structure Engine builds from the structure reading, the legacy engine from the layout reading (and the study that uses its rulebook).
  - With an activation scope the engine is settled only once the chosen area path's answer is in (`/jobs/structure/status` says
    `scoped`); until then the structure reading starts at upload (it is the long one), nothing waits on the layout reading, and Start
    stays closed with "Checking which engine this area path uses."
  - Crossing the boundary asks only for the reading now missing and says why in one line; the other reading is kept, so changing back
    asks nothing. A job submits only the reading made for its engine: a structure reading never rides along into a legacy job.
  - A locked parent is looked up again by its ID when the area path changes: kept (refreshed) while it is still a valid parent there,
    cleared with "#ID cannot be the parent in this area path (reason)" when it is not. The parent can be found and locked while the file
    is read; "What it will build" names it ("Under #ID · Title") above the tree, while reading and when ready.
- **Each reason Start is closed carries its fix:** "Choose the project / area path / parent" moves focus to that field (the parent ID
  field, not the placement toggle), and a failed reading's "Go to the failed reading" moves focus to that step's own Read again (one
  action per thing, never two buttons with the same name). Below `sm` the Start bar is not sticky: at 375 px a docked bar covered the
  parent picker and Read again, so there it is the page's last block.
- **A structure answer that places text twice** is fixed in code only when the fix is unambiguous (a section or requirement listed
  twice; a section titled with a non-heading unit a requirement claims whole, its code in the text). Otherwise the one re-ask names the
  conflict by unit and character range ("unit 80: section 0 (characters 0-79) and requirement 0 (characters 0-79)"), and a second
  failure is "The model placed the same text twice in part N of the file, even when asked again. Nothing was kept." with Read again.
- **A part never re-declares an earlier part's section.** The sections earlier parts left open reach the next part only as parents to
  use. A section listed again under one of their keys is dropped before validation: its title is in the earlier part, and in this part
  it could only take text that belongs to something else (seen on qwen3.6:35b, run 6, 2026-12-14).
- **The study waits for the model apart from its budget.** Its time budget starts when the model takes its first call, not while it
  waits behind another reading ("waiting for the model: another reading goes first"); a wait past 15 minutes stops it as "the model
  was busy", which does not hold Start.
- **The Start bar names what is left:** "Start opens when the file is read (about 7 min left)." or "Start needs … : try again above."; the button says "Reading the file…" while any reading runs, then "Looks right, start job" (no em dash).
- **"What it will build" is back for the Semantic Structure Engine.** The rail shows the Epics and Features the job builds from the
  structure reading, by the job's own builder on the server (`reading_outline`), each with its requirement count; a Feature the Azure
  DevOps projection adds over requirements placed directly under an Epic is marked "added for Azure DevOps". While the reading runs the
  card says the tree shows once the sections and requirements are found. (It had been drawn only from the legacy pre-study since
  2026-12-01.)
- **Less at once.** The card is titled "This file". The overview lines and "What the model learned" fold under one "More about this
  file"; the left-out list and the legacy "How items are built" (whose warnings ask for action) stay in view.
- **Plain words and type:** the file strip counts paragraphs, tables and figures (zeros left out; no parser "blocks", no heading count);
  counts and estimates use the body font with `tabular-nums`, not monospace (model names and area paths, which are identifiers, keep
  it); the lone "Both modes use AI to read the file." line is gone; no em dashes in this page's text.
- **A sheet is described by its columns** ("Sheet “Requirements”: 12 rows; columns: ID, Section, Requirement."), never as a document
  with "no section structure".
- **Too many readings in a minute** says "Too many files were read in the last minute. Wait a minute, then try again." with Try again,
  never the server's "ThrottlerException".
- **Name.** The structure engine is called the Semantic Structure Engine (SSE) everywhere: a model reads the sections and requirements
  once, and code builds the tree from that reading. Its setting value is `sse`; `candidate_c`, its working name, is still accepted.

### §11.3 — The running-job screen

**Files:** `pages/JobDetail.tsx`, `components/JobLifecycleSteps.tsx`,
`components/NarrationTicker.tsx`, `components/ProgressBanner.tsx` (which
contains `RunDetail`, `SectionStepList`, `WriteSubStepper` and `MiniProgress`),
`components/FigureDescriptions.tsx`, `components/SectionResults.tsx`,
`components/CollapsibleWarnings.tsx`.

**Audit note.** An earlier revision of this section described a two-column
layout whose right column held a `rail-900` **activity log** of timestamped
machine lines. Neither exists. This section has been rewritten against the
code as it actually stands; the raw-activity-log design is **superseded — do
not build it.** Its job is done better by `SectionStepList` (§11.3.1), which
answers "what is left" rather than "what has been emitted."

**What "do not build it" meant.** It rules out the `rail-900` column of timestamped machine lines. It does
not rule out `ActivityFeed` (§11.3.2): a compact, capped, collapsed record in the same card, which ships. The
ledger (§18) records that both exist.

**Revision note (2026-11-12).** A live run and a review of this screen against NN/g, Microsoft HAX and agent
transparency guidance found that the screen specified below puts the same current-activity sentence in three
or four regions at once (the ticker, the banner sub-line, the newest feed line, the progress line) and shows
nothing scoped to one phase. §11.3.5 prescribes the replacement: a phase rail and one phase view. Until it is
built (§18.1), the text from here to §11.3.4 describes the shipped screen and stays in force.

**The problem being fixed.** A header of six chips — a clock, an elapsed timer,
a block count, a model name, an ETA and a freshness stamp — all at the same size
and weight. None of the information was wrong; it was all promoted to the same
rank, so nothing was findable.

**The structure: one vertical stack, full width.** Not two columns. The screen
reads top to bottom as *where am I → what is happening right now → what came out
of it → what went wrong*, which is the order a reviewer's questions actually
arrive in. `JobDetail.tsx` renders, in order:

```
┌─ PageHeader · status · mode · [Stop] ──────────────────────┐
│ DestinationBar    Briefcase · project › area\path      (i) │
├────────────────────────────────────────────────────────────┤
│ ┌── one bordered rounded-md container ───────────────────┐ │
│ │ Parse ─ Analyze ─ ● Score ─ Dedup ─ Review ─ Write (i) │ │ ← horizontal, scrolls
│ ├────────────────────────────────────────────────────────┤ │
│ │ ▪ Scoring 41 drafted requirements…      Elapsed 17:15  │ │ ← bg-ink-1, welded on
│ └────────────────────────────────────────────────────────┘ │
│                                                            │
│  ProgressBanner — the loud thing + one bar + meta line      │
│    └ SectionStepList  ✓ Section 1 … ◉ Section 7 … ○ …      │
│  FigureDescriptions   (collapsed disclosure)               │
│  SectionResults       (collapsed disclosure)               │
│  StatTile ×3          New · Reused · Duplicates skipped    │
│  CollapsibleWarnings  (collapsed disclosure, amber)        │
└────────────────────────────────────────────────────────────┘
```

**The lifecycle stepper is horizontal, and it is a `Stepper`.**
`JobLifecycleSteps.tsx` is not a ladder of rows — it renders
`ui/Stepper.tsx` left-to-right inside
`overflow-x-auto [mask-image:linear-gradient(to_right,black_calc(100%-20px),transparent)]`,
with a single `InfoTip` held **outside** that scroll container so the tooltip
trigger cannot scroll out of view with the later steps. The right-edge mask is
load-bearing: it is the only "there is more, scroll right" affordance on a
narrow panel. Its steps are `parse`, `analyze`, `score`, `dedupCheck`, `review`,
`write` for SURVEY and `parse`, `dedupCheck`, `review`, `write` for BASELINE —
BASELINE runs no LLM, so showing it two permanently-grey LLM steps would
misrepresent the pipeline.

Paint comes from §7's `Stepper` node column, all six `StepState`s. Two
behaviours in `reachedKeyFor`/`statesFor` are hard-won and must survive any
edit here: `detect_conflicts` / `regroup_roots` / `infer_trace_links` map onto
the **Score** step (they are whole-tree passes that run after scoring but before
dedup, and omitting any one of them made the stepper visibly regress backwards
to Analyze mid-run on a real document), and a `rejected` job paints Write as
`skipped`, not `pending` — a rejected diff is a decision, not an omission. The
`InfoTip`'s copy is overridden per sub-phase for exactly this reason: Score's
static tip contradicted the narration sentence beside it.

**The narration ticker is welded to the stepper.** `NarrationTicker.tsx` shares
one bordered `rounded-md` container with the stepper and carries no margin of
its own, so the two read as a single object: the stepper is *where*, the ticker
is *what, right now*. It is the app's one dark content surface —
`bg-ink-1 text-white` (§2) — and it is `rounded-b-md` because it is the floor of
that shared container.

- Its sentence is guaranteed non-empty by `narrationTicker.ts`'s own contract.
  This bar never renders as a bare spinner with no text: that was the "two
  minutes in and I have no idea what is going on" failure it exists to close.
- `key={sentence}` remounts the span on every change so the `fadeIn` is a real
  *something changed* signal (§8 Entrance), not decoration.
- The elapsed timer renders **only** while `pending`/`running`/`writing`. A
  finished job's "time since it started" is not its run duration, and the
  backend exposes no `completedAt`. Honest omission beats a misleading number —
  do not "fix" this by showing the growing figure anyway.

**The loud element** (`ProgressBanner.tsx`, rendered only while the status is a
run status) is one card containing, in order: a live dot in
`--color-live` that beats once per real server update and turns amber when none has come for a minute (§11.3.2); the
phase headline in `text-title` in plain language — "Checking for duplicates,"
never `dedup_check`; one sentence of what that phase is doing, identifiers in
`font-mono`; and the percentage in `text-metric font-mono tabular-nums` pinned
right.

**One meta line replaces the pill row.** Under a hairline, a single row at
`text-meta`, `text-ink-3` for labels and `text-ink-2` for values, dot-separated:
`elapsed 17:15 · model qwen2.5:32b · updated 4 s ago`. Every fact that used to
be a chip is still present and still readable — it is just no longer competing
with the phase headline for rank. The freshness stamp is load-bearing (it is how
an engineer distinguishes "still working" from "connection dropped"), so it may
not be dropped in the name of tidiness.

**The dedup bar — fixed, confirmed, past tense.** This section previously
flagged a live bug: the dedup phase rendered **two** progress bars showing one
percentage under two different unit names, one of them mislabelled `blocks` when
it was counting proposed items. **That bug is fixed.**
`ProgressBanner.tsx:437-445` now renders exactly one `ProgressBar` under one
honest label — `Checking {blocksDone} of {blocksTotal} proposed item(s) against
existing work items.` — with the singular/plural handled. The rule it satisfies
stands and is now a regression guard rather than a work item: **a bar's label
states the unit it is actually counting, and one percentage never gets two
bars** (§16.20).

`ProgressBanner`'s "never fabricate a percentage" philosophy, its real per-phase
weighting (`PHASE_START_WEIGHT`), and its honest fallback for phases with no
fixed step count (`isTailPhase`) are all correct and stay. Nothing in this
section is a change to that maths.

#### §11.3.1 — `SectionStepList` is the per-section progress surface

This replaces the raw activity log entirely. Where the old design streamed
machine lines, `SectionStepList` (inside `ProgressBanner.tsx`, ~line 495)
renders **one row per processing section plus four whole-document passes**, each
row carrying its own state. It is the answer to "what is left to do," which the
log never actually gave.

- **Header:** a sentence-case `text-meta` "Sections" eyebrow, a `font-mono` chip
  with the section count, an `InfoTip`, and — pushed right — a
  `{n} steps left` chip. That countdown spans the *whole* pipeline
  (`branchCount + 4`), not just the visible section rows, so it does not
  silently under-promise the remaining work.
- **Row states:** `Check` in `--color-ok` for done, `Spinner` in
  `--color-live` for active, `Circle` at `text-ink-3/50` for not-yet-reached.
  The glyph carries the state; the row does not change shape.
- **The active row** takes `bg-surface-alt` plus a 2px `border-l border-accent`
  and goes `font-semibold text-ink-1`. This is exactly the paint
  `.hoverable-row[aria-selected='true']` produces (§6), and when §6 lands this
  row must adopt the class rather than keep spelling it out — but note it is a
  *selected* paint, not a hover: these rows are not interactive and must not
  gain a hover response.
- **`MiniProgress`** renders a slim `h-1 max-w-52` bar inside the active row
  only, fed by the *same* estimate driving the top-level bar. One number, two
  presentations — never two independently-computed figures.
- **The four whole-document rows** — Scoring requirement quality, Checking for
  conflicting near-duplicates, Grouping disconnected sections by topic,
  Resolving trace links — are permanent rows, not conditional ones. Quality
  scoring is whole-document scope and its events carry `branchIndex: null`; the
  earlier per-section-only check left every row on an empty circle for the
  entire scoring pass. Do not reintroduce that.
- **Section labels accumulate** across every narration seen, not just the
  latest, so a finished section keeps its real name once a later section becomes
  `latest`.

The `writing` phase has its own `WriteSubStepper` on the same principles.

#### §11.3.2 — Liveness cues on a running job

One whole-document model request can run for ten minutes or more and reports
nothing until it returns, so for long stretches the only true event is "still
waiting". The page says that with state, not with decoration:

- **Live dot** (`LivenessDot`): a halo around the dot fades out once each time
  the server really reports progress (`BEAT`, opacity only, `--duration-slow`),
  at most one per 2 seconds so beats never chain into a long motion (WCAG 2.2.2).
  It replaces an endless ping. The dot is solid in the live colour while updates
  arrive.
- **Waiting state:** after 60 seconds with no update the dot becomes a hollow
  ring (same colour, different shape) and a neutral note says "No update for
  1m 15s. The job is still working: one large request can take many minutes. You
  can close this page; the run continues on the server." It is never amber or
  red: minutes of silence are normal in the model phases, and a warning colour
  for the normal case would cry wolf. One polite status region, present from the
  first render, announces it once with fixed text (never the ticking time). The
  60 seconds is a design choice, not a cited number.
- **Times:** each event's time is the server's record for history and this page's
  receipt time for a live event, and "No update for…" counts from it, so a page
  opened in the middle of a silence knows how long it has lasted. The server and
  browser clocks are assumed close: a browser more than a minute off would show
  a false wait or a wrong time column. A server time offset would remove that;
  the API does not expose one today.
- **Counted progress wins:** when the server counts real units itself, its
  percentage (including a real 0%) is shown and "no result yet" is not.
- **No result yet:** inside one request that has reported nothing, the right-hand
  "0%" reads "no result yet" and the panel says "Waiting on one request.
  Progress shows when it returns." A bar and a 0% that sit still for ten minutes
  look dead and over-claim.
- **Activity feed** (`ActivityFeed`): a compact, capped record of what the run
  has reported, so a long wait shows what already happened and when. This is not
  the raw scrolling log §11.3.1 replaced, which stays unbuilt: it shows the last 6
  lines, "Show all n" opens up to the 50 the page holds, and `SectionStepList`
  remains the answer to "what is left". Narration events carry no timestamp, so a
  line is stamped with the time this page first saw it, and history that was
  already there when the page opened reads "earlier". It is a `role="log"` with an
  accessible name, oldest first and newest last, `aria-live="off"` so routine
  lines are never read out; milestones go through the status region above. Its
  heading is a level two, the toggle's name says what it does ("Show all n" /
  "Show fewer"), and the opened list is a named, keyboard-reachable scroll
  region. A line
  that arrives after first paint fades in once (`--duration-fast`).
- **Counters** swap their number with no count-up and use tabular numerals.

#### §11.3.2b — The three result disclosures

Below the banner sit three collapsed-by-default cards on `surface`. All three
are disclosures with the same mechanics and the same `ChevronRight`/
`ChevronDown` pair (§10.1): closed by default because a running job's reviewer
is watching progress, not reading output, and each opens into content they
asked for.

- **`FigureDescriptions.tsx`** — what the vision model wrote for each figure.
- **`SectionResults.tsx`** — the real parsed nodes per section, live, with
  `WorkItemTypeBadge`, `QualityGauge` and per-section KB grounding chips. This
  exists because the banner's "Grounded against" chips only ever reflect
  whichever narration is currently `latest`, and a section's citations land in
  a split-second window at `section_complete`; accumulating them here keeps real
  KB usage visible instead of flickering away.
- **`CollapsibleWarnings.tsx`** — specified in §11.3.3.

Both narration-fed lists are unbounded in principle and must stay virtualised
per the project's `react-virtuoso` convention. Both are fed from the merged
`mergedNarrations` source (live SSE tail ∪ durable `/event-history`) so a
reconnect never makes counts appear to regress — see `docs/ui-progress-review.md`
§4 for why that merge exists; do not undo it.

#### §11.3.3 — `CollapsibleWarnings`: action-first index, tree as the workspace

**Closed change.** This section previously specified a severity-tiered
two-level disclosure (Automatically fixed / Needs your review / Pipeline issue)
that rendered one *Review "…" →* button per affected item. A single run-level
warning ("the text synthesis enhancement call failed for 275 items") became 275
buttons with no guidance on what to do, and nothing ever went down, so a
reviewer could never tell they were finished. Benchmarked against Search
Console's issue report, SonarQube's issue workflow, the GOV.UK error summary and
NN/g's error-message guidance, the problems were: severity and required action mixed on two axes; no
reviewed state; a second review path that duplicated the tree's own *Needs
review* filter; and the reason an item was flagged not shown on the item itself.

**The panel is an index; the tree is the workspace.** The panel never lists
hundreds of items. It says what happened and what to do, in one compact row per
warning *kind*, and sends the reviewer to the proposed tree to work through the
affected items there.

**Groups are by what the reviewer must DO, not by ingestion severity.**
`severity` (`auto_fixed` / `needs_review` / `pipeline_issue`) stays ingestion's
and is shown only as "Reported as" in a row's details. The group comes from the
kind, in `utils/warningKinds.ts` (`KIND_META`), which is the single place a new
kind's copy and group are declared. A pipeline *failure* that leaves the output
complete (an optional enhancement call that fell back to the original text) is
informational; a Requirement that would reach Azure DevOps without its Customer
ID is not.

| Group | Header tone | Meaning | Default |
|---|---|---|---|
| Fix before confirming | `danger` | Would reach Azure DevOps wrong or incomplete | Open |
| Review | `warning` | A judgment call a human should check | Open |
| For your information | neutral (`surface-sunken`) | Nothing to do; shown so the reviewer knows what happened | Collapsed (open only when it is all there is) |

An unrecognised kind is grouped by its severity: `auto_fixed` is informational,
anything else is *Review*, with a humanised title. Legacy plain-string warnings
(`normalizeWarning`) keep their existing fallback and `legacy` suffix.

**A row** (`Accordion` over Radix, one open at a time): chevron, title, one-line
subtitle, a count ("275 items", or "6 sections" for a kind without item ids), and
one action button. The button is *Fix in tree* / *Review in tree* /
*Show in tree* (*Compare* for near-duplicates) and filters the tree to that
kind's items. Opening a row shows **What it means**, **What to do**, **Reported
as**, and the kind's notices (first three, then *Show N more*).
`external_reference` keeps its *Add to knowledge base* link. A kind with five or
fewer affected items also lists them in the details (open the item, or *View WI
#N in Azure DevOps* when it already exists there); above five there is no list
at all.

**Tree focus.** `JobDetail` holds `focusWarning` (kind, label, item ids),
ANDed with the existing action/text/*Needs review* filters, and applied to the
tree, bulk include/exclude and prev/next alike. A chip in the filter bar reads
"Low grounding: 52 left of 80 ×". While focused, each row shows a reason chip
(group colour, explained by a `Tooltip`), or *Reviewed*. The *Exclude matching* /
*Include matching* labels follow the focus.

**The dialog follows the focus.** Opened from a focused warning, the details
dialog shows a banner with the kind's title and *What to do*, steps with
**J** / **K**, and (fix and review groups on a job still awaiting review) offers
**Mark reviewed and next** (**R**), which moves to the next item still to do,
wrapping, and closes the dialog when none is left. The keys are ignored while
typing and with any modifier held.

**Reviewed state.** Advisory only: **Confirm never reads it**, so it can't change
what is written to Azure DevOps and never blocks confirming. Stored on the
job, so it survives a reload and other reviewers see it:

- Item-level: `reviewed?: boolean` on each diff entry, set in bulk by
  `PATCH /jobs/:id/diff/reviewed { localIds, reviewed }`
  (`JobsService.setDiffEntriesReviewed`, on `mutateDiffVersioned`).
- Notice-level, for kinds with no items (`zero_nodes`, `dropped_blocks`):
  `acknowledged?: boolean` on a warning record, set by
  `PATCH /jobs/:id/warnings/acknowledged { kind, raws?, acknowledged }`. Addressed
  by kind (and, for a single notice, its exact `raw` text), **not** by array
  index: the warnings array is also rewritten by a trace-link retry, which would
  shift indices under a client holding a stale view. `acknowledged` is
  orchestrator-owned and deliberately not in
  `shared/schemas/work-item-tree.schema.json`, which is ingestion's output
  contract.
- Both endpoints are `diff_ready`-only and version/status-guarded, like every
  other review-tree mutation.

Only fix and review kinds are trackable. A kind shows *N of M reviewed* with a
`ProgressBar`, and a **Done** chip when every item is reviewed (or every notice
acknowledged). The card's first line counts the trackable kinds not yet done ("3
warnings need your attention before you approve") and the page shows a success alert
("All warnings handled. You can approve the diff.") at zero. While a fix/review
kind is focused, *Hide reviewed* (on by default) drops reviewed items from the
tree, bulk actions and prev/next, and *Mark all reviewed* marks what is left.

**Marking is optimistic and undoable.** The flag flips at once so stepping
through dozens of items stays instant. The server's reply is deliberately not
applied back (with several marks in flight an older reply would overwrite a newer
flip); a failure reverts only the items that call changed. Every mark shows a
toast with **Undo** (`ToastProvider`'s `showToast(message, severity, { label,
onAction })`; at most three toasts are kept).

**Feedback motion** is specified in §8.2.

**Legacy and live warnings.** A job persisted before structured warnings still
has a `string[]` in `Job.warnings`; `normalizeWarning` reclassifies it
(`needs_review`, `legacy: true`). A live `chunk_warning` narration arrives as
plain text and is normalised the same way; neither can be acknowledged, since
marking is offered only on `diff_ready` jobs and only on structured records.

#### §11.3.4 — The live run view (job transparency)

**Notices (`RunNotices`).** One `<details>` disclosure: "Limits and adjustments" while
running, "How this run went" on a finished job. Collapsed unless a warning exists; the
first warning opens it once per job. Each row is an icon plus the word "Check" or "Note",
cause then remedy, sentence case, items named by heading and never by id. The server
sends only a kind and numbers; the wording is in `utils/liveCopy.ts`.

**Files:** `components/liveRun/` (`LiveRunPanel`, `DocumentMetrics`,
`WorkingOnCard`, `DocumentOutline`, `ComparePair`, `RunNotices`, `LiveStatusRegion`),
`store/liveRunStore.ts`, `hooks/useDocumentMap.ts`, `api/liveTypes.ts`,
`api/runMap.ts`, `lib/lcsDiff.ts`, `utils/liveCopy.ts`. Mounted by
`ProgressBanner.tsx` between the status panel and the model-call note.

**What it answers.** "What is the model working on right now, how much of my
document is that, and how far along is the run?" It shows the document in
numbers, the part being worked on with a short excerpt of the owner's own text,
an outline that fills in as items finish, and, when the run finds one, two
statements side by side.

**It appears only when the server has the feature on.** Every part reads the
live store or the run map; with neither (the feature off, an older server, a
BASELINE job) `LiveRunPanel` renders nothing and the banner is exactly what it
was. Nothing here changes a layout that already worked.

**Structure (§5 geometry: panels inside the banner, not new cards).** Each part
is a `rounded-md border bg-surface-alt` panel like the status panel above it. No
card sits inside a card (§16.15). Section order, top to bottom: connection or
long-wait note (only when true), document metrics, "Now" card, comparison (only
when one exists), outline.

- **Document metrics** are chips in `font-mono text-meta`. A count the document
  does not have is absent, not `0` (§16.23); unknown pages are absent.
- **"Now" card** names what each concurrent part is on (up to three, then "and N
  more"), with the excerpt in a `border-l-2 border-live` quote. `--color-live` is
  for in-flight work, which this is (§1.1). A frame older than 15 seconds stops
  saying "now": the excerpt is replaced by "Still waiting on the model for this
  step." The excerpt is static text: no typed caret and no moving highlight, so
  reduced motion has nothing to disable.
- **Outline** is read-only, virtualised with `react-window` like `DiffTree`, capped at
  224px tall, with a glyph and a hidden word for each state (written, in
  progress, waiting). It has no focusable controls, so it is no tab stop and no
  keyboard trap. It keeps the working row in view until the reader scrolls.
- **Comparison** underlines the words that differ on both sides (bold, underline
  and `warning` tint: never colour alone, §13) because two statements that
  disagree have no side that is the original. Sides stack below `md`. Text is
  rendered as text, never as HTML. Above about 2,000 words it compares whole
  lines, above 2,000 lines it shows plain text and says so.

**The percentage (amends §11.3).** When the server sends a counted percentage it
replaces the block-based estimate: the same single bar, the same header figure
(§16.20, one phase one bar). The label reads `NN% of the run (est.) — 12 of 36
items in this step`, with an `InfoTip` explaining it is counted from finished
items while each step's share of the whole is an estimate. "of this section" is
used only on the fallback, when no counted percentage exists. The bar gets
`aria-label="Run progress"` and an honest `aria-valuetext`, including "No
progress estimate for this step."

**Freshness and failure states.** `role="alert"` for a lost connection (a stream
error plus 30 seconds with no event of any kind), cleared by the next event. A
quiet note, not an alert, when heartbeats keep arriving with work in flight and
nothing new has been published for 60 seconds: "Still working — the model has
been answering one long request for 1m 20s."

**Data and rendering contract.** Events arrive over the existing job stream as
`progress`, `live` and `heartbeat` and are validated before use (an unknown
kind from a newer server is dropped silently). They go into their own zustand
store, not `JobDetail` state, are applied in batches at most four times a
second, wait while the tab is hidden, and never move a lane or the percentage
back to an older event. Types are mirrored by hand in `api/liveTypes.ts`
because the frontend image builds from `./frontend` alone, and
`liveTypes.sync.test.ts` fails when they drift from
`shared/schemas/job-live.schema.json`.

**Copy** lives in `utils/liveCopy.ts` (per-step headlines and one-sentence
reasons, states, connection notes), sentence case, no internal names (§12). The
excerpt carries an `InfoTip`: it is a short excerpt of the reader's own document
and is not stored.

#### §11.3.5 — The phase-centred running screen (prescribed; not yet built — §18.1)

**Evidence (2026-11-12).** A live SURVEY run, two jobs, 1440×900. Four or five regions stated the current
activity at once, and the same sentence appeared in three or four of them. A 2.5-minute silent stretch showed a
stale line and an empty bar. The drafted requirements were never visible during the run (the section list
rendered only when `branchCount` was above zero, and every event carried zero). The Activity record vanished at
Diff ready, and the item tree began below the fold. Guidance: show only what the current task needs
(NN/g, progressive disclosure); mark finished steps complete and list future steps as pending, with raw logs behind
a toggle and a record that outlives the run (Smashing, agentic transparency); show contextually relevant
information (Microsoft HAX, G4); a progress tracker may also navigate (Carbon, Atlassian AUI).

**The structure.** Header (title, status chip, mode badge, **Cancel run**, tools), then `DestinationBar`, then
the §0 safety line (below), then two zones: a **phase rail** (about 280 px, left) and one **phase view**
(right). Below `lg` the rail is a horizontal, scrollable strip above the view (state lines stay in each tab's accessible
name; arrow keys include Left and Right). Verified live at 390 px on 2026-11-12: 57 px tall, no page overflow.

**The safety line.** "Nothing has been written to Azure DevOps. Writing only starts after you approve the
diff." is visible, in this exact wording, while the job is pending, running or awaiting review (`failed` and
`cancelled` can follow a partial write, so the line is not claimed for them). It is one `text-xs text-ink-3` line
with the `Lock` glyph, the same look as the wizard's (`components/SafetyLine.tsx`). It never uses `--color-signal` (§16.7). The wizard's three
wordings are one shared constant with the §0 wording of the wizard footer.

**The phase rail.** One row per phase of the job's mode: SURVEY `parse`, `analyze`, `score`, `dedupCheck`,
`review`, `write`; BASELINE `parse`, `dedupCheck`, `review`, `write` (no analyze or score phase; its title pass runs inside parse, §11.2.3). Paint is
the six `StepState`s of §7, reused from `JobLifecycleSteps` (`reachedKeyFor`, `statesFor`, including the
whole-tree passes mapping to Score and a rejected job painting Write `skipped`). Each row carries one
state-dependent line, in plain language:

| State | The line says | Example |
|---|---|---|
| done | what the phase produced | `682 blocks · 39 figures described` |
| current | a counted position | `7 of 18 sections` |
| pending | what the phase is for | `Judges each requirement` |

The Write row says "Cannot be undone" in words, never in colour. The rail is a vertical `role="tablist"`
(`aria-orientation="vertical"`): arrow keys move, Enter or Space selects, roving `tabindex`. **Pending rows are
focusable** here (amending §7's "pending steps are not focusable", which was written for a stepper with nothing
to show for a pending step): a pending phase has content, its purpose.

**Following the live phase.** The view shows the live phase by default ("following"). Selecting another row
stops following and puts a ghost **Back to live** button in the view header. While not following, a live change
never moves the view and never moves focus; the rail still updates its states, and the live row carries a
quiet `Live` marker. A change of phase is announced only through `LiveStatusRegion` (§13).

**The phase view.** Its header is the **only** statement of the current activity: the phase headline in
`text-title`, one sentence, the percentage or "no result yet" (§11.3.2), one meta line (`elapsed · model ·
updated N s ago`), and one bar labelled in the unit it counts (§16.20). Its body is specific to the phase:

| Phase | Body (reusing the existing components) |
|---|---|
| Parse | `DocumentMetrics`; the figure and OCR lanes; `FigureDescriptions` filling as figures are described; `DocumentOverviewCard` once it exists |
| Analyze | the "Now" card (`WorkingOnCard`); **one Sections list** that merges `SectionStepList`, the outline's working state and each section's drafts and grounding chips from `SectionResults` (a row expands into its drafted items); `ComparePair` when one exists; the chunk bar during the deterministic sub-pass. When the events carry no section count, the list is built from the run map (`useDocumentMap`) instead of staying empty |
| Score | the batch position, items flagged, the knowledge-base files used and their match, and the four whole-document passes as a small checklist |
| Dedup check | the single bar, "Checking N of M proposed items against existing work items" |
| Review | the review workspace; the rail folds to the horizontal stepper so the tree has the full width |
| Write | `WriteSubStepper` |

**Notes about the file (Check and start, With AI review).** One optional text area above "More options", up to
1,000 characters, for facts the file does not state. It is given to the AI as background, is part of the saved context, and is
shown back in the File read panel. A Standard job is not offered it, because it does not read it.

**What the AI understood (File read, With AI review).** A text document (Word, PDF) shows its headings, table and abbreviation counts
in place of rows and columns; the rest is the same. Once the run has saved its file context, `FileContextPanel`
takes the place of the overview card and is **open, not folded**: the AI's reading (purpose, system, themes; labelled as AI-written,
or said to be unavailable), four counts, the section structure (AI-suggested names said as such), the columns with what each was
used as and whether code or AI read it, and the exact text given to the AI, with Copy. Sections are written "Section 4.1", never
with the section sign. Until it is saved, the running view says the content is still being read.

**Looking back and ahead.** A finished phase's view is read-only: what it produced (counts and identifiers in
mono), its own notices, and its duration **only when derivable from event timestamps** and never worded as an
estimate. A pending phase's view states its purpose and what it will use (the model, N knowledge-base files). **No
phase shows an ETA** (§16.21: the estimate is a server computation for the whole run; its range stays in the
meta line). A failed phase's row paints `failed` and its view keeps the failure message; a cancelled run paints
the remaining phases `skipped`.

**At most two regions state the current activity.** They are the phase view's header and, in Analyze, the "Now"
card. Nothing else restates it: no ticker, no promoted feed line, no second elapsed timer. Waiting has **one**
note, one threshold (60 s) and one wording (§11.3.2), neutral in colour; a "so far" clock counts the current
call, never the job's total elapsed time.

**The record.** `ActivityFeed` becomes a collapsed disclosure, "Run log (n)", under the view, closed by default
and still available on a finished job (it reads the durable event history). "Limits and adjustments" is the
second disclosure; each phase's notices also appear in that phase's summary.

**Review state.** From Diff ready the rail folds away. The document overview, the knowledge-base note and the
tiles condense to one summary line so the proposed tree begins within the first screen at 1440×900 (a target to
measure, not a guarantee).

**One live region** (§13): `LiveStatusRegion` only. The arrival region in `JobDetail` and the two regions in
`ProgressBanner` are removed.

**Removed when built:** `NarrationTicker` (and with it §16.8's second dark surface), the banner sub-line, the
second elapsed timer, `MiniProgress` (the row's count carries it), the duplicate waiting notes, and the three
separate document lists (`SectionStepList`, `DocumentOutline`, `SectionResults`) as separate surfaces.

**Kept, unchanged:** honest percentages and "no result yet" (§11.3.2), the liveness dot, the neutral waiting
state, signal yellow only for the irreversible write (§16.7), mono identifiers (§0), no card in a card (§16.15),
reduced motion (§8.1).

**Tests this screen needs:** waiting with no update; lost connection; a phase with no result yet; a failed
phase; a cancelled run; BASELINE (four phases); a page opened mid-run (history merged with the live stream); a
reload; keyboard operation of the rail; focus not moving on a live change; and a count of the regions that state
the current activity (at most two).

**Status (2026-11-12).** Built: the phase rail (`components/jobPhase/PhaseRail.tsx`: vertical tablist, roving
tabindex, arrow keys, Home and End, pending rows focusable) and the phase summary (`PhaseSummary.tsx`) for a phase the
run is not in, with "Back to live"; the live phase keeps `ProgressBanner` as its view; the figures list and the document
overview moved into Parse, and the results list into Analyze; the run log is a collapsed "Run log (n)" that also appears
on a finished job from the stored event history; the narration ticker is gone **while a run is in progress**. The
rail and the summary exist only while a run is in progress (`pending`, `running`, `writing`); from Diff ready the
horizontal stepper returns, with the ticker's status sentence ("ready for review", "failed", "cancelled"), which does
not restate live activity. The phase rows' counted lines show what is known: figures described (Parse) and sections
analyzed (Analyze); every other finished phase reads "Finished".

**Review state (built 2026-11-12; supersedes the earlier "closed on measurement" note, which was wrong).** That note measured a job with
no warnings (tree at y=668). No Diff ready job observed had none: every one has at least an FYI group, and the tree began at y=931–1220
at 1440×900 and y=1427 at 390 px. The review state now puts the task first, in this order: the page header (file name at `text-display`,
one status chip, mode badge, date, Reject, Write to Azure DevOps, the icon tools); the destination on one row (`DestinationBar compact`);
the §0 safety line; **one "Run details" disclosure** (`ui/Disclosure`) whose summary is the counts (`18 new · 0 reused · 0 skipped as
duplicate`) and whose body holds the stepper, Run log, Document overview, knowledge-base note, "How this run went", figures and results;
the Integrity warnings card (its header on one line; the FYI group starts collapsed, even when it is the only group, because there is
nothing to do there, **except** when it holds a failed enhancement the reviewer can retry: that action must not be hidden, so
such a group starts open); then the tabs, **"Proposed items (n)"** while it is a proposal, **"Written items (n)"** once written, and
**"Items (n)"** after a partial write (never "Diff", and never "proposed" for what already exists in Azure DevOps, §0 item 3); and one
toolbar row (review in risk order, filters, bulk actions). The dark ticker, the three tiles and the
BASELINE "overview isn't produced" box are gone in this state. "Run details" starts open for a failed or cancelled job, where the stepper
shows where it stopped; the counts in its summary exist only for a job awaiting review or written.

Measured at 1440×900, first tree row: with warnings **1220 → 718**; FYI-only **1104 → 534**; BASELINE **931 → 484**; at 390 px **1427 → 996**
(no horizontal overflow). The first targets written for this work (≤600 with warnings, ≤480 FYI/BASELINE, ≤950 at 390 px) were estimates made
before measuring real content, and are **not all met** (718, 534, 996). Revised targets, set from what the content needs: with warnings
the first row ≤ 720 with four rows visible; BASELINE ≤ 490; FYI-only ≤ 540; 390 px ≤ 1000. The warnings card (about 250 px) is
work the reviewer must do, so it is not hidden to hit a number. Not done, and why: moving "+ New item" into the toolbar (its expanding form
does not fit in a flex row); slimming the group bands (their wording is what makes fix vs review unmistakable).

**Review state, revised 2026-11-12 (the review screen speaks the running screen's language).** The first version above kept a different
structure from the running page (a horizontal stepper hidden in "Run details", stacked bars) and the user rightly called it inconsistent.
The review state, and every state after the run stops, now uses the **same phase rail beside one phase view** as §11.3.5: the rail (sticky,
`lg` and up; a horizontal strip below) shows every phase with its state line (Parse to Dedup check "Finished", Review "Waiting for you",
Write pending, or "Skipped" for a rejected job, "Failed here" for a failed one) and has no "Live" marker. The phase in view is the one the
job rests on (Review for a job awaiting review or rejected, Write once written). Its view opens with a headline at `text-title` ("Review the
proposed items", "Written to Azure DevOps", "Rejected: nothing was written", "The run failed", "The run was cancelled") and the counts line;
under it come "Run details" (now only the Run log, the knowledge-base note and "How this run went"; the stepper, overview, figures and
results moved to the Parse and Analyze views where the rail takes you), the Integrity warnings card, and the tabs and tree. Reading
another phase swaps in its summary with a "Back to review" button; the review content is hidden, not unmounted, so the tree keeps its
scroll, filters and open rows. Measured with the rail (1440×900, first tree row): **786** for a job with two warning groups and an FYI group
(was 718 without the rail: the headline, counts line and "Run details" row add about 70 px); the tree is 860 px wide instead of 1150 px.
The revised target is therefore ≤ 800 with warnings; the rail costs width, not height, for the tree.

**Review state, revised again 2026-11-19 (tree first; the rail folds to a strip after the run).** A scripted review of a real 557-item run showed
the screen above is correct but crowded: about 14 lines of warnings sat above the tree, the rail kept a fifth of the width after the run, and
the Write bar floated over the last warning. Three rules replace the earlier ones where they differ. (1) **The tree comes first.** The
integrity-warnings card shows only its header line (the gate sentence and the summary) on every width, closed by default for a job awaiting
review; the toolbar chips are the entry points into each group, and "Accept N" stays reachable inside the opened group. This supersedes "the
warnings card is not hidden to hit a number": it is no longer hidden, it is folded, and the work is one click away. (2) **After the run the
rail is the horizontal strip** (the older rule above, "the rail folds away"), in one column: the vertical rail beside the view is for the
running job only. (3) **The review view is a flex column of fixed height.** The tree takes the remaining height and the Write bar is its
normal last item, not a floating panel, so nothing sits over the tabs or the last warning. **Amended 2026-11-26 (owner decision of
2026-11-25, §11.3.7):** the Write bar is still the last item after the tree, and is now `sticky bottom-0 z-10`, so it is in reach on arrival and
docks over the rows while the tree scrolls. The toolbar's main row is the filter chips;
"All actions" and "Exclude/Include all" are in one "More" menu. A nested Epic is a quiet informational chip (neutral, no row tint): nesting an
Epic under an Epic is valid, so it must not look like an error. The review screen states review status once (§11.6) and the destination once
(the header bar); the Write bar shows only the count.

**Open (§18.1):** the banner's visible waiting note and liveness dot are absent while another phase is being read; one Sections list merging `SectionStepList`, `DocumentOutline` and `SectionResults` (the three still
exist); checking Analyze in the production configuration: with `LIVE_PROGRESS` off (the local default; the `/run-map` route then answers 404
by design) Analyze shows the banner and the waiting state, and small documents emit no section narrations; with it on (the
production chart sets it) the live panel (document metrics, "Now" card, outline) fills Analyze. The phase view has not yet
been exercised in a browser with it on;
per-phase notices in a phase's own summary; removing `MiniProgress`.

**Running screen, revised 2026-11-19 (one statement per fact).** (1) The safety line ("Nothing is written to Azure DevOps until you approve")
is stated once, by `SafetyLine`; the rail's steps carry a short pending line ("Your review of the proposed items", "Writes approved items.
Cannot be undone.") and never repeat it. (2) The "Not grounded against your knowledge base" pill shows only while the step really retrieves
(or the event says it was grounded); it is absent on Parse. (3) The percent appears **once**, in the header; the line under the bar is
step-only ("12 of 275 items in this step"). (4) A wait is one short note ("No update for 5m. Still working; you can close this page.").
(5) Narration is plain words ("Writing requirement text, part 1 of 2 (150 items)"); the part and pass are structured fields on the event
(`chunk_index`, `chunk_count`, `pass`), and the screen reads those first, the old text second. (6) **Progress has no long plateau.** Trace
links and acceptance criteria report their own units (a `criteria` stage has its own share), and the quick passes (conflict detection,
root regrouping) are worth little, so the bar moves while the slow work runs; the previous weights left it at 89% for about a fifth of a run.

#### §11.3.6 — The write gate is a hard block (built 2026-11-13)

**Amended 2026-11-25 (§11.3.7):** while blocked the bar shows a **Fix N items** button (a neutral outline since 2026-12-17, not the black primary) in place of the soft-disabled Write; it
goes to the first blocker as described here. Everything else in this section is unchanged.

**Rule (owner decision, 2026-11-12).** While any **Fix before writing** kind is open, Write is not available. It stays
visible, `softDisabled` (§7), with the reason in text beside it in the write bar (§5; "N items to fix before writing", linked to
the button by `aria-describedby`), and pressing it takes the reviewer to the first blocker, in the same narrowed tree "Fix in tree" gives. The
confirm dialog cannot be opened while blocked; if a blocker appears while it is open, its Write button is disabled and its
warning line says "Fix them before you write."

**What counts as open.** One pure module (`utils/writeGate.ts`) answers it for the header, the dialog and the tests. A kind is
open until each affected item is *handled*: marked reviewed, or left out of the write (directly or through an excluded ancestor).
The warning rows, the banner count and the gate share one handled set. Check, Review and Info kinds never block, and neither does
an `auto_fixed` warning. **Acknowledgement never clears a per-item Fix kind** (`acknowledgementClears` in `utils/warningKinds.ts`,
read by `kindProgress`, the queue's `isAcknowledgedKind`, the gate, the warning rows and the summary line): records of such a kind
that carry `acknowledged` (from before the gate, or from an old client) leave it open and its items blocking until each is decided.
Acknowledgement may clear only a `kind_counted` kind, an item-less kind (decided notice by notice) and a Review kind.

**A Fix item is decided on purpose.** While an item is still blocking the write, **A** and **R** do nothing and the dialog says so
("This item has to be fixed or kept as written."); the dialog's primary button reads **Keep as written and next**, and clicking it is
the decision. The key hint and `aria-keyshortcuts` for A/R are withheld on such an item. This stops a held or repeated key from clearing
every blocker in seconds. It is a frontend rule: the server gate still treats a reviewed item as decided (`write-gate.ts`), so a client
that marks items directly is unaffected. Check and Clean items keep A and R.

**One exception, counted.** A Fix kind whose value is *missing from the source document*, with nothing to correct (`ackPolicy:
'kind_counted'`; today only "Requirement has no Customer ID"), can be cleared by one counted acknowledgement, "Accept 433
without a Customer ID", which can be undone ("Undo acceptance"). Every other Fix kind needs per-item decisions, and "Mark all
reviewed" is not offered on a Fix kind at all. No bulk approval inside Fix before writing.

**Written jobs are read-only records.** A job past review shows its warnings as "flagged at write time": no review counters, no
Done chip, "Show in tree" instead of "Fix in tree". The job chip says **Written**.

**Enforced on the server (2026-11-13).** `POST /jobs/:id/confirm` answers 409 `fix_before_writing` (with `remaining` and `blockers`) for
a first write while a Fix kind is open. The rules live in `orchestrator/src/modules/pipeline/write-gate.ts` and mirror this section, so
`utils/warningKinds.ts` and the server read the same list of Fix kinds (a contract test compares them). A retry that already has
written items is not blocked. Accepting the missing-Customer-ID kind writes an audit line, and undoing it writes another.

#### §11.3.6b — A failed run says why (built 2026-11-13)

A failed job's "No diff was produced" card leads with the cause in plain words, then the raw error text beneath it in mono, never instead of
it. The server stores the failure class and message (`failureClass`, `failureMessage`, `failedStage`), and the card and the Jobs list read them (`describeStoredFailure`). For a job that failed before they were recorded, the cause is read from the audit line "Pipeline failed: <error>"
(`utils/failureCause.ts`); only causes the text clearly shows are named (a cut connection, a timeout, a refused request, an answer that could
not be read). Anything else says "The run stopped with an error." and shows the raw text: a guess would send the reader the wrong way. The summaries say "a step" or "a request", never "the model": the failing call may be Azure DevOps or SharePoint. A bare number is not a status code ("item 403"). A
durable `job_failed` event, when there is one, still takes precedence. Reading the cause changes nothing else on screen (the card's
"View audit" button and the audit list are untouched). Not built: showing the failed stage, "what was kept", and a Retry that resumes from a chunk (not known to be possible).

#### §11.3.7 — The review after the file study: write checkbox, quiet marks, Fix then Write (built 2026-11-25)

**Files:** `components/DiffTree.tsx`, `components/WriteBar.tsx`, `pages/JobDetail.tsx`.

- **The row checkbox means "will be written".** Every row starts checked; unchecking leaves the item and its subtree out (the same exclude
  endpoint as before). A row under a left-out parent shows unchecked and disabled, its label "Write <title> (its parent is left out)".
  The accessible name is "Write <title>", never "Exclude".
- **Marks are quiet words.** TBD, Should, Will and No obligation (found in the requirement's text by code), and "No requirement under it"
  (an Epic or Feature the file states with content but no requirement below it, kept so the reviewer can untick it; 2026-11-26), are never
  written to Azure DevOps and never called tags. They show after the title in `text-xs text-ink-3`, no chip, no tint.
- **"Placed by AI"** (`parent_chosen`, needs review): items the build left without a parent, each moved by AI under one of the parents code
  offered, with its reason (owner rule R1). Colour stays for a row that blocks the write.
- **Filter chips for the marks.** Above the tree, one chip per mark present ("TBD · 3"), pressed to narrow the tree; they combine with the
  other filters (an intersection), and with none pressed they do not filter. After the marks, **Suggestion · n** (a suggestion waiting for a
  decision) and **Left out · n** (left out itself or under a left-out parent, the Write bar's count).
- **Row notes**, as quiet as the marks and after them: **Spelling fixed** (the study corrected the heading the item was built from) and
  **Accepted without ID** (an item of the counted Customer ID acceptance).
- **"About this file" from the job header** opens the §11.2.6 panel with the job's own reading (`GET /jobs/:id/file-reading`: the reading
  stored with the rulebook the job was built from), plus a read-only **Decisions** list, since an accepted level removal has no item to show
  it on. Absent for a job built without a rulebook.
- **The Write bar is sticky** to the bottom of the screen (amending §11.3.5's "normal last item"). Being positioned also keeps its
  screen-reader text inside it.
- **The Write bar names its next step.** While blocked: a neutral-outline **Fix N items** button that goes to the first blocker (§11.3.6). When clear:
  the `cta` **Write N items**, or **Write N of M items** when some are left out, named "… to Azure DevOps" for assistive tech. Signal yellow
  stays on that button alone (§16.7).

### §11.4 — The work-item detail dialog

**Files:** `components/NodeDetailDialog.tsx` (the container),
`components/NodeDetailPanel.tsx` (the details pane),
`components/ChatPanel.tsx` (the chat pane), `components/QualityGauge.tsx`,
`components/IssueChips.tsx`, `components/TagChips.tsx`, `utils/labels.ts`
(`QUALITY_ISSUE_LABELS`, the app's only fix-oriented quality prose),
`components/AddChildCard.tsx`, `components/EvidenceStrip.tsx` (§11.6),
`ui/Dialog.tsx`, `ui/Tabs.tsx`.
New files this section calls for: `utils/qualityCategories.ts` (§11.4.3),
`components/QualityDelta.tsx` and `api/jobs.ts`'s `rescoreDiffEntry()`
(§11.4.4). All tracked in §18.1.

**Audit note.** An earlier revision of this section specified a **three-column
split** — a facts rail, a shipped-content column, and a conversation column —
inside `NodeDetailPanel.tsx`. That is not the shape the code took. The real
container is a new file, `NodeDetailDialog.tsx` (211 lines), and it is a
**two-pane** takeover dialog; `NodeDetailPanel.tsx` is a single-column stack
inside the left pane, not a three-column layout of its own. The three-column
framing is withdrawn. What survives from it is the *principle* — the shipped
content is read uninterrupted, and metadata does not interleave with it — and
the `addChildSlot` placement, which is already built.

**The problem being fixed.** The one thing a reviewer opens this dialog to read
— the requirement text that will land in ADO — was interrupted by metadata about
itself, in a cramped single-column sidebar with no room for the conversation.

**The structure: a takeover Dialog with two panes.** `ui/Dialog.tsx`'s
`unpadded` escape hatch, `max-w-[1180px]`,
`h-[min(760px,calc(100vh-96px))]` — a takeover surface, not a centred
form-sized modal.

```
┌─ [▲▼] · type badge · title · customerId · action badge ────────── [×] ┐
├──────────────────────────────────────────┬───────────────────────────┤
│ DETAILS  (flex-1, overflow-y-auto)       │ CHAT  (w-[400px], fixed)  │
│                                          │ border-l border-hairline  │
│  title / description — uninterrupted     │                           │
│  Classification    │  Active flags       │   message log             │
│  Quality gauge  (only if score != null)  │   ─────────────────────   │
│  Trace links                             │   [Model ▾] (i)           │
│  Sources / provenance                    │   [Ask…            ][▶]   │
│  ┌────────────────────────────────────┐  │                           │
│  │ + Add child item   (pinned last)   │  │                           │
│  └────────────────────────────────────┘  │                           │
└──────────────────────────────────────────┴───────────────────────────┘
                    below lg (1024px) ↓
┌─ header ─────────────────────────────────────────────────────────────┐
│  [ Details ][ Chat ]        ← Tabs; exactly one pane mounted          │
└──────────────────────────────────────────────────────────────────────┘
```

**The header** carries, inline on one row: a stacked `ChevronUp`/`ChevronDown`
pager stepping through the same filtered row list the caller's arrow keys use,
the `WorkItemTypeBadge`, the truncated title, the `customerId` in
`font-mono text-xs`, and the `ActionBadge`. `Excluded from this run` is the only
fact that still gets its own row — everything else moved inline, closing a
full-width row a lone "New" badge used to occupy alone. The dialog stays open
and swaps content when a different row is selected.

**Pane 1 — details** (`NodeDetailPanel.tsx`, a single vertical stack, not
columns): the title and description first and uninterrupted; then
Classification and Active flags side by side in a `grid-cols-2`; then the
quality gauge (§11.4.1); then trace links; then Sources — document provenance in
`font-mono text-xs`, the judged-against line, KB citation chips. An inline
`Pencil` enters edit mode.

**`AddChildCard` is already correctly placed — keep it there.** It arrives
through `NodeDetailPanel`'s `addChildSlot` prop and renders **last**, at
`NodeDetailPanel.tsx:295`, after everything a reviewer might read about the
node. It used to sit directly under the title, ahead of the entire
description/classification/quality/trace/sources stack it has nothing to do
with. It is composed by the dialog (`NodeDetailDialog.tsx`) and only when
`jobMode` is set and `jobStatus === 'diff_ready'`, so a closed job shows no
add-child affordance at all rather than a disabled one.

**Pane 2 — chat** (`ChatPanel.tsx`): a fixed `w-[400px] flex-none` with a
`border-l border-hairline`, at `NodeDetailDialog.tsx:186-190`. Fixed, not
fractional: the composer and the model row have a minimum workable width, and
letting chat flex meant the details pane's 62–66ch measure and the chat's
usability traded against each other on every viewport. See §11.4.2.

**Reading order (built 2026-11-13).** The requirement text comes first. In the details pane: the item's own text and actions, then the
evidence strip (file and location, and a line saying the original wording is in the source file), then one closed **How this was scored**
disclosure holding the weakest area, the scoring note and the KB references, and since 2026-11-13 the whole Quality panel: the gauge
(its category rows flat, each with its definition and fixes shown, so there is no second level of open and close), the on-demand
"Why this score?" explanation and the "Matches source wording" line. Its closed line says "Quality N of 100" (", from before your
edit" when stale) and the weakest area. The lines that change state stay outside it, right after it, in view and in tab order: the
stale notice with **Re-check quality**, "Not scored yet." with **Score this item**, and "Rescored.". Edit stays in the title row. One
disclosure level, nothing nested. Before this the strip
sat above everything and the statement started about 440 px down. An Epic or Feature never says "Needs review: Low quality score": parents
are not scored (§11.4.1); loose wording against the source still shows.

#### §11.4.0 — The `lg` collapse is real conditional mounting, and that is deliberate

Below `lg` (1024px) the two panes become **Details / Chat tabs** (`ui/Tabs.tsx`),
with the tab resetting to `details` whenever the selected node changes.

**This must stay a JavaScript `matchMedia` branch that mounts exactly one pane.
It may not be reimplemented as `lg:hidden` / `hidden lg:flex` CSS.** The reason
is a real bug an earlier version of this file shipped: `ChatPanel` fetches
history and opens a websocket on mount, keyed on `jobId`/`localId` and **not on
visibility**. Rendering both layouts in the DOM and hiding one with CSS mounted
**two** `ChatPanel` instances for the same item — two history fetches, two open
sockets, and two histories that diverged the moment the viewport crossed the
breakpoint with the dialog open.

`useIsAboveBreakpoint` therefore returns `false` when there is no `window` and
corrects itself in an effect on mount. `LG_BREAKPOINT_QUERY`
(`'(min-width: 1024px)'`) is a named constant that must stay in sync with
Tailwind's `lg`. Any future work that adds a second socket-opening or
fetch-on-mount pane to this dialog inherits the same constraint.

#### §11.4.1 — The quality gauge is gated on the ADO work-item type

**The required rule.** `QualityGauge` renders **only when the entry's real Azure
DevOps work-item type is Requirement.** For an Epic, a Feature, or any other
type it is **absent — never rendered, never greyed** (§16.22) — *regardless of
whether a `qualityScore` value happens to be present on that entry.* The type is
the primary and explicit check. A greyed gauge asserts that a score exists and
is merely unavailable; the truth for a non-Requirement is that no such score is
defined at all. Epics are judged on scope coherence and decomposability, which
are review notes, not a number.

**The code does not implement this rule yet.** `NodeDetailPanel.tsx:237` gates
on `entry.qualityScore != null`. That is **not** the rule above — it is a proxy
for it. The two agree *today* only because quality scoring is currently scoped
to Requirement-type nodes server-side (`llm_leveling.py`), so Epics and Features
happen to arrive with `qualityScore: null`. That correlation is incidental, not
a contract: it is a property of the current server-side scoring scope, and
nothing in the frontend enforces or even states it. The moment scoring scope
widens — or any non-Requirement entry acquires a score by any path — the proxy
silently renders a gauge on an item type that has no defined rubric.

**Fix required:** replace the null check with an explicit work-item-type check.
`NodeDetailPanel` already receives the full `entry`, so the type is in hand; no
new prop is needed. Tracked in §18.1. Do not close this row by observing that
the rendered output looks the same — the point is that the check is stated
rather than inferred.

The provenance line describing what the score was judged against is gated by
the same rule and moves with it. That line previously rendered unconditionally
and claimed a rubric had been applied to items it never touched; it must claim
a judgment only for the type the rubric is defined for. (Its wording is also
revised by §11.4.3 to drop every standard's name — the gating rule here is
unchanged by that; only the words inside the gate are.)

A score that is missing on a Requirement — a scoring pass that failed — is a
*different* case and is not what this gate is for. The type gate decides whether
the gauge is a meaningful element at all; a Requirement whose score is absent
shows the gauge's own empty/failed state, not a silently missing section.

In place of the gauge, an Epic/Feature shows a **Scope** group: what the item
covers and one row stating plainly why there is no score. *Built (§18), with
one honest reduction from this section's original illustrative copy: real
descendant counts ("Covers 6 features, 41 requirements.") shipped, but the
section-number range (`§3 through §3.2`) did not — no heading-number field
exists anywhere in the diff entry shape, and `DryRunSourceRef` is
byte-offset-only, so that half of the example was never real, extractable
data.*

When it does render, `QualityGauge` keeps its current shape — an overall score
in `text-metric` tinted by its band, a verdict chip, and one `.hoverable-row`
per category (clarity, testability, atomicity, style, rationale) with a
`bg-surface-sunken` track, an `accent` fill, `warning` fill below the passing
band, and the numeral `font-mono tabular-nums`. Its `InfoTip` copy stays: this
is req2ado's own read, from a single LLM judgment, not an ADO field and not part
of the work item.

*What the gauge contains once the gate has let it render — its copy, its
per-category rows, and their explanations — is specified in §11.4.3, which
supersedes the sentence above on composition only. The gate rule in this section
is unchanged by it.*

**Superseded in part, 2026-11-19.** Epics and Features are no longer scored by the pipeline (the model scored each from its own AI summary
alone, so every Feature came out the same). The gauge rule above stays, and is now backed by the data: an Epic or Feature has no score and no
quality or grounding flag. See §11.4.5.

#### §11.4.2 — The chat panel's model selector is permanent — and is built

`ChatPanel` has a model selector. It was dropped in an earlier design pass and
restored; **it is a real, permanent part of the panel and must not be removed
again.**

**Confirmed built, matching this spec.** `ChatPanel.tsx:360` renders it exactly
as specified below. This is a regression guard, not a work item:

| Requirement | Code | Status |
|---|---|---|
| Above the composer, below the log, own row | first child of the composer's `flex flex-col gap-2` wrapper, under a `border-t border-hairline` | built |
| Secondary rank, narrow | `className="w-20 text-xs"` | built |
| `Default` as the empty-value first option | `<option value="">Default</option>` | built |
| Options fetched live | `listModels()` | built |
| An `InfoTip` beside it | present | built |

**Two real deltas — both closed, see §18.**

1. **The tooltip now states scope** — it reads *"...This applies to this
   conversation only — it does not change the model the job was analysed
   with."*, verbatim as originally specified.
2. **`Assistant · <model>` is now `font-mono`** on the model span only, the
   `Assistant` word unchanged, exactly as specified.

**The empty state is an invitation, not an apology — built, with two
deviations from the original target below (§18).** With no history the log
shows "No conversation yet. Ask in your own words, or start from one of
these:" followed by 3 clickable chips — "Make it testable," "Add the missing
rationale," "Tighten the wording." Two differences from the original target:
(a) no fourth "Suggest a better title" chip — the header's own Suggest a
title button already covers it and stays reachable even once the chat has
history, and `ChatPanel.test.tsx` has a real regression guard against a
second control for the same action; (b) each chip sends its prompt
immediately via the existing `send()` path, matching how "Suggest a title"
already behaves, rather than populating the composer for the user to edit
first. Each chip carries its §10.1 glyph (`Target`/`Flag`/`Pencil`), but
`.liftable` was not used — plain `Button variant="outline" size="sm"`,
matching the header's own button styling (`.liftable`'s card
elevation-on-hover doesn't fit a small text button; §7's own table never
lists buttons as a `.liftable` target).

**Streaming states.** One control occupies the send slot and swaps with state:
`SendHorizontal` at rest, `Square` (danger variant) while streaming — one
control whose icon and action swap, not two controls competing. Pressing stop
reads as a **finished stop with the partial text kept** — never as an error. A
reviewer must never have to interpret their own cancellation as a failure. The
reasoning/chain-of-thought stream is a collapsed-by-default disclosure: it is
process, not content, and it never enters the message history. (It was
previously dropped entirely, so the bulk of a ~2-minute turn showed nothing but
typing dots — do not regress that by hiding it again.)

**Chat is gated to `diff_ready`.** `canEditEntry` is exported from
`NodeDetailPanel.tsx` precisely so the details pane and the chat pane derive
editability from one rule rather than two drifting copies. When a job's review
is closed the panel is disabled with a stated reason, never silently inert.

**Accepting an edit does not re-evaluate the quality score, and no rescore
endpoint exists.** That was previously logged here as an undesigned gap. It is
now designed: §11.4.4. Until that lands, the rule stands — do not add a UI
affordance that implies a score is fresh when it is not. A stale score presented
as fresh is worse than a visibly stale one, and §11.4.4's whole first state
exists to make staleness visible rather than to hide it.

`ChatPanel`'s accept path (`acceptProposal` →
`NodeDetailDialog.tsx:134-139` → the same `onSave` the pencil uses) is one of
§11.4.4's two trigger points. It needs no route of its own: both edit paths
already converge on `PATCH /jobs/:id/diff/:localId`.

#### §11.4.3 — The quality section must be readable by someone who has never heard of EARS

**The finding.** A customer opened this panel and could not use it. The header
carried a raw gate expression, `type = Requirement → gauge shown` — a debug label
that leaked out of a design annotation into product chrome. The five category
bars carried a single word and a number each, with the definition of the word
hidden behind an `InfoTip`. The provenance line named three standards
(`EARS`, `INCOSE`, `ISO/IEC/IEEE 29148`) and put their glosses in a second
`InfoTip`. Everything a non-expert needed in order to read the section was
one hover away, and nothing on screen told them a hover was where it lived.

**The rule, and how it sits with §12.** §12's audience clause — engineers and
Azure DevOps administrators, dense, precise, no marketing tone — is unchanged
and still governs. This screen adds a narrower constraint on top of it, and the
two do not conflict:

> **No requirement-writing standard's name or acronym appears anywhere in
> product copy — not as the primary label, not glossed, not in a tooltip.**
> `EARS`, `INCOSE`, `ISO/IEC/IEEE 29148`, and every other standard req2ado's
> rubric happens to draw on are internal implementation detail, on the same
> footing as a phase name or a database column: real, and none of the
> customer's business. Describe *what the checklist checks for* in plain
> language instead — "the trigger is stated, not implied," not "EARS-style
> phrasing." A gloss that pairs a plain sentence with the acronym still fails
> this rule; the fix removes the acronym, it does not annotate it.

**This reverses an earlier draft of this section**, which kept the acronyms on
screen and moved their definitions out of a tooltip and onto the surface
beside them — gloss-first rather than tooltip-only. Customer feedback after
that draft shipped was that the standards' names themselves were still the
problem, independent of whether they came with an explanation. The gloss
approach is superseded outright, not tuned; see §18's ledger entry.

An `InfoTip` may still carry a *further*, genuinely optional detail (e.g. that
the rubric is reviewed periodically, or that it draws on multiple published
sources without naming which). It may not be where a standard's name is
disclosed — that name should not appear at all, tooltip or otherwise.

**Three specific replacements.**

**1. The gate badge is deleted outright. Nothing replaces it in product UI.**
The work-item-type gate (§11.4.1) is a rule about *whether* this section renders.
A section that has rendered must not then announce the condition that let it
render — that is build detail, and §12 already bans naming things by how the
system is built. `type = Requirement → gauge shown`, in any casing or phrasing,
is banned from the product. Its legitimate home is the design mockup's own
annotation vocabulary, where it is visibly not part of the app.

In its place, one line of real copy directly under the `Quality` eyebrow, at
`text-xs text-ink-3`:

> **How well this requirement is written. req2ado's own read — not an Azure
> DevOps field.**

The existing `InfoTip` stays and keeps its remaining job: that the number comes
from a single LLM judgment on a 0–100 scale, and is not part of the work item
written to ADO.

**2. The provenance line becomes two lines, plain first, standard-name-free.**
Replacing the single "Judged against EARS, INCOSE, ISO/IEC/IEEE 29148, and your
knowledge base" plus its `InfoTip`:

> *(primary, `text-sm text-ink-2`)*
> **Scored on how the requirement is written — its wording, not its engineering
> content.**
>
> *(secondary, `text-xs text-ink-3`)*
> **The checklist follows established requirements-writing practice — the same
> checks a systems engineer would run by hand when reviewing wording. Your
> knowledge base contributed 2 documents.**

No standard's name appears in either line, including in the secondary line —
"established requirements-writing practice" is the entire disclosure; it does
not expand into "which practice" anywhere on screen or in a tooltip. The KB
sentence is present only when citations exist, and carries the **real count**
— never the bare phrase "and your knowledge base", which asserts grounding
without evidence (§12: never fabricate a number; a count with a real
denominator is exactly what this is). With no citations the secondary line ends
after "reviewing wording by hand."

Both lines stay gated by §11.4.1's type check, as that section already requires.

**3. Each category row states what it means, on screen.** The row keeps its
`.hoverable-row` geometry (§6) and gains a second line: the plain-language
question the category answers, at `text-micro text-ink-3`. The wording already
exists in `QualityGauge.tsx`'s `KNOWN_CATEGORY_DESCRIPTIONS` — it is being moved
out of the `InfoTip` and onto the surface, not written from scratch.

**A correction to carry forward.** §11.4.1 describes the categories as the fixed
set *(clarity, testability, atomicity, style, rationale)*. **They are not fixed.**
`quality_category_scores` is a dynamic `Record<string, number>`
(`model.py:62`, `_response_schemas.py`'s `additionalProperties`), and when an
organisation has ingested its own quality checklist into the knowledge base the
model derives the category **names from that document** instead. A sixth
category, `completeness_as_requirement`, is appended by the prompt in *every*
branch. Any copy, mapping, or layout in this section must therefore survive an
unknown category key. Fixed-width label columns and hardcoded five-row layouts
are violations of this, not stylistic choices — and
`pipeline.worker.ts:202` still declares the old fixed five-key shape, which is a
real stale type and a §18.1 row.

**Per-metric explanation — what exists, and what does not.**

| Layer | Status |
|---|---|
| Per-category **numeric** subscores, 0–100 | **Exists end to end.** `quality_category_scores` → `qualityCategoryScores` → rendered as bars today. |
| Per-category **definition** ("what does Clarity mean") | **Exists, client-side and static.** `KNOWN_CATEGORY_DESCRIPTIONS`. Identical for every item. |
| Per-item **flags** with fix-oriented prose | **Exists, client-side and static.** 13 closed-vocabulary codes in `quality_issues`, each with a written remedy in `utils/labels.ts`'s `QUALITY_ISSUE_LABELS` — e.g. `vague_term` → *"Uses a subjective word … replace with a measurable value."* Rendered today as an unranked amber chip cloud labelled "Active Flags", with the remedy hidden in a `Tooltip`. |
| **Why *this* item scored *this* number** on a given category | **Does not exist at any layer.** No field, no schema slot. `categoryScores` values are `{"type": "integer"}`. |
| **How to raise *this* item's score** on a given category | **Does not exist at any layer.** |
| Which flag belongs to which category | **Does not exist as data.** A candidate mapping is sketched in a code comment (`model.py:56-60`) covering 5 of 13 codes and only the generic category names. |

So Eden's ask splits cleanly into a stage that needs no backend and a stage that
does. **Build them in this order.**

**Stage 1 — regroup what is already computed. Frontend only.**
Move each flag out of the "Active Flags" cloud and under the category bar it
belongs to, and render its existing `QUALITY_ISSUE_LABELS` remedy as **visible
text, not a tooltip**. The mapping is new code — a new
`utils/qualityCategories.ts` exporting `categoryForIssue(code): string | null`
— but the prose it points at already ships.

Three degradation rules are mandatory, because the mapping is partial by
construction:

- A code with no mapping is **not dropped**. It stays in a group beneath the
  bars titled **Other flags** with the same visible remedy text.
- When the categories are **KB-derived**, the mapping does not apply at all —
  its keys are the five generic names. Every flag goes to **Other flags**, and
  no flag is guessed into an org-defined category.
- The two-column `Classification | Active Flags` row (`NodeDetailPanel.tsx:225`)
  keeps `Classification` and loses `Active Flags`, which has moved. It becomes a
  single labelled group, not a half-empty grid.

Stage 1 already answers most of "why is Rationale 58": the item carries
`missing_rationale`, and the remedy sentence sits under the Rationale bar
instead of three components away.

**Stage 2 — the real per-item answer. New data, end to end.**
Each category entry becomes an object rather than an integer:

```
categoryScores: {
  rationale: {
    score: 58,
    why:  "…quotes or names the part of THIS item's text that cost it points…",
    fix:  "…one concrete change to make…"
  }
}
```

`why` must reference the item's actual wording — a generic restatement of the
category definition is a failed implementation of this field, because that is
precisely what Stage 0 already had. `fix` is one action, imperative, in the
same voice as `QUALITY_ISSUE_LABELS`.

This touches: `_response_schemas.py` (`scores_schema()` and
`epic_feature_scores_schema()` — the `additionalProperties` value type changes
from `integer` to an object), both `.v1.txt` scoring prompts and
`orchestrator_llm_client.py`'s three `category_instruction` branches,
`scoring.py`'s `_parse_category_scores` (which must keep its all-or-nothing
tolerance — a malformed entry discards the whole breakdown rather than
half-populating it), `model.py`'s `QualityCategoryScores` alias, the regenerated
`shared/ts` type, `dry-run.service.ts`, `pipeline.worker.ts`, `DiffTree.tsx`,
and `QualityGauge.tsx`. **No database migration** — `dryRunDiff` is a JSON
column with no per-entry table. One hard constraint carries over from
`_response_schemas.py`'s own header: bounded-`maxItems` top-level arrays wedge
the GBNF grammar compiler; keep the dynamic `additionalProperties` shape.

Until Stage 2 lands, a category row that has no flag mapped to it shows its
definition line and nothing else. It does **not** show an empty "Why this
number" heading with no content — an empty labelled slot reads as a bug.

**The disclosure pattern: expand in place, on the row.** Not a side panel, not a
popover.

- The dialog is settled at **two** panes (§11.4). A side panel is a third, and
  reopens an argument §11.4 closed.
- A popover would be a **new overlay type** in a surface that already sits
  inside a takeover `Dialog` — an overlay over an overlay, with its own focus
  trap and its own dismissal rules.
- The app already owns exactly this mechanic: `CollapsibleWarnings` (§11.3.3)
  animates `grid-template-rows: 0fr → 1fr` because `height: auto` is not
  transitionable. Reuse it verbatim. `SectionResults` and `FigureDescriptions`
  use the same one (§11.3.2). This is a fourth instance of an established
  pattern, not a fifth pattern.

Mechanics: the row becomes a `<button>` with `aria-expanded`, keeping its
`.hoverable-row` treatment; a `ChevronRight`/`ChevronDown` pair (§10.1) sits at
the row's end; **all rows are closed on first render**, because a reviewer scans
five bars before choosing one to interrogate; **more than one row may be open**,
matching `CollapsibleWarnings`; and the open state resets when the dialog's
selected node changes, for the same reason `NodeDetailPanel` already resets its
edit draft on `entry.localId`.

The expanded body carries, in order: **Why this number** (Stage 2 `why`), any
flags mapped to this category with their remedy text (Stage 1), and **How to
raise it** (Stage 2 `fix`). It ends with one `.liftable` action, *Ask the
assistant to fix this*, which writes a ready prompt into the chat composer
rather than sending it — the reviewer stays in control of the turn. That action
is gated by `canEditEntry` like every other mutation affordance in this dialog,
and is absent, not disabled, when the job is closed (§16.22).

#### §11.4.4 — Re-check quality after an edit

**Amended 2026-11-20 (§11.4.6).** After a reviewer accepts an assistant's suggestion for a scored Requirement, one re-score runs automatically, and an
Undo restores the previous text with its stored scores. Every other text edit still goes stale and waits for "Re-check quality".


**This closes the gap logged in §11.4.2 and removes the §14 exclusion.** It is
**not a frontend change.** It requires a new ingestion route and a new
orchestrator route, and it has a prerequisite that is easy to miss (below). Any
attempt to satisfy this section by asking the chat model to "re-evaluate" is a
fabrication: the chat payload does not even carry `qualityScore`
(`ChatTurnItem` has `type`, `title`, `description`, `childType`,
`qualityIssues` only), so the model would be inventing a number from prose. That
is banned by §12's never-fabricate rule.

**Why it is needed.** `quality_score`, `quality_issues` and
`quality_category_scores` are written exactly once, by `_apply_quality_scores`
(`scoring.py:352`), reachable only from a full SURVEY leveling run.
`editDiffEntry` (`jobs.service.ts:395`) spreads the patch over the existing
entry, so the quality fields **survive every edit unchanged and unmarked**. A
reviewer can rewrite a requirement from scratch and the panel will still show
the score of the sentence they deleted.

**Two triggers, one hook.** Both converge already:

| Trigger | Path |
|---|---|
| A manual title/description edit is saved | `NodeDetailPanel.save()` → `JobDetail.handleSaveEdit` → `api/jobs.ts editDiffEntry()` → `PATCH /jobs/:id/diff/:localId` |
| An AI-proposed edit is accepted | `ChatPanel.acceptProposal()` → `NodeDetailDialog.tsx:134-139` → the same `onSave` → the same `PATCH` |

So the staleness flag is set in exactly one place: `jobs.service.ts`'s
`editDiffEntry`, after the spread and before the `prisma.job.update`.

**Rescoring is user-triggered, not automatic on save.** Deliberately. It is a
real LLM call costing seconds; a reviewer commonly saves two or three times in a
row while working on one item; and a number that silently re-rolls under the
reader is worse than one that visibly waits. Save marks the score **stale**; the
reviewer decides when to spend the call.

**Four states. The gauge is always in exactly one.**

| State | What the gauge shows |
|---|---|
| **Scored** | §11.4.3's normal presentation. |
| **Stale** | Bars and numerals drop to `ink-3` — dimmed, still legible, **never zeroed** (§16.23). One row above them: *"Edited since this was scored. The numbers below are from before your change."* and a `Button variant="outline" size="sm"` with a `RefreshCw` glyph: **Re-check quality**. |
| **Re-checking** | The button is disabled and carries a `Spinner` with the label **Re-checking…**; beside it, *"Re-scoring against the current wording. This takes a few seconds."* No percentage and no ETA — there is no real denominator (§12). Bars hold their previous values, dimmed. |
| **Rescored** | New numbers, plus the deltas below. |

The concurrency guard is the project-standard one: a `useRef<boolean>` checked
and set synchronously before the `await`, a `useState<boolean>` driving
`disabled`, both cleared in `finally`.

**What the delta must show — the improvement is the point, not the new number.**

- **Headline:** the new score in `text-metric` tinted by its band, a delta chip
  beside it — `▲ +7` on `ok`, `▼ −5` on `danger`, and for no movement the words
  **no change** on `ink-3`, never `+0` (§16.23).
- **Beneath it:** `was 82`, in `font-mono tabular-nums`.
- **Per category:** each row that moved shows `58 → 74` and `+16`, `font-mono
  tabular-nums`, tinted by direction. A row that did not move shows **no delta
  ornament at all** — decorating fifteen unchanged rows to make one changed row
  findable inverts the signal.
- **Band crossings are named in words**, because that is the sentence a customer
  actually wants: *"Moved from Needs review into Solid."* On the headline, and on
  any category row that crosses. Only on a crossing — a row that improved without
  changing band gets its numeral delta and nothing more.
- **Cleared flags are shown once.** A flag present before and absent after
  renders as **Cleared: Missing rationale**, dimmed, in the category group it
  belonged to. New flags render normally. This is the most direct evidence the
  edit worked, and it is free — the rescore already returns the new `issues`
  list.
- **The delta is session state, never persisted.** Only the new score is written
  back. It survives node switches within the open dialog and is discarded when
  the dialog closes or the entry is edited again.

**Failure is stated, never silent.** *"Re-check failed — the scoring model
didn't return a result. The numbers below are still from before your edit."*
plus **Try again**. The gauge returns to **Stale**, not to **Scored**: a failed
rescore must never launder a stale number into a fresh-looking one.

**Backend work this required. Shipped — see §18 for the closed rows and their
deviations from this list's original text.**

1. **A new single-item ingestion route**, `POST /score-item` (this section
   originally sketched `/score/item`; shipped flat, matching this service's
   existing convention — e.g. `/dedup/check`). Today the only other
   scoring-capable route is `POST /level` (`main.py:792`), which takes a whole
   `CanonicalDoc` and runs the entire survey pipeline; it cannot score one
   item. The new route/`scoring.score_single_requirement_text` is a thin
   wrapper over `BatchedScoringClient.score_requirements_for_document`
   (`scoring.py:48`) with a one-entry `{"adhoc": description}` map, reusing
   `_parse_category_scores`'s all-or-nothing tolerance and the same
   `RequirementQualityIssue` enum filter, so a rescore can never hand the UI a
   shape the ingestion path would have rejected.
2. **A prerequisite: the rescore must judge the SAME categoryScores key set as
   the original score.** Shipped without the DB persistence this point
   originally called for — see §18's closed row for
   `resolveCategoryChecklist`'s sibling-fallback, which reuses a same-job
   sibling Requirement's already-persisted keys instead of a new `Job`
   column, since one whole-document scoring pass applies one checklist to
   every Requirement node in it.
3. **A new orchestrator route** — `POST /jobs/:id/diff/:localId/rescore`.
   Guards identical to `editDiffEntry`, plus `type === 'Requirement'` (see
   Scope limits below). Writes the three quality fields back into the
   `dryRunDiff` JSON and clears the stale flag. Returns only the updated
   `dryRunDiff` — not an explicit previous/new pair as originally planned
   here — because the frontend (`NodeDetailPanel`) already holds the previous
   score/categoryScores in its own props the instant before calling this
   route, and snapshots them client-side rather than having the backend echo
   back data the caller already has.
4. **`editDiffEntry` sets `qualityStale: true`** on the entry — one added field
   on a JSON blob, only when a real `description` change lands on an entry
   that already carries a `qualityScore` (a title-only edit changes nothing
   the score was judged against). **No migration**: `dryRunDiff` is a `Json?`
   column (`schema.prisma:78`) and there is no diff-entry table.
5. **Refetch the job summary after a successful rescore — checked, not
   needed.** `JobSummaryReport.flagged` (`api/jobs.ts:214`) exists in the type
   but is not rendered anywhere in `JobDetail.tsx` today (only
   `created`/`reused`/`dedupSkipped` are shown); there is currently nothing on
   screen for a rescore to leave stale. Revisit if a flagged-count tile is
   ever added.
6. **Frontend:** `rescoreDiffEntry()` in `api/jobs.ts`. No separate
   `components/QualityDelta.tsx` was created as this point originally
   proposed — `QualityGauge` gained the delta-rendering props
   (`previousScore`/`previousCategoryScores`) directly instead, staying the
   app's one gauge-rendering component. State ownership (which of the 4
   states is active, the pre-rescore snapshot, the re-entry guard) still
   lives in the caller (`NodeDetailPanel`), matching this point's intent that
   the gauge itself not own fetching.

**Scope limits.**

- **Requirements only.** Epic and Feature scoring exists server-side
  (`_score_epics_and_features`, `scoring.py:215`) but §11.4.1 gates the gauge on
  the work-item type, so there is no surface to rescore into. Do not add one
  here.
- **Manually added items are a different state, not a stale one.**
  `addDiffEntry` hardcodes `qualityScore: null, qualityIssues: []`
  (`jobs.service.ts:456-457`) — such an item has never been scored, so it shows
  **Not scored yet** and a **Score this item** action, never "edited since this
  was scored." **Not shipped this pass** — `Not scored yet` still renders with
  no action (§18.1); the underlying `POST /score-item` route it would call
  already exists and takes no `previous` score, so wiring it up is additive,
  not a new backend capability.
- **`SectionResults`' live-narration gauge is out of scope.** It renders with no
  `categoryScores` at all (the narration event does not carry them) and belongs
  to a job that is still running, where nothing is editable.

---

#### §11.4.5 — The redesigned dialog: issues first, the item beside its source, the assistant on request (2026-11-19)

This section **supersedes** the two-pane structure, the details stack order, the permanent chat column and the shortcut hint bar described
above where they differ. §11.4.0 (one mounted pane) still holds, now for the assistant drawer. §11.4.1 now covers Epics and Features
completely (below).

```
[▲▼] REQ 1.1.2.2  Title (dir=auto)…   New   [Edit E] [Ask C] [keyboard] [×]
3 of 17 · Low quality score.            [Exclude and next X] [Reviewed and next A]   (only when in the queue)
Issues: one line each, absent when clean ─────────────────────────────────────────
 ! Missing value in the source: TBD. Ask the author.                         Why >
 ! Quality 42 of 100. Weakest: testability (35).        [Re-check]           Why >
───────────────────────────────────────┬─────────────────────────────────────────
 PROPOSED (what lands in Azure DevOps) │ SOURCE  spec.docx > 3.2 Power > p. 14
 text, then figure / table, criteria   │ the quote from the document
───────────────────────────────────────┴─────────────────────────────────────────
 Parent · Type · Trace links · To discuss  (one plain list, no cards)   [+ Add child item]
```

- **The item text, its figure or table and the source quote are visible together, above the fold.** Medium width: the source sits under the
  text. Phone: one column (Issues, Proposed, figures, Source, details); Ask swaps the body for the assistant with a "Back to item" button.
- **Issues come first, one plain sentence each**, in the order fix, review, info, with a "Why" disclosure for the detail. The list is absent
  when there is nothing to say. What was a verdict line, a "Check:" line, a read-only paragraph, a needs-input card and a flag row is one
  issue each. Copy is in §12.
- **The assistant is a drawer.** The Ask button or the **C** key opens a 380 px column on the right; `ChatPanel` is mounted only while it is open,
  so stepping through items fetches no chat history. Esc or C closes it, focus goes to the composer on open and back to Ask on close. C
  matches by letter and by key code (Hebrew layouts), and does nothing while typing.
- **Suggestions come from the item and what is nested under it.** At most three, from its real weak categories (below the weak score, or named by a quality issue),
  then "Suggest a better title". An Epic or Feature is judged from the items nested directly under it, which the chat is given: it is offered "Restate it from its items" and "Check its items belong together" (only when something is nested there), and a stale score gets only the title suggestion. No generic list; no fake "I have read this"
  turn.
- **The shortcut hint bar is gone.** Each action carries `aria-keyshortcuts` and a visible key hint; a keyboard button opens a popover that
  lists J, K, A, R, X, U, E and C.
- **Epic and Feature.** Description, one line ("Covers 6 features, 41 requirements."), the source, the details list. **No quality, no
  grounding, no score, no "aren't scored" sentence anywhere**: they are not scored (pipeline, same change), and a flag that depends on a
  score or on grounding is Requirement-only everywhere (the tree, the queue, the dialog and the server's summary share one rule).
- Category names are shown in words ("Capability clarity"), never as the stored key.

**Additions, 2026-11-25** (`NodeDetailDialog.tsx`, `NodeDetailPanel.tsx`, `ProposalReview.tsx`):

- **Type** is a menu (`TypeControl`) listing only the types allowed where the item sits (a top-level item is an Epic; otherwise what its
  parent allows and what allows its children), with Undo, for an item this job creates and has not written
  (`PATCH /jobs/:id/diff/:localId/type`).
- **A suggestion says who made it.** One from With AI review (an Epic or Feature summary, or a weak requirement's rewording) is reviewed
  with the §11.4.6 flow and says "Suggested by With AI review while the job ran."; the assistant's own suggestions say nothing extra.
  Neither is ever applied without Accept.
- **What the file states**, a plain `dl` after Classification: Requirement type (a Requirement only; "Not stated in the file" when absent),
  "Tags from the file" (written to Azure DevOps) and "Marked in the text" with "(for filtering, not written)". Absent when there is
  nothing to say.
- **An Epic or Feature's own sections** (`ParentSections.tsx`), in place of the one-line coverage sentence: **Its decision**, when the
  new-job page proposed something for the heading it was built from (its proposal, reason and choice; a rename switches with Accept / Keep
  until the write, as a title edit; a level removal is fixed for the job and says "To change it, start a new job from this file." (owner
  decision, 2026-11-26)), then **Under it**: the items directly under it, each opening on click, left-out ones struck through and marked, and
  a live line such as "3 Features · 13 requirements will be written".
- **An empty Epic or Feature description says why:** "Empty. The file has no text of its own for this Feature, so no description is written."

**Changes, 2026-12-13 (owner decisions)** (`NodeDetailPanel.tsx`, `EvidenceStrip.tsx`, `QualityRow.tsx`, `SourcePane.tsx`, `ParentSections.tsx`):

- **The Source column is the location only:** the file, the section and the pages. The quote is no longer shown beside the item (it overloaded
  the dialog); this replaces "the source quote ... above the fold" above. An Epic or Feature keeps its "Section text" disclosure.
- **A Requirement's quality is one row** under its text, before notes: "Quality", the score ("95/100"), a short bar (decoration; the numbers
  are in the text), the band in words ("Solid", "Needs review", "Needs rework"), and "Weakest: <category> 75/100" only when a criterion is
  below its maximum. A score from before the last edit says "Scored before your last edit". The action that changes the score sits on the
  same row: Not scored yet + Score this item, Re-check quality, or, after a failed request, "Scoring did not finish. ..." + Try again.
  **Details** opens the breakdown, the score explanation, the source-wording match and the knowledge-base references directly under the
  row, with no box around it. This replaces the boxed "How this was scored" disclosure for a Requirement.
- **An Epic or Feature opens on what is under it:** "Under it" with a sentence count ("2 Features and 4 requirements will be written") and
  its items with the project's own type icons, then Parent and Move to, then notes, then the section text.
- **Notes start as one "Add note for the author" button** when nothing is parked; it opens the form with the box focused.
- **"Suggest from its items"** sits next to an empty Epic or Feature description when items under it will be written: it sends the chat's
  "Restate it from its items" request; the answer is a suggestion, applied only on Accept.

#### §11.4.6 — Reviewing an assistant's suggestion next to the original (2026-11-20)

A suggested rewrite used to appear only as a small card in the 380 px chat drawer: the suggested title and text, one line "Predicted score: 45 → 78",
and no sign of the original. The reviewer could not see what changed, and the numbers hid on the far side of the drawer. This section replaces that card.

**Where it lives.** The comparison is shown in the dialog body, in place of the Proposed column ("review mode"), with the Source column beside it, so
the first check ("is it still faithful to the source?") needs no scrolling. The chat drawer keeps only a summary card (the predicted grade, a warning
count and a "Review change" button). The proposal and its check belong to the dialog, not to `ChatPanel`, so they survive closing the drawer and
stepping to another item (§11.4.0 still unmounts `ChatPanel` with the drawer). Below `lg` review mode replaces the body, with a "Back to chat" button.
Below 56rem of dialog width the Source drops under the comparison.

**The comparison.** The title is always two lines, "Was" and "Now". The description is compared by words, never by characters: first the text is split
into blocks (paragraphs, list items, trusted `<table>` blocks), then the words inside matching blocks are compared as Unicode words (`Intl.Segmenter`),
so a Hebrew prefix letter does not break a match; a number or an identifier is one token, so a dropped "461G" is one deletion. A table whose rows and
columns are unchanged is compared cell by cell, otherwise both versions are shown. Deletions are `<del>` (strikethrough and a red tint), insertions are
`<ins>` (underline and a green tint), each with hidden "deleted" / "inserted" text, and a summary line says how many changes there are. Marks isolate
their text direction, and each block sets its own (`dir="auto"`). The "Changes" view is the default when at most about 40% of the words changed; past that,
or beyond 20 000 tokens, "Side by side" shows both versions in full and says why. The reviewer's last choice is remembered.

**The grade.** Only a Requirement's description is scored, so only that has a grade; titles are not scored and Epics and Features are not scored at all
(§11.4.1). The strip says it is a prediction, from the same scorer as the item's own score: "Predicted 45 → 78, up 33." A change of 5 or less is
noise ("about the same"). Category rows show the changed categories (a difference above 5, at most four) as "Testability 35 → 80". States and their
exact words: predicting, "Predicting the suggestion's score… 12 s"; late (over a minute), "Still predicting (75 s). You can apply without it; the
score appears here if it arrives."; unavailable, "No predicted score: the scorer did not answer. The warnings below still apply."; a title-only suggestion,
"Titles are not scored. The text is unchanged, so the score stays 45."; a stored score that differs from the comparison's own "before", "The current
text was re-scored with the suggestion (45); its stored score is 42."; low confidence is added when the scorer says so. An Epic or Feature shows no strip.

**Actions.** Accept applies the whole suggestion; its menu also offers "Title only". (There is no "Text only": a new text under an old title was never
judged as a pair; Edit first covers custom mixes.) Applying asks first when the score is predicted to drop by more than 5, a warning says content was
probably lost, or the check could not run ("unchecked" is not "fine"). "Edit first" opens the edit form filled with the suggestion. "To be discussed"
parks it as before. Reject discards it. After Accept an "Applied. Undo" bar appears and **one real re-score runs
automatically** (an amendment to §11.4.4, which re-scored only on request: this is one deliberate action, not repeated saves); the prediction is then
replaced by the real score ("Predicted 78 · Scored 74"). Undo restores the previous text and its stored scores from a saved revision, so no fake
re-score is needed. Keys: Ctrl/Cmd+Enter accepts and Esc leaves review mode (the suggestion stays pending); there is no new single-letter key, because
one key overwriting text is too easy to press by accident. A suggestion that is pending when the reviewer steps to another item is kept with the
item: the issues list says "1 suggestion waiting" with a link back.

**Accessibility.** The result of the prediction is announced once through the dialog's status region ("Predicted score ready: 45 to 78"); the ticking time
is not. Focus goes to the comparison heading when review mode opens and back to the "Review change" button when it closes. Everything reflows to one
column, wide tables scroll inside their own region, and nothing has a fixed height (text spacing, §13).

**Not built, deliberately:** accepting changes one by one, a character-level diff, a grade for a title or an Epic, accepting automatically when the
score goes up, and synchronised scrolling.

### §11.5 — The diff-review tree: reparent, reorder, and place new items

**The problem being fixed.** Auto-grouping sometimes produces a catch-all
Epic — `(auto-grouped) Other Sections` — for sections that fit no real Epic. A
reviewer looking at that today has no way to fix it before confirming to
ADO: `DiffTree.tsx` is read-only apart from exclude/edit, and `AddChildForm`
only creates an item under the one node its dialog was opened from. This
section specifies reparenting a node (drag, or a keyboard-friendly picker),
reordering siblings, and creating a new item under any valid parent — all
scoped to `status === 'diff_ready'`, before any ADO write.

**Row geometry: one new leading track, parameterized, not forked.**
`GRID_TEMPLATE_COLUMNS` (`DiffTree.tsx:277`) is a single literal string
shared by the sticky header and every row — its own comment already calls
this out as the single source of truth. Do not fork it into a
`canMove`/`!canMove` variant. Add the grip track as a CSS custom property on
the wrapper that already carries `--clause-w`/`--status-w`:

```
gridTemplateColumns: 'var(--grip-w, 20px) 32px var(--clause-w, 44px) minmax(0,1fr) var(--status-w, 108px) 100px 36px'
```

with the wrapper setting `--grip-w: canMove ? '20px' : '0px'`. The header
gains one matching empty `<span />` in that position so columns still line
up when `canMove` is false (a job not in `diff_ready`).

**The drag affordance never lifts, never shadows.** §6/§16.19 stand: rows
stay `.hoverable-row` and nothing else. The grip (`GripVertical`, lucide) is
a *child*-visibility concern, not a new row hover — reuse the exact pattern
already shipped and tested at `JobsList.tsx:308,338`
(`group` on the row, `opacity-0 transition-opacity duration-instant
group-hover:opacity-100 group-focus-within:opacity-100` on the child),
asserted by `JobsList.test.tsx:189`. No new hover system is introduced.

**Drop feedback, three states:**

| State | Treatment |
|---|---|
| Valid, drop *inside* (reparent, appended last) | `bg-accent-soft` + dashed `border-accent` on the row |
| Valid, drop *before*/*after* a sibling (reorder) | `border-t-2 border-accent` on the target row, indented to the landing depth |
| Invalid target | `bg-danger-soft` -- computed client-side from the same `canNest`/cycle checks the server enforces, so an invalid target is visibly rejected before release, not after a round-trip |

**This does not reuse `.hoverable-row::before`.** That pseudo-element is
already a 2px **vertical** left rail used for hover/selection
(`index.css:465-469`). The before/after drop line is a 2px **horizontal**
line at the row's top edge — a different signal on a different axis. Using
`border-t-2 border-accent` keeps the two visually and mechanically distinct;
box-sizing is `border-box` and react-window pins the row's height inline, so
the extra border is absorbed rather than growing the 40px row.

**Three badges, all informational, none blocking:**

- **`same tier`** (`bg-danger-soft`/`border-danger-border`/`text-danger-ink`,
  matching the existing `row-tag` treatment) — appears when a node's parent
  shares its own category (Epic-under-Epic, etc.). Confirmed against this
  environment's real on-prem Azure DevOps Server 2022.1 (GA REST API 7.0, not
  7.1 — `mcp-ado-server/src/config/env.ts:13-19`): the Work Item Tracking API
  accepts a same-category parent-child link outright; only ADO's native
  Backlogs hub refuses to reorder it and shows just the leaf item on sprint
  backlogs/taskboards. Ingestion already emits these links today
  (`root_regrouping.py`'s sub-requirement case, the catch-all-Epic wrap), so
  blocking them here would make existing trees unfixable. Flag, don't block.
- **excluded-parent warning** — appears when a node's new parent is
  (transitively) excluded. `confirm()`'s `isExcluded()` walks ancestry
  (`jobs.service.ts:1133-1143`), so reparenting under an excluded node
  silently drops the *entire subtree* from the confirm with no per-row
  indication today. Same posture as `same tier`: warn, never block — the
  reviewer may be excluding the parent on purpose.
- **"already in ADO" lock icon** (`text-ink-3`, icon-only — not a chip, since
  it applies to every matched row, common enough that spending truncatable
  title width on it isn't worth it) — appears on every `reuse`/`dedup_skip`
  row. Investigated end-to-end (orchestrator's `confirm()`, `moveDiffEntry`,
  `validateCreatedTree`, `attachFigureToAdo`) after the question "how do we
  maintain tree order without overriding existing ADO relationships": data
  integrity was already sound going in — `confirm()`'s `toLink` filter
  (`jobs.service.ts`) unconditionally excludes both actions from
  `linkParentChild` (ADO enforces at most one Parent relation per work item;
  confirmed live, re-adding one 400s with TF401349), and there is no
  relation-*remove* path anywhere in `mcp-ado-server` for a rejected move to
  even worry about undoing. The real gap was communication, not correctness,
  plus a genuine asymmetry worth flagging: this row's OWN position is
  cosmetic-only when moved, but a brand-new item placed as ITS CHILD really
  does link to it in ADO on confirm — a real, permanent write onto an item
  that (for `dedup_skip`) was only a probabilistic match. The tooltip states
  both halves. Same neutral, non-warning treatment `ActionBadge`'s own
  non-link chip already uses (this is a fact about a read-only property, not
  a hazard) — see `NodeDetailPanel`'s matching "position is also read-only"
  sentence (appended to its existing matched-entry read-only message) and
  the Status column `InfoTip`'s extended copy for the other two places this
  same fact now surfaces.

**Scope: drag-and-drop is for short, in-viewport moves only.** `MoveToPicker`
below is the stated, supported path for any move that needs to cross a
scroll boundary — this is a deliberate scope decision, not an oversight, and
DnD is not expected to auto-scroll robustly across the whole tree.

**Drag mechanism: `@dnd-kit/core` (`MouseSensor`), not native HTML5 DnD —
switched after initial deployment, following real user feedback that native
drag remained unreliable even after three targeted fixes.** The first
shipped version used native HTML5 DnD, matching `FileDropzone.tsx`'s
existing precedent. In real use it lost reliably to the browser's own drag
arbitration: dragging over a Requirement's long title competed with text
selection (fixed with `select-none`); the `WorkItemTypeBadge` `<img>` and
`ActionBadge` `<a>` are natively draggable regardless of any ancestor's
`draggable` attribute (fixed with `draggable={false}` on both). Even after
all three fixes, the user's own report was "I try to grab the 6-dot grip
icon, that works — from other positions it sometimes works" — native DnD's
per-element drag arbitration has more edge cases than any one fix closes.
`@dnd-kit/core`'s `MouseSensor` drives the whole gesture from
mousedown/mousemove/mouseup instead of the browser's native
dragstart/dragover/drop events, so none of that native-element arbitration
is ever in the loop — grabbing anywhere on the row (still guarded against
interactive children, same as before) is reliable everywhere, matching the
approved mockup's own "grab anywhere" behavior. `MouseSensor`, not
`PointerSensor` — this is a desktop reviewer tool (native HTML5 DnD never
supported touch either), and it sidesteps `PointerEvent` gaps some
environments have. `@dnd-kit/sortable` was considered and rejected: this
tree's drop semantics (three-way before/inside/after with tier validation)
are richer than flat-list reordering, so the lower-level `DndContext`/
`useDraggable`/`useDroppable` primitives are used directly, with `canNest`/
cycle validation as custom logic on top — unchanged from the native-DnD
version. No `<DragOverlay>`: dnd-kit measures whatever a `DragOverlay`
renders *instead of* the dragged row the moment one exists
(`draggingNodeRect = dragOverlay.rect ?? activeNodeRect`), which would throw
off the before/inside/after math against this row's own real geometry — the
row itself follows the pointer via `useDraggable`'s own `transform` instead,
same pattern any dnd-kit sortable-list example uses without an overlay.

**`MoveToPicker` — a new §7 Overlay-category component**, popover geometry
per §5, filterable by title and by `customerId` (the clause id reviewers
already recognize from the tree, e.g. `§3.4.1` — reused rather than
inventing a parallel index), with the matched substring highlighted. This is
the keyboard-accessible path and the only practical path once a document has
enough items that dragging across a scrolling list stops being usable.
Mounted in two places, both via the same shared `frontend/src/lib/
moveValidation.ts` validity rule DiffTree's own drag-and-drop uses (one rule,
two callers, not two independently-drifting copies): `AddChildForm`'s parent
field (choosing a parent for a brand-new entry) and `NodeDetailDialog`'s new
`MoveEntryControl` (reparenting an *existing* entry — this specific mount did
not exist until audited and closed; earlier text in this section claimed the
keyboard path as already complete when only the former existed, leaving
reparenting mouse-drag-only in practice). Available regardless of the
entry's `action` — a `reuse`/`dedup_skip` entry's own display position is
legitimately movable via this control too, matching drag-and-drop's scope
exactly (see the "already in ADO" badge above for why that's safe).

**The tree toolbar has a persistent "+ New item" entry point — added after
initial deployment, following real user feedback that creation was
undiscoverable.** The first shipped version buried item creation entirely
inside `AddChildCard`'s "Add child" affordance in an existing node's own
detail dialog, with no way to create a first-class item with no anchor at
all (a brand-new top-level Epic, the most common real starting point).
`AddChildCard`/`AddChildForm` now both take `parentEntry` as **optional** —
the toolbar mounts them with none, defaulting to the top category at the
root (always legitimate: the top category can always root) — and the
trigger reads "New item" instead of "Add direct child WI" whenever there is
no anchor. **SURVEY mode only**: BASELINE's type is mechanically inherited
from a real anchor's own `childType`, so an anchor-less BASELINE creation
has no coherent "what type may I add" answer, matching this section's
existing BASELINE/SURVEY split for the parent field itself.

The toolbar trigger is a quiet `ghost` button (`AddChildCard` `compact`), not a
full-width outline one: adding an item is occasional and must not read as the
page's primary action. The item-details dialog keeps the full-width trigger.
The tree opens with every Epic open, the first Feature that has children open
(so a reviewer sees real Requirements on arrival) and every other Feature
collapsed.

**Drag-and-drop applies to local state immediately, not after the
round-trip — added after initial deployment, following real user feedback
that the server-round-trip-only version read as laggy against the design
mockup's zero-latency local drag.** `applyMoveOptimistically`
(`frontend/src/lib/applyMove.ts`) mirrors `JobsService.moveDiffEntry`'s own
splice algorithm and is applied to `diff` state the instant a drop lands, no
different in spirit from any optimistic-UI pattern elsewhere in the app —
the server's response still overwrites it moments later on success, and a
snapshot taken just before the optimistic apply is restored on failure
(mirroring every other diff mutation's error handling). Safe specifically
*because* DiffTree's own client-side `canNest`/cycle validation already ran
before `onMove` was ever invoked (§11.5's own `MoveToPicker`/DnD validity
text above) — the only ways the server can still reject a client-validated
move (an already-linked entry, a stale mismatched anchor) are both rare
edge cases, not the common path, so an optimistic apply is right almost
always and cheaply reverted on the rest. Deliberately **not** the
`canNest.ts` duplication pattern (no drift guard) — that duplication exists
because `canNest` is a *validation rule* that must never disagree between
client and server; this is a *display preview* the server's own response
always overrides, so a drift here degrades to "briefly shows the wrong
order," never a correctness bug.

**Ratchet baseline: `DiffTree.tsx` and the new `MoveToPicker.tsx` ship at
zero**, not merely "must not grow" — `DiffTree.tsx` currently has no entries
in either `palette.test.ts`'s hex baseline or `tokens.test.ts`'s pattern
baseline, so any new raw hex, arbitrary size/radius/duration, or bare
`transition` in this work is a first offender, not an increment.

### §11.6 — The review queue, the evidence strip, bulk approval and the write summary (P17a-P17d)

**Files:** `utils/reviewQueue.ts` (`buildReviewQueue`, `riskTier`, `riskReason`),
`utils/diffTreeOrder.ts` (the one definition of drawn order, shared with
`DiffTree`, the dialog's previous/next and the queue), `components/EvidenceStrip.tsx`,
`utils/qualityCategories.ts` (`weakestCategory`, `WEAK_CATEGORY_SCORE`,
`categoryLabel`), `components/NodeDetailDialog.tsx`, `pages/JobDetail.tsx`,
`store/uiPreferencesStore.ts` (the shortcuts switch), `components/BulkApproveDialog.tsx`
(P17c), `utils/warningKinds.ts` (`clean_items`), `utils/reviewQueue.ts`
(`cleanApproval`, `spotCheckSample`, `reviewQueueModeReducer`: modes `off`, `queue`,
`spotCheck`, `done`), `hooks/useUndoAnnouncement.ts`, `components/WriteSummary.tsx`,
`utils/writeSummary.ts`, `utils/approvalBreakdown.ts` (P17d); server side
`orchestrator/src/modules/pipeline/write-plan.ts` (the write's rules, shared by
`confirm()` and the preview).

**What the queue is.** A "Review in risk order · N" button above the tree opens
the details dialog on the riskiest item still to review and steps through
the rest. It is the existing reviewer flow, not a second one: *accept* is the
existing "reviewed" mark and *reject* is the existing "exclude". Nothing new is
persisted, nothing is written to Azure DevOps, and the confirm and
acknowledgement gate is unchanged. BASELINE and SURVEY keep their distinction:
a BASELINE item has no scores, so it ranks as "clean".

**Order.** Blocking (named by a "fix before confirming" warning) first, then low
score, then flagged (a "review" warning counts here), then clean. Within a tier
the lowest quality score comes first, unscored last, and ties keep the order the
tree is drawn in. "Flagged" and "low score" reuse `diffFlagging`'s definitions;
there is no second threshold. Left out: items already reviewed, excluded or
under an excluded ancestor (confirm drops those too), and items that are not
written (reuse and near-duplicate).

**Keys, in the open dialog.** A or R marks reviewed, X excludes, J and K step,
U undoes the last queue action, E edits. Marking is optimistic and undoable;
exclude waits for the server (the tree is replaced by its reply) and offers
Undo. A failed save returns the reviewer to that item. When the last item is
done, a "Review queue done." row takes focus, because the button it was opened
from is gone. `ui/Dialog.tsx` returns focus to the opener for every dialog.

**What the keys do in each mode.** The hint row is shown while shortcuts are
on and the dialog can step (it has `onNavigate`), under the reason banner when there is
one, in a thin row of its own when not. Each hint appears only when its action is
available: A or R only while the item is not yet reviewed, X only when the dialog can
exclude and the item is not reviewed, U only when there is something to undo with, E
only when the entry is editable; J and K are always listed. `spotCheck` offers "Looks
right and next" and exclude, not a plain mark. The row is drawn but hidden from screen
readers (`aria-hidden`), because the buttons carry `aria-keyshortcuts`. Letters match
by the typed key, or by the physical key only when the typed key is not a Latin letter
and is a single character, so they work on a Hebrew layout. A dead key, IME
composition, Shift, Ctrl, Meta or Alt, a held (repeating) mark, exclude, undo or edit
key, and a key typed in a menu, select, combobox, option or text field (including one
inside a shadow root) never trigger a shortcut. While a save
is in flight the mode buttons are `aria-busy` and `aria-disabled` (never `disabled`,
which would drop focus), presses do nothing, and "Still saving. Try again." is
announced. Buttons carry `aria-keyshortcuts` while shortcuts are on.

**Saves are ordered.** Review-flag saves go out one at a time, so an Undo never
overtakes the mark it undoes. Each item has a write sequence; a failed save rolls an
item back only while it is still that item's newest write, and to the last state the
server confirmed. Undo takes back only items still reviewed with the same recorded
method and not excluded; with nothing left it says "Nothing left to undo." A save that
settles after the page moved to another job changes nothing.

**Shortcuts are switchable.** The browser-only "Keyboard Shortcuts" switch in
Settings (on by default) turns off every single-key shortcut and its hint line
(WCAG 2.1.4). The hint line wraps between hints, never inside one, and uses a
logical margin, so it neither runs past the dialog at 390 px nor loses its gap
in a right-to-left layout.

**Announcements.** Results are spoken from a polite status region inside the
open dialog, because the page behind a modal is hidden from screen readers; a
second region on the page carries the same text when the dialog is closed.
Repeating a message alternates an invisible trailing character so the region
speaks again.

**The evidence strip.** One band above the details, for every item including
clean ones: the source file, section and page (`SourceProvenance`), the KB
documents that informed the score (`KbCitationChips`), and the weakest rubric
category with its score and the organisation's own checklist text when one was
matched. Rules:

- **The source wording is fetched, not stored.** Only offsets are stored with an item, so the server re-reads the span from the original file
  the job kept (`GET /jobs/:id/diff/:localId/source` re-parses it through ingestion's `/source-excerpt`, no model call) and the strip
  quotes it: a `blockquote` (`dir="auto"`, 68ch, paragraph breaks kept) under a small caption, "Shortened." when it was cut at 1,500
  characters. Three captions say what the quote is: **Source wording** (the item's own span), **From a table in the source** (a table-derived
  item: the table's cells, narrowed to the matching row when the Customer ID finds one) and **Written from this part of the source** (a SURVEY
  item has no span of its own, so the quote is the whole section it was written from). While it loads, two static skeleton lines (the
  1-second delay, no shimmer) in a `role="status"` box; a late answer for a previous item is never shown under the next. When there is no
  quote to give (the original was not kept or is gone with the job, the item has no source location or is a grouping item the pipeline added
  (`synth_`), the file is a scan that could not be re-read, or the request failed) the strip falls back to "The original wording is in the
  source file, at the location above." and says nothing worse; without a source location it says "No source location recorded." The quote
  stays in view beside the evidence, not inside "How this was scored".
- **Scoring state is the details pane's to say.** Whether an item is scored, or its
  scores are stale, is said by the gauge box and its re-check action. The strip
  mentions scoring only for a fresh score: the scoring note and the weakest-area row
  both need one, and with no fresh score the strip says nothing about scoring.
- **One weakest-category rule.** `weakestCategory` is the single owner: lowest
  score, a real 0 counts, non-finite scores are skipped, ties go to the
  alphabetically first key. The chat passes `below = WEAK_CATEGORY_SCORE` (70) to
  aim a rewrite only at a weak category; the strip names the lowest for every
  scored item. The bar is mirrored in ingestion's chat prompt and a frontend
  test fails if the two differ (in CI it also fails when the ingestion file is missing,
  rather than skipping as it does locally).
- **The panel does not repeat it.** The dialog passes `hideSources` to
  `NodeDetailPanel`, so provenance appears once. A caller that renders the
  panel without an `EvidenceStrip` must not set it; a panel test pins the
  default.
- **Right-to-left.** Free-text blocks carry `dir="auto"` and inline names
  (file, section, citation labels) sit in `<bdi>`.
- **Screen readers.** The weakest-area row carries visually hidden punctuation so
  it reads "Weakest area: Testability, 35 of 100", not loose words and a number.

**Approve all clean (P17c).** A button "Approve N clean items" opens a
confirmation that cannot be skipped through: a spot-check comes first.

- **Clean means** the queue's clean tier and, in SURVEY, scored and not `qualityStale`
  (`cleanApproval` in `utils/reviewQueue.ts`). Info warnings do not disqualify.
  There is no new threshold; it is the existing flag rule. Flagged, unscored
  and stale items are left out and counted in the dialog.
- **BASELINE too (2026-11-20).** BASELINE items are verbatim and carry no score, so
  there clean means no blocking or review warning only (`cleanApproval(..., 'baseline')`):
  score and staleness are not looked at, and Epics and Features are never offered
  (the structure tier, §11.5.1). The dialog (`BulkApproveDialog`, `mode`) names no
  score signal and says plainly that the items are copied word for word and were not
  scored, so the screen is weaker evidence and the spot-check matters more. Its
  "left out" line gives only "with warnings" and "Epics and Features". The spot-check
  sample is in tree order (nothing to order by score).
- **Spot-check is mandatory.** `spotCheckSample` picks min(N, max(3, ceil(N/10))) items (all of them when N < 3),
  evenly spaced from the lowest score, the same every time. The reviewer steps
  through them in the details dialog (queue mode `spotCheck`) and answers each
  with "Looks right and next" or excludes it. Approve stays disabled until every
  sampled item is checked, and the progress text describes the disabled button.
  Nothing is sent during the spot-check.
- **Approve** sends one request with all ids, is optimistic (the dialog closes
  at once and reopens with the reason, as a `role="alert"` notice, if it fails),
  and a toast offers one-step Undo. Cancel has initial focus; after the last
  "Looks right" focus returns to Cancel; after approving it moves to the queue
  button and "N items approved" is announced.
- **Tree filter.** "Show these items in the tree" uses the pseudo-kind
  `clean_items` (group `info`). It must stay in `KIND_META`: an unknown kind
  falls back to group `review`, which would offer "Mark all reviewed" and
  bypass the spot-check. The filter is cleared after approving.
- **Double submit.** Approve is guarded synchronously, so two clicks in one tick send
  one request. Undo of a bulk approval takes back only items that are still reviewed
  with method `bulk` and not excluded. Excluding a sampled item removes it from the
  checked set, so if Undo brings it back it must be looked at again.

**The write summary (P17d).** The confirmation for "Write to Azure DevOps" says where
the items go and what the write will do, from the server's own rules.
- **Source of the numbers.** `GET` or `POST /jobs/:id/write-preview` runs the same
  functions `confirm()` uses (`selectEntriesToCreate`, `selectEntriesToLink`,
  `selectTraceLinks`) on a simulated id map, honouring an optional row selection and
  what an earlier failed attempt already wrote. The UI only phrases the result. The write
  and the preview validate a selection the same way: one that is not an array of strings
  is a 400 on both; `null` is a 400 on the write (only a missing field means everything)
  and is treated as missing on the preview.
- **What it shows.** New items by type, items left out (excluded, or under an excluded
  parent), parent links, existing items that get children but no new parent link,
  trace links planned and not planned, how the items were reviewed, open warnings
  ("N warnings to fix and N to check ... You can still write."), the destination, and
  a "Back to the tree" button. The button reads "Write N items
  to <project>" ("Write 1 item to <project>" for one), and "Confirm and write" when the
  project name is not known or the check failed.
- **Rules.** The write is disabled while the check runs and when there is nothing to do
  at all (no new items, no parent links, no trace links); the reason is described to
  assistive technology. A retry after a failed write with only links left is enabled and
  reads "Finish writing to <project>". A check that fails or takes over 15 s shows
  "Couldn't check what will be written. You can still write." and never blocks the
  write. If the job leaves `diff_ready` while the dialog is open it closes with a message that
  depends on the status: for `writing` or `succeeded`, "already being written or already
  written"; for any other status, "the job changed ... nothing was written".
- **How items were reviewed** (page session only, never stored or sent): edited, one
  by one, bulk after the spot-check, bulk without it, marked reviewed from a warning
  list (`group`), reviewed earlier (before this page load), not reviewed.
- **Footer and size.** The footer wraps with the acknowledgement on its own row; an
  irreversible dialog opens on Cancel; dialogs cap to the screen height and the body
  scrolls so the buttons stay in view; a long project name truncates in the button
  while the accessible name stays whole.
- **Actions must look like buttons.** In this dialog Cancel is an `outline` button, not
  `ghost` (other confirmations keep a ghost Cancel). While the write button is off only
  because the acknowledgement box is unticked, a muted line next to it says "Tick the box
  above to enable this button." and the button's description carries it.
- **"Before you write:" shortcuts.** Outlined buttons, each shown only when it applies:
  "Review N unreviewed items" (closes the dialog and opens the risk-ordered queue),
  "Go to N warnings to fix" (closes the dialog, shows the tree tab and puts focus on the
  integrity warnings section), and "Show the N excluded items" (built in `WriteSummary`
  but not wired: the tree has no filter for excluded items yet, so it never renders). A
  shortcut closes the dialog without handing focus back to the header button, because the
  browser scrolls a focused button into view and the page would jump to the top and undo
  the move; plain Cancel still returns focus there. Touch targets are 44 px on a phone.

**Focus between dialogs.** `Dialog` accepts `returnFocusRef` and `restoreFocus`. Closing
the bulk confirmation returns focus to the "Approve N clean items" button; the hand-over
to the spot-check does not let the closing dialog take focus back.

**Evidence strip scoring note.** For a SURVEY Requirement that is new (`create`), the
strip shows the scoring note ("Scored on wording only, not engineering content.") only
when it has a fresh score (a `qualityScore` that is not stale), whether or not there is
a source location. The weakest-area row also needs fresh category scores. With no fresh
score the strip says nothing about scoring.

**Write dialog variants (2026-11-09).** The title and the confirm button depend on what
the preview says will happen:

| Case | Title | Description starts | Confirm button |
|---|---|---|---|
| Create only | Write these items to Azure DevOps? | This creates N new work items under <area path>. | Write N items to <project> |
| Create and links | same | same (the summary lists the parent links) | Write N items to <project> |
| Links only (nothing new to create) | same | This finishes writing the remaining links under <area path>. | Finish writing to <project> |
| Figures only (`figuresOnly`) | Attach figures to Azure DevOps items? | This attaches the figures to their items under <area path>. | Attach N figures to <project> |
| Links and figures | Write these items to Azure DevOps? | This adds the remaining links and attaches the figures under <area path>. | Finish writing to <project> |

Every variant ends with the irreversible warning; the figures-only one says "Attachments
must be removed directly in Azure DevOps afterward." Before the preview resolves the
button reads "Confirm and write". When the preview has
`figuresToAttach`, the dialog shows the advisory "Figures are attached by position.
Check each one next to its item before you write." When `figuresUnavailable` is above
zero a notice says those figures can no longer be attached (their image data was
removed, see the retention note in backlog item 37). `hasWork` false disables the
confirm button. If the preview takes too long the dialog says "The check took too long.
You can still write, or close this and try again." The summary's left-out line has a
"Left out of the write" shortcut that closes the dialog and turns on a matching filter
chip in the diff tree, so the reviewer sees exactly the excluded items.

**Figure cards in the item dialog (2026-11-09).** Each entry with figures shows a
"Figures" heading and one card per figure: a thumbnail (alt text "Figure n of m for this
item"), the description or a "No description" label, and the hint about position shown
once per item, not per card. "Move to..." opens a picker that lists only items that will
be created, each with "(in <parent>)". "Don't attach" is reversible: the card dims and
is labelled "Not attached", offers "Attach again", and the action shows an Undo toast.
For an item that is already written the controls are replaced by a locked note (the
server refuses the change). A failed manual upload says "Upload failed. Try again."
After a move, detach or attach, focus goes to the Figures heading, or to the panel root
if the heading is gone. Attach choices are stored as `detachedFigureIds` and the
per-entry `attachFigureIds` is computed by the server, never stored.

**Not built yet.** The Discussion-write mode and any link-append behaviour. A selection
the UI cannot make (`selectedLocalIds`) is supported by the API and the preview; the
UI never sends one.

**Verified, and not.** Queue, strip, bulk approval and the write summary: live at 1440 and
390 with reduced motion (the write dialog also at 390 x 500), the preview endpoints
against the running service (GET, POST with an empty selection, a malformed selection
returning 400). Bulk approval with real SURVEY scores was never seen (three real runs
produced no clean item). Not checked: Hebrew content and a Hebrew keyboard in a browser,
screen-reader speech, dark-mode contrast of muted text (light mode is 5.17:1 for `ink-3`
on `surface-alt`), the exit-animation order of the two-dialog hand-over in a real
browser, and the write against a real Azure DevOps server. Recorded Lows are in the
backlog (items 31 to 33).

#### §11.5.1 — The review queue's tiers and where it steps (built 2026-11-13)

Tiers, riskiest first: **blocking** (named by an open "Fix before writing" kind), **low score**, **flagged**, **clean**, **structure**.
*Structure* is an Epic or Feature with nothing blocking or flagged: quality scoring judges how a requirement is worded, not what a parent
contains, so a parent's score, and the model's confidence in it, never put it first. A parent keeps a blocking kind, a review kind, or low
grounding (a sign of invention). Structure items queue last, are never offered for bulk approval, and count as "unscored" in the approve-clean
summary. Within a tier: lowest score first, then tree order.

After a verdict the queue steps to the item **after** the one just dealt with (wrapping to the top only from the last), never back to the top
of what is left; an open item that drops out hands over to the item now in its place. `nextInQueue` in `utils/reviewQueue.ts`.

The four named groups of the owner's decision (Fix before writing, Check, Clean, Structure) map onto these tiers (Check = low score + flagged);
the group filter, counts and per-group counter are not built yet (plan slice 2, remaining).

### §11.7 — Knowledge Base, sign-in and connection status

- **"In your knowledge base" removes as well as lists (owner finding, 2026-11-26).** Every row has a ghost **Remove** (`Trash2`,
  "Remove <name> from your knowledge base"), with no SharePoint connection needed. A file the folder tree cannot reach is labelled in
  `text-xs text-warning-ink` with a tooltip saying why: **Legacy** (added before its SharePoint library was recorded) or **Not supported**
  (a type req2ado does not read; the server labels each document, its list guarded against ingestion's by
  `allowed-extensions.drift-guard.spec.ts`). Toggle chips **Legacy · n** and **Not supported · n** show those alone, with **Remove all n**.
  One destructive confirmation for one file or a group ("Remove N files", "cannot be undone"); removal deletes the stored chunks and
  rebuilds the scoring profile; the page then announces the result and reads the open folder again.

Written after the pages were built, from what they do. Each rule has a test; where a rule rests on a published guideline the source is named.

**Page shape.** Source bar (the folder link, its status in words, Refresh / Change / Reconnect) → explorer (folders, files with checkboxes, details) → batch panel
(only while a batch is on show) → knowledge-base health line. The grading rubric is **not** on the page: it opens in a dialog from the health line, the
ingestion report and a job's score explanation.

**Adding files.** Nothing is ingested before the user has chosen how jobs use the file: Search (retrieved only when similar) or Reference (the full text goes into
every job, so every job pays for it). One choice can apply to many files, any single file can be flipped, the choice is never preselected unless the user said to
remember it, and a suggestion states its reason. The per-file switch carries a visible word ("Reference"); a bare switch is not enough (§13).

**Selecting.** Checkboxes on files, "Select all" and "Select new" in a bar that appears only when it has something to do. Folders are left out of a selection unless
"Include subfolders" is on; while it is off the bar says how many subfolders are not included. Turning it off takes back anything selected below those folders.
Scanning shows how far it is in words ("3 folders, 41 files"), can be cancelled, keeps what it found when it stops early, and names what it left out. Limits are
stated, never silent: 200 files per batch, 50 MB per file, 5 levels, 100 folders.

**One library.** A knowledge base holds one SharePoint library. Adding from another asks first, in a destructive confirmation (§7) that says how many files go and
why, with Cancel as the safe path. Nothing is removed until it is confirmed. Browsing or changing the source removes nothing.

**Background batch.** Server-kept, so it survives leaving the page. States are words with an icon; one status region announces only the start and the end, never
each file; the progress bar names its reading ("1 of 4 files done"). Cancel finishes the current file and says so. A SharePoint token that runs out pauses the
batch and says what to do. The finished batch's report lists each file's outcome, a warning for a file that stored no text, and what each file gave the rubric.

**Names.** File and folder names are wrapped in `<bdi dir="auto">`, and a long unbroken name must wrap inside its container (`min-w-0` and `overflow-wrap:anywhere`
on any flex child that can hold one).

**Sign-in.** A split layout from `md` up (brand panel about 40%, form), the brand panel as a top band below it. Help for a field sits in the field's label row
(`labelExtra`), never beside the input. The brand panel is decoration: no control lives in it.

**Connection status.** One rail item, not three lights: "All systems OK", or "N need attention" with a count; it says "Checking connections…" until the first answers
and never shows a failure for a check that has not finished. Its popover lists each connection in words, when it was checked, "Check now", and where to fix it.
A rejected credential is danger; an unreachable service is a warning; a connection nobody set up is neither.

**Navigation rail.** Icons sit on one vertical line whether the rail is open or closed; labels stay in the page and fade, so links keep their names; the choice is
remembered; the toggle reports `aria-expanded`.

**Duplicate review.** An item skipped as a near-duplicate says so in words ("Already exists in Azure DevOps"), names the work item it matches as a link that
opens it, says how alike the two are, and says that the existing item is not changed. The one action is "Create as new item…", a choice dialog with two optional
links: into this job's tree (on by default) and Related to the existing item (off). It is not a destructive confirmation (§7), because the choice is undoable:
the item then says "Will be created as a new item" with Undo, and Undo restores the skip. Nothing here edits the existing item. A skipped or reused item shows no
quality score or "Not scored yet", because it will not be created.

**Narrow screens.** Below `lg` the Knowledge Base explorer stacks: the folder tree is left out (the breadcrumb and the folder rows navigate), the file list takes
the full width, and the details open under it once a file is chosen. The file list drops Type and Size below `md` and keeps a minimum width for the name. A status
or address that can be long wraps inside its row (`Settings` integrations), so an action is never pushed off the screen. No page scrolls sideways; a wide table
scrolls inside its own container.

**State that the user sets.** A dialog starts from what is known when it opens and not again until it re-opens. State must never be reset by an effect keyed on a
list or object the parent builds anew on each render: any re-render (a status poll is enough) would put the starting value back over the user's choice.

---

#### §11.7.1 — The SharePoint link is a credential (built 2026-11-13)

The sharing link names a folder and, with its token, opens it. The page therefore draws only a redacted form, on screen and in the tooltip
(`utils/redactSharingUrl.ts`: no query or hash; in a sharing link after its `:f:` marker the last segment is the token and is hidden by position, whatever it looks like; the `r` form names a folder and is left whole; any other link falls back to a look at the segment); the Change form still edits the full link, and
requests use it. The last browsed folder is remembered per user (`utils/kbBrowseUrl.ts`, localStorage key `req2ado-kb-browse-url:<userId>`),
cleared with the user on sign-out; the old global key is never read, since it belonged to whoever browsed last. `GET /kb/documents` and
`DELETE /kb/documents/:id` send no `userId`: the session says whose documents they are, and an identity claim in a URL ends up in logs.
Listing a shared folder is `POST /kb/browse-folder` with `{ url }` in the body (since 2026-11-13; the `GET ?url=` route is removed), so
the link never lands in proxy or access logs; the server takes the user from the session and never reads a `userId` from the body.
`GET /kb/browse-children` carries only drive and item ids, not the link.

## §12 — Content and voice

- Audience is engineers and Azure DevOps administrators. Dense, precise, no
  marketing tone, no emoji in product copy.
- **Domain-expert audience is not the same as standards-literate audience.** A
  systems engineer knows their own standards (SOSA, VITA, MIL-STD) and has no
  reason to know req2ado's — EARS, INCOSE, ISO/IEC/IEEE 29148 are internal to
  how *this tool* judges wording, on the same footing as an internal phase name
  or column name. **Product copy never names them, glossed or not** — describe
  what the check looks for in plain language and stop there; do not pair the
  plain sentence with the acronym "for precision." If a term the reader is not
  required to know appears at all, its plain-language meaning must be on screen
  without hovering — but the fix for a standard's name specifically is removal,
  not explanation. §11.4.3 is the worked example and the strictest case, and
  records that an earlier gloss-first version of this rule was tried and
  explicitly withdrawn.
- **Issue copy in the item dialog (§11.4.5): one plain sentence each.** No Customer ID ("Add one if the source has it"); Needs author input
  ("Missing value in the source: TBD, XXX. Ask the author."; with no values known, "The source leaves a value open. Ask the author."); Quality
  low ("Quality 42 of 100. Weakest: testability (35)."); Edited since scored; Not scored yet; Wording far from the source (Requirements only).
  **Never shown:** "verdict", "grounding", a raw category key, a score or a "Check:" line on an Epic or Feature.
- Sentence case everywhere except mode enum names and identifiers (§4).
- **Mode names (2026-11-25).** The modes are **Standard** and **With AI review** in all user copy; BASELINE and SURVEY are code and API
  names only. Both modes use AI to read the file: never say a mode runs no model or has no model cost. Every AI wording change is a
  suggestion, and copy never says one was applied by itself.
- **Marks are not tags.** TBD, Should, Will and No obligation are "marked in the text", and "No requirement under it" describes an item's
  place; "tags" means only the file's own tags, which are written.
- **Glossary.** Say "Azure DevOps" and "work item", never "ADO" or "WI" in prose
  (`WI-12345` as an identifier is fine). The write is **Write to Azure DevOps**;
  "Confirm" is retired (an item that needs attention is "Fix before writing").
  The §0 safety line keeps "approve the diff". The tree is "Proposed items",
  "Written items" once written, "Items" after a partial write. A finished write is
  **Written** (the job chip and the Jobs list), never "Succeeded". The destination chip says "Work item
  state: Proposed" (the Azure DevOps state field), an unset iteration says "Project default", and the
  write gate says "N items to fix before writing". Filters and tiles
  both say New / Reused / Skipped as duplicate. The help page is "Help".
- **Name things by what the user controls,** not by how the system is built.
  "Checking for duplicates," not `dedup_check`. "Reading the document and
  splitting it into sections," not "extracting a deterministic hierarchy
  subtree."
- **Irreversible-action copy names the destination and the count:** "Write 12
  items to `Compliance Platform\Auth`" — never "Are you sure?" alone.
- **Error copy states cause, then remedy.** Never "Something went wrong."
- **An empty state is an invitation to act,** with a concrete next step. Never a
  shrug.
- **Never fabricate a number.** A percentage with no real denominator is not
  shown; the honest "Working — no progress estimate for this step yet" is shown
  instead. A placeholder is `--`, never `0`. An estimate is a range with
  "typically," never a false-precision point value.
- No exclamation marks anywhere, including success toasts.
- The live run view's per-step headlines, reasons and notices have one home: `frontend/src/utils/liveCopy.ts` (§11.3.4). Add copy there, not inline.

---

### Knowledge-base coverage copy

- **Ingested is not the same as usable.** A KB row only proves an ingest call
  returned; the stored chunk count says whether grounding can use the file.
  `0` → the chip reads **No vectors** with a **Re-ingest** action; a known
  count reads "In knowledge base · N chunks"; an unknown count (legacy row)
  keeps the plain "In knowledge base" and is never guessed (`KbIngestStatusChip`).
- **Say how much was available, not only what was cited.** Live steps read
  "Grounded against 2 of 3 KB files" or "Not grounded against your knowledge base
  for this step (3 files available)"; an empty KB reads "Your knowledge base has
  no ingested files" (`utils/kbCoverage.ts`). When availability is unknown the
  pre-coverage wording stays.
- **Job-level wording is "surfaced", not "grounded".** The persisted
  `kbCoverage.filesCited` counts every file retrieval surfaced, including ones
  the relevance check judged unrelated, so results read "2 of 3 knowledge-base
  files were surfaced for this job." `{0, 0}` reads "No knowledge-base files
  were available to this job." — never "0 of 0". BASELINE and pre-existing jobs
  show no coverage line at all.
- **Confirm only what is serious, and say what it does; undo what can be undone.** A confirmation is for an action with a serious consequence (the write to
  Azure DevOps, removing a document or a library's files). It names the object and the count, its button says the verb ("Remove 3 files and continue"), and it never
  asks "Are you sure?". Anything reversible is done at once and offers undo where one exists. A confirmation used for everything stops being read
  (NN/g, *Confirmation dialogs*; Fluent 2 alert dialogs; Atlassian modal dialog).
- **Long work is visible, stoppable and survives leaving.** Over about a second the user is told something is happening; over about ten seconds they are told how far
  (counted work, "N of M"), shown what is being done, and offered a way to stop (NN/g, *Response times* and *Progress indicators*). Work the server keeps going is
  found again on return, and its end is announced in a status region without moving focus (WCAG 4.1.3).
- **Errors say what happened and what to do, where it happened, and keep the user's input** (NN/g, *Error message guidelines*; Primer, *Saving*).
- **Empty states say why they are empty and what to do next** — still loading, unavailable, or nothing yet (NN/g, *Empty states*; Atlassian empty state).
- **Text direction.** Runtime text of unknown direction (file names, folder paths, people's names) is wrapped in `<bdi dir="auto">`; CSS uses logical start/end
  properties for anything that must flip (W3C i18n, *Structural markup and right-to-left*; *Inline markup and bidirectional text*).

---

## §13 — Accessibility contract

- Visible focus on every interactive element (§7's universal rule). No
  exceptions, no `focus:outline-none` without a replacement ring.
- Dark-surface elements — the nav rail, `NarrationTicker`, tooltips, toasts —
  use `.on-dark` and `--color-focus-on-dark`.
- `prefers-reduced-motion` honoured per §8.1, including `.liftable`'s
  transform-zeroing.
- Minimum 24×24 CSS px hit target on every interactive element, including
  chips-that-act-as-buttons, checkboxes, and `InfoTip` triggers. Add a
  transparent hit-area expander where the visible control is smaller.
- **The running screen has one live region.** `LiveStatusRegion` is a `role="status"`
  (`aria-live="polite"`) element, visually hidden, present and empty in the first
  render (screen readers announce only changes to a region that already exists).
  It announces a change of step, at most once per 15 seconds, latest wins, the
  title of the first warning notice of each kind (never its detail), the page's
  arrival message, and a long wait (fixed text, never the ticking time). It
  never announces items, excerpts, counts or percentages. A lost connection uses
  `role="alert"`. The progress bar is named and carries `aria-valuetext` (§11.3.4).
- **Single-key shortcuts can be turned off.** Every one-key shortcut in the
  details dialog (A, R, X, J, K, U, E) is gated by the "Keyboard Shortcuts"
  setting, and its hint line disappears with it (WCAG 2.1.4). Results of those keys
  are announced from a status region inside the open dialog (§11.6).
- **Colour is never the sole carrier of state.** Selected rows and cards set
  real `aria-selected` / `aria-checked` / `aria-pressed`; status carries a text
  label and an icon or shape in addition to colour (colour is never one of the two
  cues that carry the meaning); the proposed-versus-written
  distinction (§0, item 3) also changes the available action affordance, not only the
  paint.
- Progress bars set `role="progressbar"` with `aria-valuenow` / `aria-valuemin`
  / `aria-valuemax` when a real percentage exists, and `aria-valuetext` carrying
  the honest message when one does not.
- `Spinner` is `aria-hidden` only when a sibling carries the `aria-busy` label;
  otherwise the spinner itself must be the labelled element. Under reduced
  motion the spinner freezes, so this is not optional.
- Radio-group semantics are real: `ModeCards` is `role="radiogroup"` with
  `role="radio"` children and arrow-key navigation, not a set of styled buttons.
- **The review tree is a WAI-ARIA tree** (`DiffTree.tsx`). The container is named
  "Proposed work items". Each row is named by its title alone (`aria-labelledby`) and
  described by type, customer id and action (`aria-describedby`), so the title is not
  read three times through the checkbox, chevron and Details labels. A parent row
  carries `aria-expanded`; every row carries `aria-level`, `aria-setsize` and
  `aria-posinset` among its visible siblings (the list is virtualised, so the browser
  cannot count). Keys: Up/Down move, Home/End go to the first/last visible row, Right
  opens a closed parent or steps to its first child, Left closes an open parent or steps
  to its parent. The chevron is a pointer control only (`tabIndex=-1`, `aria-hidden`).
- **Animated counts are read as numbers.** `AnimatedNumber` hides number-flow's
  shadow-root digits (`aria-hidden`) and adds a visually hidden plain number, so
  "Clean · 235" is read as a number, not digit column by digit column.

---

## §14 — What is deliberately not here

- **No dark mode.** Out of scope. Do not add `dark:` variants, a second colour
  set, or a theme toggle. The design-pass mockup has a light/dark switch, but it
  swaps only that document's own report chrome (its `--st-*` tokens) and never
  touches a single product token (`--a-*`). It is not a proposal for the
  product, and it does not weaken this rule.
- **No second token file.** `frontend/src/index.css` is the only place tokens are
  declared. No MUI, no `theme/tokens.ts`.
- ~~**No rescore-after-edit UI** (§11.4.2).~~ **Withdrawn.** Specified in
  §11.4.4; ledger row in §18. The exclusion was a statement that no *design*
  existed, and it was read as a statement that none should — a re-check after an
  edit is the thing that tells a reviewer whether their rewrite worked.
- **No pagination on `/event-history`** — the query is deliberately unbounded;
  the client virtualises instead.

---

## §15 — Enforcement

Three ratchets, all fail-on-increase. **No exception without a same-PR edit to
the relevant allowlist — silent baseline bumps are not permitted.**

1. **`frontend/src/design/palette.test.ts`** — per-file raw-hex-literal
   baseline. Allowlists exactly four data-palette files: `utils/tagColors.ts`
   (11 requirement-tag colours with no token equivalent),
   `components/KbCitationChips.tsx` (3 KB-relevance colours),
   `components/WorkItemTypeBadge.tsx` (Azure DevOps' own official work-item-type
   colours plus an rgba alpha-compositing helper for live ADO-fetched values),
   and `components/FileTypeIcon.tsx` (per-extension icon colours). Removing hex
   from a file removes its baseline entry entirely — a `0` entry is dead
   bookkeeping, and deletion means any future hex in that file is a new
   offender rather than a return to zero.

2. **`--color-*: initial` in `@theme`** — deletes Tailwind's default colour
   scale outright, so "use a colour token" is mechanically true rather than
   aspirational. §1.8 row B tracks extending this to the other scales.

3. **`frontend/src/design/tokens.test.ts`** — per-file baseline over these
   patterns, each mapping to a §16 constraint:

   ```
   /text-\[\d+(\.\d+)?px\]/g              §16.3  arbitrary type size
   /rounded-\[\d+px\]/g                   §16.5  arbitrary radius
   /(?<![\w-])rounded(?![\w-])/g          §16.5  bare `rounded` → deprecated 4px fallback
   /(?<![\w-])transition(?![\w-])/g       §16.6  implicit transition property list
   /animate-\[[A-Za-z-]+_\d+ms/g          §16.4  inline animation duration
   /duration-\[\d+ms\]/g                  §16.4  arbitrary duration
   /cubic-bezier\(/g                      §16.4  inline easing
   ```

4. **Zero-tolerance guards (no baseline; any hit fails):**
   `design/signalColour.test.ts` (only `ui/Button.tsx` may use signal-colour
   utilities or the raw custom property), `design/terminology.test.ts` (§12
   glossary: "ADO", "WI" as prose, "Confirm" for the write), and
   `design/scale.test.ts` (no `text-lg/xl/2xl/3xl`, no `rounded-xl/2xl`), and
   `design/textSpacing.test.tsx` (WCAG 1.4.12: in the rendered item dialog no prose
   sits under a fixed-height box that clips, and no line clamp; the prose-bearing
   dialog sources carry no `h-[Npx]` / `max-h-[Npx]`; jsdom measures no layout, so
   this guards the cause, not the effect).
   Note: the palette allowlist above names four files; the test is the authority
   if the two differ.

### §15.1 — Ratchet changes this revision requires

Adopting §6 and §11 changes what is bannable. Each of these is a same-PR
obligation, not a follow-up:

| Change | Ratchet consequence |
|---|---|
| `.liftable` / `.hoverable-row` land in `index.css` | `tokens.test.ts` already skips `index.css`; no new exemption needed. But **add a pattern** banning per-component re-implementation: `hover:-translate-y-` and `hover:shadow-raised` outside `index.css` are now violations, because §6 owns lift. Migrate `ui/StatTile.tsx`'s `interactive` branch in the same PR or its baseline entry must be recorded. |
| Mode/ETA copy stops carrying hardcoded times (§11.2.3) | **Add a pattern** matching a time-range literal in `.tsx`/`.ts` — e.g. `/\d+\s*[–-]\s*\d+\+?\s*min/g` — with an initial baseline of **seven** offenders (`ModeCards.tsx:11,15,16`, `NewJobWizard.tsx:312,347`, `ProgressBanner.tsx:208`, `labels.ts:122`), so the count can only go down. Note the pattern must cover `.ts`, not just `.tsx` — one offender is in `utils/labels.ts`. This is the mechanical guard against the 40-minute cap creeping back in as prose. |
| Custom inline icon SVG is banned (§10) | **Add a pattern** matching `<svg` in `.tsx` outside an allowlist. Today the only legitimate inline SVG is whatever `QualityGauge` and `Spinner` draw; record their baselines, ban new ones. Do **not** pair this with a ban on `react-bootstrap-icons` imports — that package is in scoped, intentional use (§10); the correct ratchet is a pattern allowing it **only** in `FileTypeIcon.tsx` and `WorkItemTypeBadge.tsx`. |
| Plex migration (§1.8 row A) | No new ratchet. Close the row, move it to §18. |
| Job-state tokens, motion aliases, research motion rules (2026-11-13) | The `job-*` tokens are aliases, so `palette.test.ts` is unchanged (no new hex anywhere). `motionContract.test.ts` gains four rules: no motion on `text-read` prose; ambient tokens and `infinite` loops only in a named allowlist; no stagger over 200ms or multiplied by an index; every `--motion-*` alias sits on a rung and has a consumer. New zero-tolerance guard `textSpacing.test.tsx` (§15 item 4). |

---

## §16 — Negative constraints

Mechanically checkable, and not re-litigable without a §17 change to this file.

1. No raw hex in `frontend/src/**/*.tsx` outside the four allowlisted
   data-palette files.
2. No Tailwind default-palette utilities (`bg-slate-50` etc.) — deleted by
   `--color-*: initial`.
3. No arbitrary type sizes. `text-[Npx]` is banned; exactly 8 rungs exist.
4. No arbitrary durations or easings. `duration-[Nms]`,
   `animate-[name_Nms_easing]`, and inline `cubic-bezier(` are banned; always
   reference `var(--duration-*)` / `var(--ease-*)`.
5. No arbitrary radii. `rounded-[Npx]` and bare `rounded` are banned; exactly
   four values exist (`sm`/`md`/`lg`/`full`).
6. No bare `transition` — the property list is always explicit.
7. **`--color-signal` may appear on exactly one element class:** the
   confirm-to-ADO / irreversible-write CTA and its acknowledgement affordance.
   Not on focus rings, stat-tile accents, status chips, toasts, lifecycle steps,
   or the `Start job` button.
8. **`--color-rail-*` may appear only in `components/AppShell.tsx`'s `<nav>` and
   its children.** Nowhere else. The app's one other dark surface is
   `NarrationTicker`'s `bg-ink-1` strip, which is an `ink` token, not a rail
   token (§2). No third dark surface without §17. (§11.3.5 removes the ticker
   when the phase-centred screen is built; this item then reads "no dark
   content surface".)
9. No gradients on interactive elements. The gradients in the system are data
   encodings, not decoration: the determinate progress fill and the hatched
   "projected" fill (§11.3). The "unset" hatch of §11.2.2 was retired 2026-11-13
   (words instead). No new ones.
10. No serif faces. No decorative faces. No fourth family.
11. No shadow on any element smaller than 24px in either dimension, and no
    shadow on chips, badges, inputs, or table rows.
12. No motion without a state change. Nothing animates on mount that did not
    change; no decorative background motion; no hover motion on icons or text
    links.
13. No transform other than `translateY`, `scale`/`scaleY`, and `translateX`
    (the last only for the indeterminate progress loop). No rotation outside
    `Spinner` and the quarter turn of a disclosure chevron (§8). No skew, no 3-D.
14. No border-radius above 16px except `rounded-full` on pills, dots, avatars,
    and progress-track caps.
15. No nesting a `Card` inside a `Card`.
16. No new `@keyframes` without an entry in the §8 motion table.
17. No MUI, no `theme/tokens.ts`, no second token file.
18. **No dark mode.** See §14.
19. **No per-component hover invention.** Every repeated interactive surface uses
    `.liftable` or `.hoverable-row` (§6). A component that spells out its own
    `hover:-translate-y-*` / `hover:shadow-raised` is a violation, not a
    variation. **Rows never lift.**
20. **No two progress bars showing one quantity.** One phase, one bar, labelled
    in the unit it is actually counting (§11.3).
21. **No cap, clamp, or ceiling on the ETA value** (§11.2.3). Presentation may be
    ranged and softened; the underlying estimate is never clamped, at any layer,
    and neither is any single input's contribution to it. No hardcoded time
    strings in copy. **No guessing a model's speed from its name** — a model
    with no observed history is exactly `1.0×`, never optimistic, never
    pessimistic (§11.2.3.c). **And no hand-picked coefficients**: the estimate
    is fitted from this deployment's own completed runs, blended toward an
    explicitly-unvalidated bootstrap while `n` is small, and computed
    **server-side** — never re-derived in the browser (§11.2.3.c, §11.2.3.d).
22. **No greying out a metric that does not exist, and no inferring the type
    gate from the data.** If a metric is undefined for a work-item type — the
    quality gauge on an Epic — the element is absent, not disabled. The gate
    reads the **ADO work-item type**, explicitly; a null/presence check on the
    value itself is a proxy, not the rule, and is a violation even when it
    happens to produce the same output (§11.4.1).
23. **No zero as a placeholder.** Unknown renders `--`.
24. No custom inline icon SVG, and no third icon package. `lucide-react`
    everywhere, with `react-bootstrap-icons` permitted **only** inside
    `components/WorkItemTypeBadge.tsx`, and Fluent 2 System Icons glyphs **only** inside
    `components/FileTypeIcon.tsx` (§10). Relaxed 2026-11-27 by owner decision, rationale: one consistent,
    free (MIT) glyph style from Microsoft's own design system, each file kind in its own colour, says the
    format at a glance at one size; the glyphs are generated path data, not a package and not hand-drawn
    SVG (`components/fileTypeGlyphs.LICENSE.md`).

---

## §17 — Change protocol

- **Adding a token** requires, in the same PR: a role row in §2, a contrast row
  in §3 if it is a colour, and a §15 ratchet or allowlist update if it changes
  what is bannable.
- **Removing or renaming a token** requires a §18 ledger entry naming every file
  that referenced it.
- **Closing a §1.8 divergence** means changing the code, deleting the row, and
  adding a §18 entry — never deleting the row alone.
- **Relaxing a §16 constraint** requires an explicit rationale in the PR
  description. §16.7 (signal), §16.18 (dark mode), §16.19 (hover system),
  §16.21 (ETA cap) and §16.22 (absent-not-greyed) each encode a decision that
  was made once, deliberately, against a plausible-sounding alternative. Treat a
  proposal to relax one as a proposal to repeat a resolved argument.
- Every new component states its §7 category and §5 geometry before it states
  its look.

---

## §18 — Migration ledger

Append-only. Every renamed or removed token, and every closed §1.8 divergence.

| Old | New | Notes |
|---|---|---|
| `--color-navy-900` | `--color-rail-900` | Deprecated alias during transition, then removed. |
| `--color-navy-700` | `--color-rail-hover` | |
| `--color-navy-600` | `--color-rail-active` **or** `--color-accent` | Per-call-site decision, not a mechanical rename — most `navy-600` uses were accent/interactive semantics, not rail semantics. |
| `--color-navy-300` | `--color-rail-indicator` **or** `--color-accent` | Same caveat. |
| `--color-surface-alt` | value changed `#f1f4fa` → `#f6f8fc` | Was identical to `canvas`, so "recessed inside a card" and "page background" were indistinguishable. Value-only, no call-site edits. |
| `--color-ink-3` | value changed `#64748b` → `#5b6a80` | Fixes an SC 1.4.3 failure on `canvas` (4.33:1 → 5.00:1). Value-only. |
| bare `--radius` (Tailwind's deprecated 4px fallback) | removed | Every bare `rounded` call site resolves to an explicit rung. |
| `--color-signal` as a focus ring | `--color-focus` (`accent`) | Fixes an SC 1.4.11 failure (1.31:1 → 6.31:1). |
| `--color-hairline-strong` as an input border | `--color-field-border` | Fixes an SC 1.4.11 failure (1.52:1 → 3.09:1). |
| `eta.ts` SURVEY upper clamp `Math.min(40, …)` | removed 2026-08-05 | Floor retained. See §11.2.3 and `docs/ui-progress-review.md` §1. **Do not restore.** |
| Static ETA coefficients `SURVEY_MINUTES_PER_BLOCK = 0.5`, `SURVEY_MINUTES_PER_FIGURE = 2.0`, and the name-parsed model multiplier (`MODEL_SIZE_PATTERN`, `MODEL_SIZE_SMALL_MAX_B`, `MODEL_SIZE_LARGE_MIN_B`, `MODEL_SPEED_MULTIPLIERS`, `modelSpeedMultiplier()`) | **replaced** by a least-squares fit over real completed-job durations (§11.2.3.c) | **Reversed, not re-tuned.** The static formula predicted **434–564 min** for `AirPro_BP_ICD_Revision_0.3.docx` (682 blocks, 39 figures) — a document that **actually completed in ~90 min** real elapsed time. Wrong by **~5×**, discovered via direct user report. This was the *second* falsification of a hand-picked constant in this section (the first: an audit found the mockup's own displayed numbers did not match the formula it claimed to implement), so the coefficients were **not** re-fitted a third time from a single point — the technique was replaced. Coefficients now come from this deployment's own `Job` history, shrunk toward an explicitly-unvalidated bootstrap while `n` is small. The name-parsed multiplier is deleted outright: its own supporting evidence contained the counterexample (`qwen3:4b` parses `small` → `0.85×`; `llm-client.interface.ts:53-59` records it producing 40+ minute calls). **Do not restore either.** |
| ETA fitted on `Job.createdAt → Job.completedAt` | `Job.startedAt → Job.diffReadyAt` (both new) | **Never shipped — caught in review.** `completedAt` is set in exactly one place, `jobs.service.ts:1201` inside `confirm()`, i.e. when a *human* clicks approve (`job-retention.service.ts:16` states this in its own comment). That span includes unbounded reviewer idle time. Fitting a document-size regression on it fits lunch breaks. See §11.2.3.b. |
| ETA sample filter `status = 'succeeded'` | `diffReadyAt IS NOT NULL` | **Never shipped — caught in review.** `succeeded` is only reachable through `confirm()`, so the `succeeded` filter discards every **rejected** job — each of which ran the full pipeline and produced a valid duration. Rejection judges the output, not the clock. See §11.2.3.b. |
| Dedup phase's two progress bars, one mislabelled `blocks` | one bar, labelled `proposed items` | **Closed.** `ProgressBanner.tsx:437-445`. Was an §18.1 open migration; verified fixed in code. §16.20 is now a regression guard. |
| Running-job **activity log** on `rail-900` — this row previously claimed the log "was specified but never implemented" | **Correction, not a migration: that claim was wrong.** `ProgressBanner.tsx`'s raw "Activity log (N)" toggle (a collapsed-by-default `border-t` disclosure, chevron-expandable) is real, shipped code — it was never removed. `SectionStepList` (§11.3.1) is ALSO real, shipped code, rendered above it via the same component's `RunDetail`. **Both coexist today**, not one superseding the other. On inspection this reads as acceptable, not as the original "two look-alike competing cards" complaint: `SectionStepList` is the always-visible primary view; the raw log is a collapsed, secondary detail nested *inside* the same card, not a competing sibling card. `rail-*` staying nav-only (§16.8) is unaffected either way. Left as-is — the redundancy (two views of similar information) is real but low-priority, and re-architecting working, tested code to remove it was judged not worth the risk for this pass. |
| "`react-bootstrap-icons` is unused and must be removed" | **withdrawn** | The claim was factually wrong: it is imported by `FileTypeIcon.tsx:1` and `WorkItemTypeBadge.tsx:1`, the latter with a rationale comment in the file. §10 now scopes the dependency instead of banning it. |
| §14's "No rescore-after-edit UI" | **withdrawn** → §11.4.4 | It recorded the absence of a design, not a decision against one. Customer feedback: after rewriting an item there is no way to tell whether it got better. Now specified, including the backend routes it needs. |
| `type = Requirement → gauge shown` as a visible label | **removed from product UI** | A design-mockup annotation that leaked into the panel header. The gate is a rule about whether the section renders (§11.4.1); a rendered section does not announce its own gate condition (§11.4.3). |
| Quality section: standard names shown + glossed beside them (`EARS-conformant`, "EARS (a fixed sentence pattern...), INCOSE (...), ISO/IEC/IEEE 29148 (...)") | Standard names removed outright — "well-formed," "established requirements-writing practice" | **Reversed, not tuned.** §11.4.3, §12. The gloss-first draft shipped once; customer feedback was that the acronyms themselves, not their absence of explanation, were the problem. |
| `.lift` (per-call-site spelled-out hover) | `.liftable` (one class, `index.css` `@layer components`) | **Closed.** §6/§7, §1.8 row C. Migrated `ui/StatTile.tsx`, `ui/Card.tsx`; `DiffTree.tsx` rows migrated to the new `.hoverable-row` in the same pass (also removed its 2 baselined raw-hex literals — `hover:bg-[#EEF3FC]`/`bg-[#E7EFFC]` — replaced by `surface-alt`/`accent-soft` tokens; `palette.test.ts`'s `DiffTree.tsx` baseline entry removed). **Real bug found+fixed while migrating:** the first draft of `.liftable` used `@apply lift ...`, but `.lift` was never a real Tailwind utility — a bare selector that only ever existed inside the reduced-motion media query — so `@apply` silently no-op'd and the reduced-motion fallback broke for every migrated element; fixed by giving `.liftable` its own styles directly and repointing the reduced-motion rule from `.lift` to `.liftable`. **Also found+fixed (real spec violation, not part of this migration but caught while touching row hover):** `JobsList.tsx`'s row hover used `hover:bg-accent-soft` — §3's role table reserves `accent-soft` for "chosen," not "hovered"; changed to `hover:bg-surface-alt`. |
| **Real bug found+fixed, unrelated to this row but discovered while verifying it:** `.liftable`/`.hoverable-row` broke the PRODUCTION BUILD outright, undetected until now | `index.css` (`.liftable`, `.hoverable-row`, `.hoverable-row::before`) | Not a `.lift`/`@apply lift` issue (that was already fixed, see the row above) — a DIFFERENT, later bug in the SAME two classes. `@apply duration-base` / `@apply ... duration-instant ...` reference custom (non-numeric) `--duration-*` theme values; Tailwind v4.3.3 cannot resolve those via `@apply` at all — confirmed via an isolated rename test, and confirmed it is NOT about whether that class name is also used elsewhere as a literal `className` (`duration-instant` IS used that way in `JobsList.tsx:282` and still fails identically). `ease-out` is unaffected only because it's one of Tailwind's own CORE default utility names (this `@theme` block overrides its cubic-bezier value, but the name itself always exists regardless of scanning); `duration-base`/`duration-instant` are not core names. This had been silently broken since `.liftable`/`.hoverable-row` were first written — `vitest`/`tsc` never catch it (neither runs the real Tailwind CSS build). **Corrected claim from an earlier pass of this same section:** this repo's CI (`.github/workflows/ci.yml`, the `node` job) already runs `pnpm build` on every push/PR, which already invokes frontend's `tsc -b && vite build` — the real Tailwind build step already exists and already would have caught this. It sat undetected only because `.liftable`/`.hoverable-row` were added in an uncommitted working tree and never pushed for CI to see, not because CI is missing a step. No CI change needed. **Fixed** by setting `transition-duration: var(--duration-base)` / `var(--duration-instant)` directly instead of via `@apply`, matching how every other call site in this codebase already consumes these same vars (`animate-[fadeIn_var(--duration-base)_var(--ease-out)]`, etc.). |
| Inter Tight + Inter → IBM Plex Sans | `index.css` (`--font-display`/`--font-sans`), `main.tsx` (font imports), `package.json`/`pnpm-lock.yaml` (`@fontsource/ibm-plex-sans` added, `@fontsource-variable/inter-tight` removed) | **Closed.** §1.2/§1.8 row A. `--font-display`/`--font-sans` both now read `'IBM Plex Sans', 'Inter Variable', -apple-system, 'Segoe UI', sans-serif` verbatim, per §1.2's own target. `'Inter Variable'` stays as the declared fallback and its import stays in `main.tsx` (still real, still resolves if Plex Sans ever fails to load); `'Inter Tight'` is dropped entirely, not demoted — nothing references it any more, and its now-unused `@fontsource-variable/inter-tight` package was removed via `pnpm remove` (not left as dead weight). 4 static weights added (400/500/600/700, matching this app's real `font-weight` usage — the 600/700 already used by `--text-*--font-weight` tokens, 400/500 the Tailwind `font-normal`/`font-medium` defaults used pervasively elsewhere) — IBM Plex Sans has no variable-font build via `@fontsource`, matching the same static-weight pattern `@fontsource/ibm-plex-mono` (already in use) already follows. Verified via a real `npm run build` (not just `tsc`/`vitest`, which don't process Tailwind's CSS engine at all and would never have caught either this row's own change or the `.liftable`/`.hoverable-row` build-breaking bug found in the same pass, above) — this is the reason that pre-existing bug surfaced now rather than being silently reintroduced or left broken; the working directory was accidentally left with a stray, incorrect `npm install`-generated `frontend/package-lock.json` at one point mid-task (this repo is a pnpm workspace) — caught and reverted to its real committed state before anything was staged. |
| `StatTile` gains `icon` and `hint` props | `ui/StatTile.tsx` | **Closed.** §11.1. Wired at all 4 wizard tiles with the §10.1 lucide icons (`LayoutGrid`/`AlignLeft`/`Image`/`Layers`) and one-line plain-language hints via the existing `InfoTip` pattern — no new pattern introduced. |
| Step-1 stat tiles: `grid-cols-4` row → 2×2 grid | `pages/NewJobWizard.tsx:190` | **Closed.** §11.1. The fuller two-pane/document-map redesign this section also specifies was a separate, larger follow-up at the time — now also closed, see below. |
| Wizard step 1's full two-pane split + per-section "document map" | new `orchestrator/src/modules/pipeline/document-map.ts` (`buildDocumentMap`), `jobs.controller.ts`'s `preview()` (gains `tableCount`/`openTbdCount`/`documentMap`), `api/jobs.ts` (`PreviewResult`, deduplicated with the stale local copy that used to live in `NewJobWizard.tsx`), `pages/NewJobWizard.tsx` (`step===1` now a real `grid-cols-[1.6fr_1fr]` two-pane split, matching step 2's own pattern; new `DocumentMapList`/`WorthKnowingCard` components) | **Closed, with two honest, documented data gaps (not corner-cuts) — this section's own copy examples bundled data that turned out not to exist anywhere in the real parse output.** (1) The file-identity line specifies "size, **parse duration**, and section count" — parse duration is not tracked anywhere in this stack (checked: no field on `Job`, no timestamp captured around the `/ingest` call) and was not fabricated; shipped as size + section count only. (2) The footer button stays named **Next Step**, not renamed to **Configure** — this step's own action is "advance to the next screen," not "configure" anything (destination/mode config genuinely lives on step 2); relabeling it to match the mockup would misdescribe what the button does in this app's real two-step IA. Everything else shipped as specified: the `.hoverable-row` document map (§n/title/relative bar/block count/figure count, figure count dimmed at 28% opacity when zero), the "Worth knowing before you run it" card (3 real derived notes — table count, figure count, open-TBD count — each only from data `preview()` already returns, never invented; `TriangleAlert`/`--color-warning` on the risk-worthy one), the card's own real empty state, and `StatTile`'s `--`-not-`0` placeholder convention (already normative, unchanged). The interim `max-w-3xl` width cap from the AppShell viewport row above is superseded by this real fix, per that row's own note. 4 new orchestrator tests (`document-map.spec.ts`) + 2 updated `jobs.controller.spec.ts` fixtures, 3 new frontend tests. |
| Hardcoded time strings → derived from the real ETA | `components/ModeCards.tsx:11,15,16` → `MODE_COPY.estimate` deleted entirely, replaced by server-provided range props; `pages/NewJobWizard.tsx:312` (Alert), `:347`→ now the InfoTip described below; `components/ProgressBanner.tsx:208`; `utils/labels.ts:122` | **Closed.** §11.2.3/§15.1/§16.21. All rewritten to describe the *shape* of the cost (figures dominate — separate vision calls) with no numerals. `tokens.test.ts` gained the mechanical guard (`/\d+\s*[–-]\s*\d+\+?\s*min/g`) in the same change that fixed all offenders, so its baseline starts at zero rather than a temporary non-zero count. **Real trap caught in the same PR:** the new pattern initially matched this very migration's own explanatory comment in `ModeCards.tsx` ("a hardcoded '≈ 15-40 min' string") — reworded the comment to avoid the digit-dash-digit-min shape rather than weakening the ratchet. |
| **[1/4 — schema]** Five new nullable `Job` columns | `orchestrator/prisma/schema.prisma`, migration `20260809180000_add_job_eta_telemetry` | **Closed.** §11.2.3.b. |
| **[2/4 — write path]** Populate those five columns from the worker, not `submit()` | `pipeline.worker.ts:250` (`startedAt`/`model`, hoisted from the old spot right before the `/level` call), `:574` (`blockCount`/`figureCount`/`diffReadyAt`, piggybacked on the existing `diff_ready` update) | **Closed, with one deliberate deviation from this row's original text.** `model` is written at the **`running`** transition, not `diff_ready` as originally specified here — a job that fails mid-`/level` (the longest, most failure-prone stage) would otherwise never record its model, and [2b] below would silently drop the override for exactly the jobs users most want to resubmit. Both operands were already in scope at that earlier point. **Real bug found+fixed while implementing:** the worker's `doc.figures.length`/`doc.blocks.length` threw on existing test fixtures that don't always populate those fields — fixed with the same `(doc.figures ?? [])` defensive pattern the file already used one line above for `figureDescriptions`. |
| **[2b]** `resubmit()` silently drops the per-job `model` override | `jobs.service.ts:228-239` (now threads `model: job.model ?? undefined` through), `:43-47` (doc comment corrected — no longer claims `model` "is not persisted on the Job row") | **Closed.** §11.2.3.b. |
| **[3/4 — computation + API]** OLS fit + shrinkage + per-model ratio behind two routes | new `orchestrator/src/modules/pipeline/eta.service.ts` (+`eta.service.spec.ts`, 19 tests), `eta-estimate.dto.ts`; `jobs.controller.ts` — extended `preview()`, new `@Get('estimate')` (placed correctly before `:id`) | **Closed.** §11.2.3.c/.d. Full orchestrator suite green: 44/44 suites, 618/618 tests, clean `nest build`. |
| **[4/4 — frontend]** `computeEtaMinutes` deleted; wizard reads a server-provided number | `utils/eta.ts` (deleted `computeEtaMinutes`+constants, added `formatEtaRange`), `api/jobs.ts` (`getEstimate()`, `previewJob()` gains `estimate`), `NewJobWizard.tsx` (`Promise.all`-fetches both modes' estimates on `[blockCount, figureCount, model]`, with a request-sequence guard against out-of-order model-change responses), `ModeCards.tsx` (gains `baselineEstimate`/`surveyEstimate` props, renders `--` while unresolved) | **Closed.** §11.2.3.d/.e. `eta.test.ts:16-18`'s now-false "well over 300 minutes" comment was corrected, not silently deleted with its assertion — points at `eta.service.spec.ts`'s equivalent regression case instead. Full frontend suite green: 54/54 files, 384/384 tests. |
| **New ingestion route** for single-item rescoring | `ingestion/app/main.py` (`POST /score-item`, not `/score/item` as this row originally said — matches this service's existing flat-path convention, e.g. `/dedup/check`), new `ingestion/app/leveling/scoring.py:score_single_requirement_text` | **Closed.** §11.4.4. Reuses `_parse_category_scores` and the `RequirementQualityIssue` filter exactly as specified — a rescore can never hand the UI a shape the ingestion path would have rejected. 11 new ingestion tests (`test_scoring.py`, `test_score_item_endpoint.py`); full ingestion suite 976/976. |
| **Prerequisite: consistent rubric keys across a rescore** | resolved WITHOUT the DB persistence this row originally specified | **Closed, with a deliberate architectural deviation.** `llm_leveling.py`'s whole-document scoring pass resolves ONE `category_checklist` and applies it to every Requirement node in that pass — so any sibling Requirement in the same job that scored successfully already carries, in its own persisted `qualityCategoryScores` keys, the exact rubric this job actually used. `JobsService.rescoreDiffEntry`'s new `resolveCategoryChecklist` reuses that: the entry's own keys first, any scored sibling's second, `null` only if scoring never succeeded for the whole document (the same failure mode a persisted-but-never-written column would also hit). No new `Job` column, no migration. |
| **New orchestrator route** `POST /jobs/:id/diff/:localId/rescore` | `jobs.controller.ts` (`rescoreDiffEntry`), `jobs.service.ts` (`rescoreDiffEntry`, `resolveCategoryChecklist`), `IngestionHttpClient.scoreItem()` | **Closed, with one contract deviation.** Same `diff_ready` / `action === 'create'` guards as `editDiffEntry`, plus a `type === 'Requirement'` guard (Epic/Feature have no single-item scoring surface, per this section's own Scope limits). Returns only the updated `dryRunDiff` array, **not** an explicit previous-value pair — `NodeDetailPanel` already holds the previous score/categoryScores in its own props (`entry`) the instant before it calls this route, so it snapshots them client-side rather than the backend echoing back data the caller already has. 6 new `jobs.service.spec.ts` tests. |
| `editDiffEntry` sets `qualityStale: true` | `orchestrator/.../jobs.service.ts` | **Closed.** §11.4.4. Only when a real `description` change lands on an entry that already carries a `qualityScore` — a title-only edit changes nothing the score was judged against (scoring reads `description` alone), and an entry with no prior score has nothing to go stale. 4 new tests. |
| Refetch `GET /jobs/:id/summary` after a successful rescore | — | **Closed as not-needed, on inspection.** `JobSummaryReport.flagged` (`api/jobs.ts:214`) exists in the type but is **not rendered anywhere in `JobDetail.tsx` today** — only `created`/`reused`/`dedupSkipped` are shown as `StatTile`s. This row described a real risk for a UI state the current codebase doesn't have; nothing on screen can go stale, so no refetch was added. Revisit if a flagged-count tile is ever added. |
| `rescoreDiffEntry()` API client + gauge states (Scored/Stale/Re-checking/Rescored) | `api/jobs.ts` (`rescoreDiffEntry()`), `components/QualityGauge.tsx` (gains `previousScore`/`previousCategoryScores` props, a `formatDelta()` helper, the ▲/▼/no-change headline chip and per-category delta), `components/NodeDetailPanel.tsx` (owns the 4-state machine + the pre-rescore snapshot), `components/DiffTree.tsx` (`DryRunDiffEntry.qualityStale`) | **Closed, with one architectural deviation from this row's original text.** No separate `components/QualityDelta.tsx` was created — `QualityGauge` gained the delta-rendering props directly instead, staying the app's one gauge-rendering component rather than splitting it across two. State ownership (which of the 4 states is active, the pre-rescore snapshot, the `useRef` re-entry guard) still lives in the caller (`NodeDetailPanel`), matching this row's intent that the gauge component itself not own fetching. **Not shipped this pass** (kept open below): band-crossing sentences and "Cleared: &lt;flag&gt;" rows. 9 new tests across `QualityGauge.test.tsx`/`NodeDetailPanel.test.tsx`. |
| Chat model-selector tooltip gains the "this conversation only" scope sentence | `components/ChatPanel.tsx` | **Closed.** §11.4.2. Verbatim: "This applies to this conversation only — it does not change the model the job was analysed with." |
| `Assistant · <model>` attribution → `font-mono` on the model span | `components/ChatPanel.tsx` | **Closed.** §11.4.2, §0.1. Fixed the model span only, not the "Assistant ·" word, exactly as specified. |
| Chat empty state: static hint → clickable suggestion chips, each with a §10.1 glyph | `components/ChatPanel.tsx` | **Closed, with two deliberate, permanent deviations from this row's original spec (not open work — settled choices).** Shipped 3 chips with icons ("Make it testable" `Target`, "Add the missing rationale" `Flag`, "Tighten the wording" `Pencil`) — the fourth, "Suggest a better title" `Sparkles`, was deliberately NOT duplicated here; `ChatPanel.test.tsx` already has a regression guard against a second Suggest-a-title control, and the header button already covers it while staying reachable even once the chat has history, unlike an empty-state-only chip. Each chip sends immediately via the existing `send()` path (same behavior "Suggest a title" already has), not populate-then-let-the-user-edit as this row's original text specified — chosen for consistency with the one send affordance that already existed. Plain `Button variant="outline" size="sm"`, matching the header's own button, not `.liftable` (a card-hover treatment that doesn't fit a small text button). Heading updated to "No conversation yet / Ask in your own words, or start from one of these:" per spec. 3 new tests for the chips + icons together. |
| Stop button: immediate "Stopping…" UI state (frontend fix; the true-immediate-cancellation backend fix stays a separate follow-up, unchanged) | `components/ChatPanel.tsx` | **Closed.** §11.4.2/§11.3's "Streaming states." `stop()` gained the project-standard `useRef`+`useState` re-entry guard (checked/set before the `await`, cleared in `finally`); the button shows a `Spinner` + disabled state for the real cooperative-poll gap instead of looking unresponsive. 1 new test. |
| `DestinationBar` extended to the wizard's path bar (iteration + state segments, hatched-when-unset), used on both screens | `components/DestinationBar.tsx` (unchanged shared implementation — not rebuilt fresh, per this row's own instruction); new call site in `pages/NewJobWizard.tsx`'s Destination card | **Closed, with one honest scope reduction.** All 4 segments (Project/Area/Iteration/State) now render as their own `.hoverable-row` box with icon + sentence-case key + value, iteration hatches (`repeating-linear-gradient`, `accent-soft`/`accent-soft-border`) instead of going blank when unset, and a `font-mono` preview line restates the full resolved destination below (`Radar Systems \ Radar Systems\EW Suite \ Rev C · state Proposed`). **Not shipped:** the "one sentence of consequence" this row's spec also asked for (e.g. "Proposed keeps new items out of sprint metrics..."). Checked `StatePicker.tsx`/`api/ado.ts`'s `getStates`: starting state is fetched LIVE per-project from ADO's own configurable workflow, an open org-defined list, not a small fixed enum — a hardcoded sentence for "Proposed" specifically would have no matching sentence for a custom state (e.g. "Triage", "Ready") and risks being actively wrong for an org whose "Proposed" doesn't behave like the example assumes. Real data doesn't exist to do this correctly; inventing text for an unknown value isn't a shortcut, it's a guess. A dedup regression test for identical project/area values was intentionally rewritten, not just relaxed: the old single-line unlabeled breadcrumb genuinely needed the dedup (two identical values with no distinguishing label read as a bug); each segment now carries its own key label, so showing the same value under two clearly-different labels is a real state, not a repeat to hide. 5 new tests. |
| Epic/Feature **Scope** group in place of the absent gauge | `components/NodeDetailPanel.tsx`, `components/NodeDetailDialog.tsx`, `pages/JobDetail.tsx` (`descendantCountsByLocalId`) | **Closed, with one honest scope reduction from this section's exact copy example.** This section's illustrative copy ("Covers §3 through §3.2 — 6 features, 41 requirements") bundles two different things: a section-number range and descendant counts. The counts are real and shipped — a new O(n) children-by-parent walk in `JobDetail.tsx`, threaded down the same way `diffByLocalId` already is. The section-number range is NOT shippable from real data: `DryRunSourceRef` is byte-offset-only (confirmed via `utils/sourceRef.ts`), there is no heading-number field anywhere in the diff entry shape, and inventing one via regex-parsing title text would be a guess, not real data — same category of gap as §11.1's own per-section breakdown (tracked separately, needs a new backend field). Shipped: "Covers 6 features, 41 requirements." / "No child items under this Epic yet." plus a plain "why no score" line. 4 new tests. |
| Band-crossing sentences ("Moved from Needs review into Solid") and **Cleared: &lt;flag&gt;** rows on a successful rescore | `components/QualityGauge.tsx` (`bandCrossingText`, `previousIssues` prop, `clearedByCategory`/`clearedOther`) | **Closed.** §11.4.4. Band-crossing sentences render on the headline and on any category row whose band actually changed, and nowhere else (a row that moved without crossing keeps only its numeral delta, per this section's own rule against decorating unmoved rows). Cleared-flag lines are grouped by category the exact same way active issues already are (reusing `categoryForIssueCode`, unmapped codes to "Other flags") and render always-visible, not gated behind the category's own expand disclosure — "the most direct evidence the edit worked... it is free," per this row's own reasoning. `NodeDetailPanel.tsx`'s pre-rescore snapshot extended to also capture `qualityIssues`. 5 new tests. |
| **New §11.5** — diff-review tree reparent/reorder/create-with-parent (no prior spec existed for this screen) | `DESIGN.md` §11.5; new `orchestrator/src/modules/pipeline/canNest.ts` (also duplicated at `frontend/src/lib/canNest.ts`, with a drift-guard test — no shared runtime package crosses the orchestrator/frontend build boundary today, confirmed: `frontend/package.json` has no dependency on `@req2ado/shared-ts`, and that workspace member ships untranspiled `.ts` with no build step); new `PATCH /jobs/:id/diff/:localId/move` (`jobs.controller.ts`/`jobs.service.ts`); new `components/MoveToPicker.tsx`; `components/DiffTree.tsx` (grip track, native HTML5 DnD, `itemKey`, drop indicators, `same tier`/excluded-parent badges); `components/AddChildForm.tsx` (parent picker, label-only real-type-name fix, dropped `isManual` restriction) | **Closed.** Grip track added via a `--grip-w` CSS custom property on `GRID_TEMPLATE_COLUMNS`'s existing wrapper rather than forking the shared template string. Same-tier links are allowed and flagged (confirmed live against this deployment's on-prem ADO Server 2022.1, GA REST API 7.0 per `mcp-ado-server/src/config/env.ts:13-19` — the Work Item Tracking API accepts a same-category parent-child link; only the native Backlogs hub refuses to reorder it). Drag-and-drop is explicitly scoped to short, in-viewport moves — `MoveToPicker` is the stated path for anything crossing a scroll boundary, not a gap. Hover-to-expand-a-collapsed-parent-during-drag was considered and deliberately cut from this pass: the endpoint's `parentLocalId`-only form already makes dropping on a collapsed row a complete "append last" operation, and auto-expanding mid-drag risks pushing the drag source itself out of the virtualized viewport. Deployed, then refined per two rounds of real user feedback — see the next two rows. |
| **§11.5 refinement 1** — no entry point existed to create an item with no anchor node at all | `components/AddChildCard.tsx` + `AddChildForm.tsx` (`parentEntry` now optional, trigger label conditional on its presence), new toolbar mount in `pages/JobDetail.tsx` (SURVEY + `diff_ready` only) | **Closed.** Real user feedback after deployment: "where is the workitem creation?" — the first pass only ever exposed creation through an existing node's own "Add child" dialog. Anchor-less defaults to the top category at the root (always legitimate). BASELINE excluded deliberately, not overlooked — see §11.5's own updated text. |
| **§11.5 refinement 2** — drag-and-drop waited on a full server round-trip before the row visually moved | new `frontend/src/lib/applyMove.ts` (`applyMoveOptimistically`, mirrors `moveDiffEntry`'s splice algorithm), `pages/JobDetail.tsx`'s `handleMoveEntry` (apply immediately, snapshot-and-revert on failure) | **Closed.** Real user feedback after deployment: "its not snappy enough... I liked how it worked in the artifact" — the mockup's drag was pure local state with zero network latency; the first shipped version was 100% server-round-trip with no optimistic update, by original design intent, which read as laggy in practice. Deliberately not `canNest.ts`'s drift-guard-duplication pattern — see §11.5's own updated text for why a display preview doesn't need one. |
| **§11.5 refinement 3** — native HTML5 drag-and-drop remained unreliable even after three targeted browser-arbitration fixes (`select-none`, `WorkItemTypeBadge`'s `<img draggable={false}>`, `ActionBadge`'s `<a draggable={false}>`) | new dependency `@dnd-kit/core`; `components/DiffTree.tsx` rewritten onto `DndContext`/`useDraggable`/`useDroppable` (`MouseSensor`, no `DragOverlay` — row follows the pointer via `transform`), `canNest`/cycle validation logic unchanged; `components/DiffTree.test.tsx` and `pages/JobDetail.optimisticMove.test.tsx` rewritten from simulated native drag events onto simulated mouse events | **Closed.** Real user feedback after deployment, repeated twice: "I try to grab the row of a requirement, nothing happens... it works only in certain locations", and again after the three fixes above landed: "I try to grab the 6-dot grip icon... that works... from other positions it sometimes work." Native HTML5 drag's per-element arbitration (text selection, natively-draggable `<img>`/`<a>`) has more edge cases than any one fix closes; `@dnd-kit/core`'s `MouseSensor` drives the gesture from mousedown/mousemove/mouseup instead, so none of that arbitration is ever in the loop. See §11.5's own updated "Drag mechanism" text for the full reasoning, including why no `<DragOverlay>` is used. **A real regression was caught before this settled** (live-browser testing, not the vitest suite — jsdom's `ResizeObserver` stub is a no-op, which hid it entirely): `DiffTreeRow`'s combined `useDraggable`/`useDroppable` ref (`setNodeRef`) was a plain inline function, recreated every render. React detaches-then-reattaches any ref callback whose *identity* changes even when the underlying DOM node hasn't moved; `useDroppable`'s own measuring is disabled while no drag is active, so this churn was inert right up until one started — the moment a drag activated, every visible row's reattach re-triggered droppable-rect measurement, which scheduled a state update, which re-rendered every row, which recreated every row's still-unstable ref, forever — a synchronous render loop that pegged the tab solid the instant any drag began. Fixed with `useCallback` (its own deps, `setDragNodeRef`/`setDropNodeRef`, are themselves stable per dnd-kit's own `useNodeRef`, so the combined callback is now genuinely stable too). |
| **§11.5 refinement 4** — investigated whether reordering the review tree could override an item's real ADO relationships | `orchestrator/src/modules/pipeline/jobs.service.ts` (`validateCreatedTree`'s `expectedParentAdoId` now resolves a matched parent's real id from `existingAdoId`, mirroring `attachFigureToAdo`'s documented two-source rule; `moveDiffEntry`'s guard comment rewritten to state the actual two-rule policy); new "already in ADO" badge (`components/DiffTree.tsx`, `DiffTreeRow`); `components/NodeDetailPanel.tsx` (extended matched-entry read-only message); `components/DiffTree.tsx`'s Status column `InfoTip` copy; new `frontend/src/lib/moveValidation.ts` (extracted from `DiffTree.tsx`, shared with the new keyboard reparent control below); new `MoveEntryControl` (`components/NodeDetailDialog.tsx`), wired via new `onMove` prop threaded from `pages/JobDetail.tsx`'s existing `handleMoveEntry` | **Closed.** User-prompted investigation (dispatched to a dedicated deep-research pass, not assumed): is reordering/reparenting in the review tree safe against the real ADO hierarchy? Verdict, with file:line evidence: **yes, already** — `confirm()`'s `toLink` filter unconditionally excludes `reuse`/`dedup_skip` from `linkParentChild` (ADO enforces at most one Parent relation per work item; confirmed live, TF401349 on a second `add`), and `mcp-ado-server` has no relation-*remove* path at all, so even a hypothetical bug in that filter couldn't reach ADO. The two real, non-hypothetical findings closed here: (1) a genuine bug, unrelated to reparenting itself — `validateCreatedTree` never seeded a matched parent's real ADO id, false-flagging every correctly-written child of a `reuse`/`dedup_skip` parent as a `parentId` mismatch; (2) a real communication gap plus a sharper asymmetry — nothing told a reviewer that moving a matched row is display-only, while a NEW item dropped as ITS child really does write a permanent ADO relation onto a possibly-probabilistic match, with zero acknowledgment either way. Also closed in the same pass: `MoveToPicker` was mounted only for choosing a NEW entry's parent, never for reparenting an EXISTING one, despite this section's own text (twice) claiming reparenting already had a keyboard-accessible path — `moveValidation.ts`'s extraction let the new `MoveEntryControl` reuse the exact same validity rule DiffTree's drag-and-drop already enforced, rather than a third independent copy. 21 new tests (`jobs.service.spec.ts` ×3, `moveValidation.test.ts` ×8, `DiffTree.test.tsx` ×3, `NodeDetailDialog.test.tsx` ×6, `NodeDetailPanel.test.tsx` ×1). |
| "Not scored yet" + **Score this item** for manually added entries | `components/NodeDetailPanel.tsx` | **Closed.** §11.4.4. Reuses the exact same `onRescore`/`rescoreDiffEntry` path a Stale item's Re-check quality button uses — `rescoreDiffEntry`'s guards (`diff_ready`, `action === 'create'`, `type === 'Requirement'`) never required a prior score, so this was additive, not new backend work. No delta/"Rescored." confirmation for a first-ever score (nothing to diff against). 3 new tests. |
| Category definitions move out of `InfoTip` onto the row | `components/QualityGauge.tsx` (`CategoryRow`) | **Closed.** §11.4.3. Every row can now expand (not only ones with a mapped issue) into the same `grid-template-rows` disclosure the issue remedies already used — the definition (`KNOWN_CATEGORY_DESCRIPTIONS`/KB-derived fallback) is its first line, real text in the DOM, not an `InfoTip` hover. The per-row `InfoTip` was removed entirely (the gauge's one top-level InfoTip, explaining the overall metric, is untouched). 2 tests updated, 1 new test. |
| `CollapsibleWarnings` literal amber hex → `warning-*` tokens | `components/CollapsibleWarnings.tsx`, `index.css` (new `--color-warning-ink-dim`) | **Closed.** §11.3.3, §16.1. 3 of 4 values matched an existing token exactly (`warning-soft`/`warning-border`/`warning-ink`); the 4th (`#9A6B1F`, a hover/secondary shade) got the one new token this row called for. `palette.test.ts`'s baseline for this file dropped from 22 to 0 (removed from the map entirely, matching every other fully-clean file). |
| Stale type: `quality_category_scores` declared as a fixed 5-key object | `orchestrator/src/modules/pipeline/pipeline.worker.ts` → `Record<string, number>` | **Closed.** §11.4.3. Was structurally assignable so it compiled, but contradicted every other layer (`dry-run.service.ts`, `DiffTree.tsx`, `QualityGauge.tsx` all already used `Record<string, number>`). New regression test proves a KB-derived key set (`Necessary`/`Verifiable`, not the fixed clarity/testability/atomicity/style/rationale set) survives the mapping unchanged. |
| `resubmit()`'s model-pinning semantic — flagged as undiscussed, not undone | `jobs.service.ts:228-239` | **Closed as a documentation item, not code.** Re-verified: the row never asked for a code change — it recorded a deliberate design choice ("resubmit means run this again, not run this again under today's config") that no earlier section had discussed. That discussion now exists (§11.2.3.b + this row); nothing left to build. |
| **Quality gauge gate: `entry.qualityScore != null` → explicit ADO work-item-type check** | `components/NodeDetailPanel.tsx:290` | **Closed — this §18.1 row was stale.** Re-verified against real code: the gate is `entry.type === 'Requirement'`, not a `qualityScore != null` proxy (grep confirms zero remaining `qualityScore != null` gate checks and zero remaining "Judged against" text anywhere in the file). This was CR-7a, closed earlier in the same session as CR-7c/7d/8/9 — the ledger row was never moved up at the time. |
| Quality card copy: gate badge deleted; plain-language sub-line; two-line provenance replacing the "Judged against…" line and its tooltip | `components/NodeDetailPanel.tsx:358-370` | **Closed — this §18.1 row was stale,** same CR-7b bookkeeping gap as the row above. Re-verified: no gate badge, no "Judged against" text anywhere in the file; the two-line provenance block (wording-only scope statement + established-practice/KB-citation-count line) is live. |
| **Stage 1** — flags regrouped under the category bar they belong to, remedy text visible not tooltip-only; unmapped and KB-derived cases fall to an "Other flags" group | `utils/qualityCategories.ts`; `components/QualityGauge.tsx` | **Closed — this §18.1 row was stale,** same CR-7c bookkeeping gap. Re-verified: `issuesByCategory` regroup logic and the "Other flags" fallback section are both live in `QualityGauge.tsx`. |
| Category rows become `grid-template-rows` disclosures (`aria-expanded`, closed by default, multiple open allowed, reset on `entry.localId`) | `components/QualityGauge.tsx` | **Closed — this §18.1 row was stale,** same CR-7c bookkeeping gap, but the "reset on `entry.localId`" clause was NOT actually true and is a real bug found while re-verifying this row (not a documentation-only gap like its siblings above). `CategoryRow`'s toggle button carries `aria-expanded`, the disclosure uses `grid-template-rows: 0fr→1fr`, and `expandedCategories` is a `Set` allowing multiple open — all real. But `QualityGauge` owns `expandedCategories` as its OWN internal state with no prop tying it to the selected entry, and `NodeDetailPanel.tsx` rendered it with no `key` — React reused the same component instance across different selected nodes, so a category left expanded on one Requirement stayed expanded when switching to a different one. **Fixed:** `key={entry.localId}` on the `<QualityGauge>` call site, forcing a real remount (and state reset) on every node switch. New regression test in `NodeDetailPanel.test.tsx`. |
| **[1/3 — ingestion]** Flat `warnings: list[str]` → structured `IntegrityWarning` (`kind`/`severity`/`node_ids`/`detail`/`raw`), plus a `_finalize_warnings` grouping pass collapsing still-per-node emission sites (re-parented-to-Feature, front-matter-folded, low-grounding, etc.) into one summary record per group | `ingestion/app/workitem/model.py` (`IntegrityWarning`, `WarningKind`, `WarningSeverity`, `WARNING_SEVERITY` map); every emission site across `root_regrouping.py`, `llm_leveling.py`, `id_tree_builder.py`, `id_hierarchy.py`, `tree_builder.py`, `trace_links.py`, `scoring.py`, `conflict_detection.py`; new `leveling/warnings_finalize.py`; `shared/schemas/work-item-tree.schema.json` (`IntegrityWarning` definition) + regenerated `shared/ts` | **Closed, wording since revised — see the row below.** §11.3.3. Every site still building a per-occurrence message keeps computing a sentence, just wraps it in a structured record instead of appending the bare string (the sentence text itself was reworded in a follow-up pass, below); `_finalize_warnings` runs once, in `build_survey_tree`/`build_baseline_tree`, right before `WorkItemTree` construction — a single-occurrence group is returned byte-identical (no format change for the common case), a multi-occurrence group collapses to one regenerated summary. The one deliberate removal (not reclassification): the "N of M block(s) built deterministically" informational split — never actionable, never a defect signal — is dropped from `warnings` entirely rather than migrated. Real gap found and closed while auditing every `warnings.append` site for this migration: `id_tree_builder.py`'s title-tag/parent-summary/synthesis enhancement passes and `tree_builder.py`'s front-matter-fold warnings were still plain strings even though `llm_leveling.py`'s own sites had already been the ones motivating this row — all converted in the same pass, none left half-migrated. 6 new tests (`test_warnings_finalize.py`) + a new schema-conformance case (`test_worktree_schema_conformance.py`) proving a REAL non-empty `warnings` list validates, not just the empty-array fixtures every existing conformance test happened to produce. Full ingestion suite: 979/979. |
| **[2/3 — orchestrator]** `WarningRecord` (camelCase) mirrors ingestion's `IntegrityWarning`; `Job.warnings` threaded as `(WarningRecord \| string)[]` | `orchestrator/src/modules/writeback/dry-run.service.ts` (`WarningRecord`); `pipeline.worker.ts` (`LeveledWarning` raw-wire type, mapped to `WarningRecord` before the `Job.update` write; `verifyExistingAdoIdsStillExist`'s `onError` string wrapped into a `kind: 'ado_verification_failed'` record at this same call site, not inside `dry-run.service.ts` itself); `jobs.service.ts`/`jobs.controller.ts` (`getById`/`getSummary` return types) | **Closed.** `ado_verification_failed` is deliberately absent from ingestion's own `WarningKind`/schema enum — it's the orchestrator's own post-processing addition, never present in a real `/level` response. No Prisma migration: `warnings` was already `Json?`; old rows keep their literal `string[]`, new rows get `WarningRecord[]`, both are valid `Json`. 3 new tests (`pipeline.worker.spec.ts` ×2, `jobs.service.spec.ts` ×1) proving the mapping and the verification-failure path both produce a structured record, not a string. Full orchestrator suite: 641/641, clean `nest build`. |
| **[3/3 — frontend]** Severity-tiered `CollapsibleWarnings` (see §11.3.3's own rewrite) + `normalizeWarning`/`titleByLocalId` + the `DiffTree` `selectedId` navigation fix | `utils/warnings.ts` (new: `WarningRecord`, `normalizeWarning`); `components/CollapsibleWarnings.tsx` (full rewrite); `pages/JobDetail.tsx` (`mergedWarnings` now normalizes both `warnings` and `liveWarnings`; `titleByLocalId`; `onJumpToNode` opens the dialog); `components/DiffTree.tsx` (`allRows` memo, two `selectedId` effects) | **Closed.** §11.3.3. 11 tests in `CollapsibleWarnings.test.tsx` (rewritten), 5 in `warnings.test.ts` (new), 3 new in `DiffTree.test.tsx` (mocks `react-window`'s `FixedSizeList` via `vi.hoisted` to spy on `scrollToItem`, since the real component's virtualization has no observable jsdom effect otherwise). Full frontend suite: 452/452, clean `tsc -b && vite build`. |
| **Follow-up, same day** — `raw` sentence wording still leaked ingestion's own internal identifiers (`det0_h9_3`, `f14`, `[localId: det0_h6_1_2_1]`) into user-facing text, even after the [1/3]-[3/3] structural migration above -- confirmed real gap, user-reported: severity/grouping was the right shape, but the actual prose was still unreadable to anyone who's never seen ingestion's own node-numbering scheme | Every per-node/per-section `raw`-building site across `root_regrouping.py`, `llm_leveling.py` (incl. `_referenced_attachment_warnings`, re-keyed on `section_label` instead of `node_id_prefix`), `scoring.py`, `tree_builder.py`, `conflict_detection.py`; `warnings_finalize.py`'s `_reparented_to_feature`/`_group_reparented` summary builders (now read a `*Title` detail key, not the raw id) | **Closed.** §11.3.3. Systematic substitution: a node/target reference in prose is now always its real `title` (quoted), never `local_id`/`temp_id`; a section reference is `_derive_section_label`'s real heading text (already computed for narration, just not threaded into these messages before), never `node_id_prefix`; a dropped figure/table reference is a count ("referenced 1 figure(s) not offered"), never the raw id list; the near-duplicate-conflict `[localId: ...]` tag is dropped from `raw` entirely now that the structured `node_ids` field (not text-parsing) drives the frontend's Review buttons — `CollapsibleWarnings.tsx`'s tip copy updated to match (no longer explains a tag that no longer appears). Table-group/heading-ID-offset messages were audited and left untouched -- their "ids" (`row.id_text`, a table's own dotted numbering) are the SOURCE DOCUMENT's real numbering, not ingestion's synthetic scheme, and are meaningful to a reviewer holding the original doc. `detail` payloads are unaffected (ids still live there for the UI's own navigation, just never surfaced as prose). 10 existing tests updated for the new wording, 979/979 ingestion suite green; frontend: tip-copy fix + fixture cleanup, 452/452 green. |
| Banner percentage label `~NN% of this section (est.)` as the only label | `NN% of the run (est.) — N of M items in this step` when the server counts the run; `of this section` kept only as the fallback | `components/ProgressBanner.tsx` (`countedProgress`, `shownProgress`), `utils/liveCopy.ts`, `ui/ProgressBar.tsx` (`label`, `valueText` props) | **Closed.** §11.3.4. One bar still (§16.20): the counted figure replaces the block-based estimate, it does not join it. New: live run view (`components/liveRun/`, `store/liveRunStore.ts`, `hooks/useDocumentMap.ts`, `lib/lcsDiff.ts`), no new tokens, no new keyframes, no new icons beyond `lucide-react` `Check` and `Circle`. |
| **Spec correction, 2026-11-12:** step 1's footer label | `Configure` is what ships (`NewJobWizard.tsx:571`); §11.1 and the row for the step-1 two-pane split said it stayed `Next Step` | **Correction, not a migration.** The earlier decision and its reasoning stay in §11.1; a note there states the shipped label. |
| **Spec correction, 2026-11-12:** the wizard and `DestinationBar` | The wizard imports only `formatDestinationPreview` (`NewJobWizard.tsx:13`, `:777`); it does not render the segmented bar. §11.2.2 and the `DestinationBar` row above said it did | **Correction, not a migration.** §11.2.2 now says "built, partly". Closing the gap, if wanted, is a code change that would add a row. |
| **Spec correction, 2026-11-12:** running-job activity record | `ActivityFeed` (§11.3.2) ships: last 6 lines, "Show all n", visible while running, removed at Diff ready. §11.3's audit note read as if all activity records were to be avoided | **Correction, not a migration.** The audit note now says what "do not build it" excluded (the `rail-900` timestamped column). The three passages (§11.3 audit note, §11.3.2, the activity-log row above) now agree. §11.3.5 prescribes a collapsed "Run log" that also survives Diff ready. |
| **Numbering, 2026-11-12** | second `§11.3.2` ("The three result disclosures") → `§11.3.2b`; second `§11.2.3.c` ("Knowledge-base readiness") → `§11.2.3.f`; §13's "§0.3" → "§0, item 3" | **Closed.** Citations of "§11.2.3.c" in §16.21 and §11.2.3.d mean the estimate's computation and are unchanged. §11.1's "no §0.3 safety line" sentence quotes the mockup and is left as written. |
| **Prescribed, not built:** §11.2.5 (step 2 layout rule) and §11.3.5 (phase-centred running screen) | new sections | **Open.** See §18.1. Written from a live run and a review of the code and guidance on 2026-11-12. |
| **Consistency pass, 2026-11-12** | date/duration rule (§4), geometry floor (§5), soft status chips, shared disclosure and loading rules (§7), glossary (§12), three zero-tolerance guards (§15) | **Closed.** Shipped: `formatDateTime`, `Disclosure`, soft `StatusChip`, glossary applied across the UI and `docs/user-guide.md`, guards above. Sentence case; Help page 16px prose. |
| **Review efficiency, 2026-11-13** (slice 2, part 1) | queue tier `structure` for Epics/Features (§11.5.1); X/A step to the next item, not the top; evidence strip moved below the text with a closed "How this was scored" disclosure (§11.4); parents no longer say "Needs review: Low quality score" | `utils/reviewQueue.ts` (+ tests), `components/EvidenceStrip.tsx` (`collapsible`), `NodeDetailDialog.tsx`, `NodeDetailPanel.tsx`, `pages/JobDetail.tsx` | Not built from slice 2: the four-group filter with counts and the per-group counter (R4), plain labels/tooltips and Delete in an overflow menu (R6), status chips in the Status column (R7), Description first in Edit. The tree's own "Needs review" flag (`isFlaggedDiffEntry`) still mirrors the server and still flags a low-scored parent: changing it needs the same change in `orchestrator/.../diff-summary.ts` (server, not approved). |
| **Jobs list, 2026-11-13** (slice 3, part 1) | flat 70-row list → grouped by Needs you / day (§11.1b); short job id column; stale label; "Awaiting review" → "Diff ready" | `utils/jobGroups.ts` (+ test), `pages/JobsList.tsx` | Not built from slice 3: the failure card, banner/rail agreement (E4a), run-map polling (E6/E6a), activity-feed collapsing (E5), wizard defaults (J2); "Hide stale" toggle (slice 7, F4). |
| **Failure cause, wizard defaults, gauge, 2026-11-13** (slice 3 part 2) | failed run's cause in plain words (§11.3.6b); wizard starts from the last job's mode/project/area path (`utils/lastJobChoices.ts`, per user, localStorage); summary line counts only open kinds; gauge criterion names wrap below `md` | `utils/failureCause.ts`, `utils/lastJobChoices.ts`, `pages/JobDetail.tsx`, `pages/NewJobWizard.tsx`, `components/CollapsibleWarnings.tsx`, `components/QualityGauge.tsx` | Not built: failed stage / what was kept / resume (plan S3, server); E4a rail mapping; KB per-user URL key and token display (slice 7). |
| **Wizard wording, 2026-11-13** (slice 4 part 1) | re-upload warning (J3); no-headings copy matches the leveler; step 3 "This run" rail (J4); SharePoint expiry in hours (P2); breadcrumb 24 px hit area (P4); user guide: gate, groups, shortcuts, Jobs list (P3); Settings lists all seven shortcuts | `utils/previousRuns.ts`, `utils/sharePointStatus.ts`, `pages/NewJobWizard.tsx` (`RunFacts`), `components/AppShell.tsx`, `pages/Settings.tsx`, `docs/user-guide.md` | Not built: skeletons and the 300 ms delay (P2), sticky action bar on step 2 at 390 px (J5), the step-3 summary rewrite and its pluralisation (server, plan S9), the BASELINE card's \"no completed runs yet\" (server stats), estimate floor (plan S4). Stepper label \"Configure & review\" is what ships; §11.1 should say so. |
| **Slice 7 frontend, 2026-11-13** | KB folder key per user and cleared on logout (F1); SharePoint link redacted for display (F2, §11.7.1); no `userId` in KB list/delete requests (F3); "Hide stale" view toggle (F4, §11.1b) | `utils/kbBrowseUrl.ts`, `utils/redactSharingUrl.ts`, `api/kb.ts`, `store/authStore.ts`, `pages/KnowledgeBase.tsx`, `components/KbSourceBar.tsx`, `pages/JobsList.tsx` | `POST /kb/ingest-folder-url` and `browseSharedFolder` still send `userId` in the body/query: the server's handling of those was not checked. |
| **Reading text, 2026-11-13** (slice 6, part 1) | `text-read` (15/24) added to §1.3 and `lib/cn.ts`; the item dialog's requirement text uses it | `index.css`, `lib/cn.ts`, `components/NodeDetailPanel.tsx` | Not built from slice 6: state colours (proposed/written/partial/failed, each needs §2/§3 rows), `--color-mark-source`, motion aliases (no consumer yet), micro-interactions #1-#8, the WCAG 1.4.12 text-spacing check. The delayed skeleton already exists (`ui/Skeleton`, 1 s). |
| **Reviewer pass 2, 2026-11-13** (slices 3-7) | Jobs table responsive columns, leaf area path, one clock, filter-aware stale count, tile = Needs you, row groups and row labels; neutral failure-cause wording and strict status-code match; stale cause cleared on job change; log folding only for a pure "N of M" counter; token hidden by position; rail "Not chosen yet"; phone destination line; help page and legacy KB key cleanup | `pages/JobsList.tsx`, `utils/failureCause.ts`, `components/ActivityFeed.tsx`, `utils/redactSharingUrl.ts`, `pages/NewJobWizard.tsx`, `pages/JobDetail.tsx`, `docs/user-guide.md`, `utils/kbBrowseUrl.ts` | Not fixed: `api/kb.ts` sends the full sharing link as a GET query (`/kb/browse-folder?url=`), so it reaches proxy logs (a POST needs a server route; plan, server); remembered wizard defaults are not seeded from existing history; the "Jobs" id column is hidden on phones. |
| **Write gate, 2026-11-13** (slice 1, part 1) | soft "You can still write" → hard block (§11.3.6); `Button softDisabled` (§7); iteration "hatched when unset" → "Project default" (§11.2.2, §16.9); state chip "Work item state"; job chip "Succeeded" → "Written" (§12); read-only warnings on a finished job | `utils/writeGate.ts` (+ test), `utils/warningKinds.ts` (`ackPolicy`, `countedAckLabel`), `ui/Button.tsx`, `pages/JobDetail.tsx`, `components/CollapsibleWarnings.tsx`, `WriteSummary.tsx`, `DestinationBar.tsx`, `StatusChip.tsx`, `utils/labels.ts` | UI-only: the server still accepts `confirm` with open Fix warnings (plan S1). Not yet built from slice 1: sticky write bar and tab order (W3/W4), Azure DevOps ids on rows (needs plan S2). |
| **Review screen, 2026-11-13** (R7) | the desktop title no longer squeezed by its chips: a new item's criteria chip moves to the Status track (measured per job, one mark per cell); the title keeps `min(12rem,50%)`; the other marks wrap whole into a rem-bounded group (§5) | `components/DiffTree.tsx` (+ tests) | The row stays 40px (react-window); no new px height. Not verified in a browser (stack not rebuilt). |
| **Write bar, 2026-11-13** (W3) | Write and Reject leave the page header for a sticky bar after the tree (§5, §11.3.6); the blocker count ticks | new `components/WriteBar.tsx`, `pages/JobDetail.tsx` (+ tests) | Reject chosen to sit beside Write in the bar (both are job-ending decisions; the header keeps only tools, or Cancel run while running). |
| **Item dialog, 2026-11-13** | the Quality panel folds into "How this was scored" (§11.4); Re-check / Score this item stay outside it | `components/NodeDetailPanel.tsx`, `EvidenceStrip.tsx`, `NodeDetailDialog.tsx`, `QualityGauge.tsx` (`flat`) (+ tests) | Inside the disclosure the gauge's category rows no longer open and close: definitions and fixes are always shown there (no nested disclosure). |
| **Write gate, 2026-11-13** (part 2) | `kindProgress` no longer completes a per-item Fix kind through acknowledgement (§11.3.6); one `acknowledgementClears` rule read by the queue, the gate, the warning rows and the summary | `utils/warningKinds.ts`, `utils/reviewQueue.ts` (+ tests in both, `writeGate.test.ts`, `CollapsibleWarnings.test.tsx`) | Covers records acknowledged before the gate existed. `writeSummary.countWarningsForWrite` still counts such records as handled (advisory text only; the gate blocks first). |
| **Slice 6, 2026-11-13** (part 2) | job-state tokens with icon and word (§1.1, §2, §3); motion aliases (§1.7); disclosure fade, phase advance, count tick, skeleton crossfade (§8.3); research motion rules and the text-spacing guard (§15) | `index.css`, `components/StatusChip.tsx`, `DestinationBar.tsx`, `jobPhase/PhaseRail.tsx`, `ui/Disclosure.tsx`, `ui/Skeleton.tsx`, `pages/JobDetail.tsx`, `pages/JobsList.tsx`, `design/motionContract.test.ts`, new `design/textSpacing.test.tsx` | `--color-mark-source` not added: the evidence strip shows no source sentence (only offsets are stored), so it has no consumer. New-event fade (#8) was already built (§8.3 activity feed row). Real layout under text-spacing overrides was not measured. |
| `--color-shimmer-highlight`, `@keyframes shimmer` | **removed** | Only `ui/Skeleton.tsx` used them; the skeleton is a static `bg-hairline` block now (research #7). |
| `GET /kb/browse-folder?url=` | `POST /kb/browse-folder` `{ url }` (§11.7.1) | `orchestrator/src/modules/kb/kb.controller.ts`, `frontend/src/api/kb.ts` (+ `kb.controller.spec.ts`, `kb.test.ts`). The GET route is removed: nothing else called it. Closes the "Not fixed" note in the reviewer-pass-2 row. |
| **Server work, 2026-11-13** | Write gate enforced in `confirm()` (409 `fix_before_writing`); counted acceptance audited; failure stored on the job (`failedStage`, `failureClass`, `failureMessage`, migration `20261116090000_add_job_failure_details`); `writtenItems` (`localId`, `adoId`) on `GET /jobs/:id`; survey estimate floor 15 → 2 minutes; plainer step 3 overview; drafted requirements scored without document-level criteria; gzip on text responses | `orchestrator/src/modules/pipeline/*`, `jobs.service.ts`, `eta.service.ts`, `document-profile.ts`, `document-summary.ts`, `ingestion/app/kb/profile.py`, `frontend/nginx.conf.template`. Not done: ingestion version bump (cached results for an identical file keep their old scores), resume from a chunk. |
| **Frontend use of the server work, 2026-11-13** | failure card and Jobs list name the stored cause (§11.3.6b); written rows show `#id` as a link in the Status column; `overview_reused` is an info-only warning kind; the dialog's closed summary no longer doubles the full stop of a criterion | `utils/failureCause.ts`, `pages/JobsList.tsx`, `components/DiffTree.tsx`, `utils/warningKinds.ts`, `components/EvidenceStrip.tsx`. |
| **Final QA fixes, 2026-11-14** | Copy: false or misleading claims removed (BASELINE estimate "learning", "Auto-sync ledgers", "never creates duplicates", `output_truncated`, `dedup_check_failed`); one vocabulary (Wrote / Written / Diff ready / Check, Run details instead of "audit trail"); jargon out of user copy (AI model, rewriting, duplicate check; one queued line; no literal `--`); a shared `utils/plural.ts` replaces every "(s)" | `utils/labels.ts`, `warningKinds.ts`, `connectionHealth.ts`, `narrationTicker.ts`, `pages/{NewJobWizard,Settings,JobDetail,BatchStatus,BatchJobWizard,KnowledgeBase}.tsx`, `components/{DiffTree,NodeDetailPanel,ModeCards,JobLifecycleSteps,ProgressBanner}.tsx`, `docs/user-guide.md`. Ratchets in `design/terminology.test.ts` hold each retired form out (§12). The score band "Needs review" in `QualityGauge.tsx` is a score range, not the review group, and was left. |
| **Help and setup, 2026-11-14** | Help renders tables (remark-gfm); a First-day setup section; one shared SharePoint token help (three steps, a Graph Explorer link, "one token serves everyone") used by the KB page and Settings; the KB header no longer says "only visible to your own jobs" | `pages/Wiki.tsx`, `components/SharePointTokenHelp.tsx`, `pages/KnowledgeBase.tsx`, `pages/Settings.tsx`, `docs/user-guide.md`. The dialog names no permission scope and no lifetime: the app does not state either, and the status line shows when the pasted token expires. |
| **Server safety, 2026-11-14** | `reject()` is status-guarded and answers 409; written jobs age from `completedAt` (the 2-day window is unchanged) | `orchestrator/src/modules/pipeline/{jobs.service,job-retention.service}.ts`. The final `confirm()` update was left unguarded: nothing but `reject()` changed a `writing` job, and a guarded update would drop the written-state diff if it ever missed. |
| **Ingestion, 2026-11-14** | A requirement heading with sub-sections keeps its statement at the top of the summarized description (`keep_heading_statement`); a trace link between an item and any ancestor or descendant is dropped; new Check notice `requirement_heading_is_section` explains the count gap (shared schema enum, Python `WarningKind`, `KIND_META`, never a Fix kind) | `ingestion/app/leveling/{id_tree_builder,trace_links,hierarchy_rules,tree_builder,llm_leveling}.py`, `ingestion/app/workitem/model.py`, `shared/schemas/work-item-tree.schema.json`, `shared/ts/src/generated/WorkItemTree.ts`, `frontend/src/utils/warningKinds.ts`. |
| **Step 3 overview counts, 2026-11-14** | Statements are sentences with shall, must, should or will, counted once per table row; every count agrees in number | `orchestrator/src/modules/pipeline/document-profile.ts` (+ spec). "The headings alone give N Epics…" was left as is: its accuracy against the baseline parser's full tree is unconfirmed. |
| **Jobs list, 2026-11-14** | a "Running now" group above "Needs you"; "Re-run of <short id>" under a file name already run (matched by name, nearest earlier job); the 20 s refresh ignores a slower, older response and says it failed once per outage, not every 20 s | `utils/jobGroups.ts` (`rerunOf`), `pages/JobsList.tsx` (+ tests). `take` was not sent: the server's cap of 200 would hide older jobs without saying so. |
| **Review decisions, 2026-11-14** | A Fix item is decided by a deliberate **Keep as written and next** click, never A/R (§11.3.6); bulk "Mark all reviewed" on a Check leaves out items that still block the write; the section notice `requirement_heading_is_section` names only sections that have sub-sections and say shall, must or should | `components/NodeDetailDialog.tsx`, `pages/JobDetail.tsx` (`openFixIds`, `keepAsWrittenProps`), `ingestion/app/leveling/hierarchy_rules.py`. |
| **Source wording, 2026-11-14** | the evidence strip quotes the original wording (§11.6); new ingestion `POST /source-excerpt` (parses the stored original, text capped at 1,500 characters, kinds text/table/section/unavailable); new orchestrator `GET /jobs/:id/diff/:localId/source` (owner-scoped, in-memory LRU of 100 for 10 minutes, never a 500: `no_original`, `no_span`, `parse_failed`) | `ingestion/app/source_excerpt.py`, `orchestrator/src/modules/pipeline/source-excerpt.ts`, `components/EvidenceStrip.tsx`, `api/jobs.ts`. `--color-mark-source` is still not added (the quote uses the existing hairline and ink tokens). Checked live on the public NASA directive NPR 7150.2D (89-page PDF): the first open parses in about 8 seconds and later opens take about 25 ms (ingestion keeps 8 parsed documents and runs one parse per file at a time; the parse owns and removes its temp file; the orchestrator waits up to 45 seconds). The first version waited 10 seconds and failed every open of that file. A scanned PDF was not tried. `/source-excerpt` has no auth of its own, like `/ingest`. BASELINE limit: an item whose title is a heading quotes the heading block; paragraphs merged into its description fall outside the span. A failed save of the original in `JobsService.submit` is still swallowed without a log. |
| **Setup and credentials, 2026-11-14** | the Open WebUI gate redirect carries a flag and Settings focuses the Open WebUI **Configure** button (primary action); a failed SharePoint reconnect says whether the token was rejected, SharePoint could not be reached, or the app's server did not answer, and that nothing was saved when the check could not run; a pasted SharePoint token is cleaned of `Authorization:`/`Bearer`, quotes and line breaks before it is checked and stored; the Open WebUI key preview is `POST /llm/connection/models/preview` with the key in the body (it used to be `GET …/models?token=…`, which wrote the key to every access log) and the GET no longer reads a token | `components/RouteGuard.tsx`, `pages/Settings.tsx`, `pages/KnowledgeBase.tsx`, `utils/sharePointReconnect.ts`, `orchestrator/src/modules/kb/kb.service.ts` (`cleanPastedToken`), `orchestrator/src/modules/llm/llm-connection.controller.ts`, `api/llmConnection.ts`. Checked live with intercepted responses; a real "Bearer " token was not available to test. |
| **One stage name on the run page, 2026-11-14** | the banner card headline is the phase rail's current label (`utils/liveStage.ts`); the finer wording is a secondary line; a counted or chunk bar draws only for the stage it belongs to; a stage with no event for 20 s shows "Still working on <stage>" (announced once by `LiveStatusRegion`, cleared by the next event) | `components/ProgressBanner.tsx`, `jobPhase/PhaseRail.tsx`, `liveRun/LiveStatusRegion.tsx`, `store/liveRunStore.ts`, `hooks/useSecondsSinceLastUpdate.ts`. Not yet seen on a live SURVEY run. The chunk bar's active segment is still a fixed ~34% fill that freezes under reduced motion; the screen-reader step announcement still uses a third wording. |
| **Content-aware identity (W1), 2026-11-14** | each node carries `identity_hash_v2` (normalised section path, type, anchor sentence, ordinal: no file name, no offsets) and a `content_hash`; the dry run looks a **Requirement** up by v2, then the position hash, then the legacy text hash; a hit stays `reuse` and is flagged `changedSinceWritten` (Check kind `changed_since_written`, never blocks a write; nothing in Azure DevOps is updated) when its content differs from what was written; `confirm()` writes the v1 row and, for Requirements, the v2 row with the content hash, and adds a missing v2 row to items reused through an older row (never moves a row); Epics and Features keep matching by the filename-based hash because unrelated documents share headings; Prisma migration `20261117090000_add_idempotency_content_hash` adds `IdempotencyMapping.contentHash` (nullable) and `identityVersion` (default 1); `IDENTITY_V2_ENABLED` switches the lookup off | `ingestion/app/leveling/identity_v2.py`, `orchestrator/src/modules/writeback/{dry-run,idempotency}.service.ts`, `pipeline/jobs.service.ts`, `shared/schemas/work-item-tree.schema.json`. The first follow-up after the migration still creates moved or renamed items (v2 rows exist only once something has been written). A changed item stays flagged on every run until its text in Azure DevOps matches again. SURVEY table-row nodes have no content hash. Verified live only up to the dry run (261 Requirements with unique v2 ids and content hashes); no write was made, so the follow-up behaviour itself rests on unit tests. |
| **Batch, 2026-11-14** | a batch starts from the last mode and destination, says why Start is unavailable and is titled; it stores one `dedupScope` for all its files (Prisma migration `20261118090000_add_job_batch_dedup_scope`, default `area_path`) and the pump builds each SURVEY file's overview with the preview's own function, best effort | `pages/BatchJobWizard.tsx`, `orchestrator/src/modules/batch/*`, `pipeline/document-preview.ts`. One destination per batch stays (D-B5). |
| **W1 review fixes and create-as-new, 2026-11-14** | a SURVEY node that shares its source block with another real node (a model-structured run gives a whole branch one block) has no v2 identity and keeps the position lookup; a Customer ID is the v2 anchor when there is one; `content_hash` is the source-span hash in both modes (a mode switch no longer flags every item); the text check for old mappings requires what was written to START with the current text; the write-time re-check also looks Requirements up by v2; the create path writes the v2 row only if missing; a reuse flagged `changedSinceWritten` can be created as a new item (the existing "Create as new item" card, undo restores the flagged reuse) and confirm never repoints the matched item's mapping for that choice | `ingestion/app/leveling/identity_v2.py`, `orchestrator/src/modules/writeback/dry-run.service.ts`, `pipeline/jobs.service.ts` (`overrideDuplicate`, `linkItemsWrittenByAnotherJob`), `components/DuplicateMatchCard.tsx`, `NodeDetailDialog.tsx`. Open (second-round review): two documents with the same title, section and wording still share a v2 identity, so the flagged match is the reviewer's signal and "Create as new item" the escape; an edited one-sentence requirement without a Customer ID still looks new (v2 changes with the wording); a changed item stays flagged until its text in Azure DevOps matches; the backfill upserts one row at a time; the first follow-up after the migration creates moved or renamed items. Verified live up to the dry run; no write was made. |
| **Batch page, 2026-11-14** | each added file is checked with the preview, two at a time (blocks and sections, the re-run note, an estimate for the chosen mode; the page adds them up; "Checked N of M files" announced once; a file that could not be checked still goes with the batch); the batch has the single wizard's "Search for duplicates in" choice (shared `DedupScopeSelect`, kept in the draft, stored on the batch); the last mode and area path are kept per Team Project in both wizards; the batch status page is titled | `pages/BatchJobWizard.tsx`, `components/{DedupScopeSelect,MultiFileDropzone}.tsx`, `utils/lastJobChoices.ts`, `pages/BatchStatus.tsx`. Seen live at 1440 and 390 px (no overflow) and a two-file BASELINE batch ran to Diff ready; the stored scope is not exposed by any API, so it is covered by unit tests only. Previews are not kept in the draft: coming back to the page parses every file again. |
| **Write-time duplicate check, 2026-11-14** | `confirm()` looks up each remaining `create` by source hash just before writing; a match whose Azure DevOps item still exists becomes a reuse (audit line: "N items were already written by another job and were linked instead of created again"); a mapping whose item was deleted is forgotten; it runs on a retry, skipping what the job already wrote and any "create anyway" item; every failure means "create as planned" | `orchestrator/src/modules/pipeline/jobs.service.ts` (`linkItemsWrittenByAnotherJob`). It matches the identity hash, which still includes the file name, so it catches the same file run twice, not two different files sharing a requirement (that needs content-aware identity, not built). The write preview counts shown before the click are computed before this step. |
| **Server safety and Wizard re-runs, 2026-11-14** | `reject()` is status-guarded; written jobs age from `completedAt`; preview returns `fileHash`; `GET /jobs/cached-result` answers whether the result cache holds this file for a mode and model (one shared `fileHashOf`, content only, name excluded); the step 3 AI summary is cached in memory (200 entries, 24 h, `fresh: true` on "Write it again"); the "already ran a file with this name" note shows on steps 2 and 3; the document map numbers from 1 and its number column is no longer a fixed width; a batch starts from the last mode and destination and says why Start is unavailable | `orchestrator/src/modules/pipeline/{jobs.service,job-retention.service,jobs.controller,result-cache,document-summary}.ts`, `ingestion/app/loaders/{docx,pdf}_loader.py`, `frontend/src/pages/{NewJobWizard,BatchJobWizard}.tsx`, `frontend/src/utils/eta.ts`. The probe can answer yes while the job still runs in full (a changed link-type catalog or missing figure rows are checked only at run time). |
| **Knowledge base, 2026-11-14** | A read-only list of what the knowledge base already holds, from the app's own record, shown with or without a SharePoint connection | `components/KbIngestedList.tsx`, `pages/KnowledgeBase.tsx`. The list loads once; it does not refresh after an add or remove in the tree below until the page is reloaded. |
| **Button and chip colours, 2026-12-17** | Reject is `dangerGhost`; a destructive `ConfirmDialog` confirm is `dangerSolid`; the blocked **Fix N items** is `outline`; **Review in risk order** is `outlineAccent` with an icon; the review group chips are neutral at rest, accent-tinted with a check when selected, severity on the icon only (§2, §3). No token added or removed | `ui/Button.tsx`, `ui/ConfirmDialog.tsx`, `components/WriteBar.tsx`, `components/reviewGroupMeta.ts`, `pages/JobDetail.tsx` (+ their tests) |

### §18.1 — Open migrations

These are prescribed here and not yet in the code. Each closes by editing the
code, then moving its row up into §18.

| Item | Target | Tracking |
|---|---|---|
| `--text-*` / `--radius-*` / `--shadow-*` / `--duration-*` / `--ease-*` `: initial` | `index.css` `@theme` | §1.8 row B |
| **Stage 2** — per-category `why` / `fix` strings from the model | `_response_schemas.py` (`scores_schema`, `epic_feature_scores_schema`), both `score_*.v1.txt` prompts, `orchestrator_llm_client.py:846-914`, `scoring.py:326-349`, `model.py:62`, regenerated `shared/ts`, `dry-run.service.ts:23`, `pipeline.worker.ts:202`, `DiffTree.tsx:71`, `QualityGauge.tsx:23` | §11.4.3 — new data end to end; no DB migration (`dryRunDiff` is JSON) |
| `--color-brand-blue: #1b4a8f`, `--color-brand-yellow: #fde134` | **added** (§2 row, §3 rows) | For the sign-in page's brand panel only; `design/brandTokens.test.ts` guards the scope. Brand yellow is not signal yellow (§16.7). |
| §1.8 rows A (Plex) and C (`.liftable`) | **rows removed** | Both were already closed in code and recorded above; the stale rows were still in §1.8. |
| §16.13 "no rotation outside `Spinner`" | amended to allow the disclosure chevron's quarter turn | §8 already allowed it; the two rules disagreed. |
| §13 "status usually has an icon" | amended: a text label plus an icon or shape, always | The rule was weaker than its own "never colour alone". Carbon status pattern and WCAG 1.4.1 ask for two cues. |
| §11.7 duplicate review, narrow screens, user-set state | **added** | Written from the pages as built. Each rule has a test: `DuplicateMatchCard`, `KnowledgeBase` (stacking), `KbFileList` (columns), `KbAddBatchDialog` (re-render). |
| §11.3.5 phase-centred running screen — **partly built 2026-11-12** (see the Status paragraph in §11.3.5 for built vs open) | `pages/JobDetail.tsx`, `components/ProgressBanner.tsx`, `components/JobLifecycleSteps.tsx`, `components/ActivityFeed.tsx`, `components/jobPhase/*`; `NarrationTicker.tsx` stays for terminal states | Prescribed 2026-11-12. On landing: amend §7 (navigable stepper, focusable pending rows), §16.8 (no dark content surface), §11.3's diagram and its stepper/ticker paragraphs, and the §13 live-region count (code has three regions; the rule says one). Tests per §11.3.5, including a count of regions that state the current activity. |
| §11.2.5 step 2 layout rule | `pages/NewJobWizard.tsx` (grid at the step 2 return), new summary rail | Prescribed 2026-11-12. Closes the missing document strip (§11.2) and the two estimate homes. Test: the primary action is above the fold at 1440×900 in both modes. |
| §0 safety line on the running screen | `pages/JobDetail.tsx`, `pages/NewJobWizard.tsx` (three wordings → one constant) | The line is required (§0) and absent from the running screen as built. Fix is independent of §11.3.5. |
| Silent-gap and wait-clock defects | `components/ProgressBanner.tsx` (`modelCallInFlight`), `hooks/useWindowStartedAt.ts`, `components/liveRun/LiveRunPanel.tsx` | Seen live 2026-11-12: a stale line for 2.5 minutes while the hierarchy step ran (`infer_hierarchy_start` is a job-event stage, not a narration phase), and a "so far" clock equal to the job's elapsed time. Cause of the second is not yet confirmed; reproduce with a test first. |
| Duplicate-check scope, linked count, Jobs list stalls, KB list refresh | `components/DestinationBar.tsx` (`dedupScope` line), `pages/JobDetail.tsx` (write toast "linked N that were already there"), `utils/jobGroups.ts` (`STALLED_AFTER_HOURS`: a pending or running job over 12 h goes to "Needs you"), `pages/JobsList.tsx` (the load-error banner clears on success only, so a failing poll does not blink it), `components/KbIngestedList.tsx` (`refreshKey`) | Built from the final QA pass. Each has a test. Server: `GET /jobs/:id` returns `dedupScope`; the confirm response adds `linkedInsteadCount` only when above 0. |
| Review queue by group, Stalled label, Edit order, checkbox target | `pages/JobDetail.tsx` (with a group chip pressed the queue, the "n of N" counter and J / K are that group; the button reads "Review in Check · N"; when the group empties the queue is everything left), `pages/JobsList.tsx` + `utils/jobGroups.ts` (`Stalled · N h` chip beside the status), `components/NodeDetailPanel.tsx` (Edit order: Title, Description, then the reference fields: Description stays second, after the short title, by choice), `ui/Checkbox.tsx` (24 px target now asserted) | Built from the plan audit. Tests: `JobDetail` (group queue, stored failure fields, a written job has no review controls), `JobsList`, `NodeDetailPanel`, `ui/Checkbox`. Not built: "No estimate yet" for a sparse fit (server estimate), the 44 px queue buttons at 390 px (24 px floor met). |
| Overview source, estimate near the size, notices left out | `orchestrator/src/modules/pipeline/primer.step.ts` (the saved overview records its job and time; the reuse notice says "read by job 4270e8be, 2026-11-14 10:00 UTC"; older plain-text entries still work), `eta.service.ts` + `pages/NewJobWizard.tsx` (`nearSizeSampleCount`: when no finished run is within half to double the document's blocks the wizard says the range is stretched and rough, and the chip reads "none near this size"), `document-boilerplate.ts` + `pipeline.worker.ts` + `utils/warningKinds.ts` (SURVEY only: a Requirement that starts like a disclaimer, copyright line, revision table or "mock data" banner and states no obligation is excluded by default, with an Info notice "Notices left out"; Include puts it back) | Built from the plan audit. Each has tests. The estimate keeps showing a number: hiding it would sell wait time short (§16.21), so "No estimate yet" is the wording only for the pure-bootstrap case that already existed. Not built: S8 (the per-node heartbeat): a scoring chunk is one model call with no per-node signal, so only a timer line could be added, and the wait clock already covers that. |
| Notice left out: no Customer ID warning, own wording in Write | `orchestrator/src/modules/pipeline/document-boilerplate.ts` (`dropNoticeIdsFromMissingIdWarning`) + `pipeline.worker.ts` (a notice left out by default is removed from the missing Customer ID warning, and a record that then names no item is dropped), `utils/writeSummary.ts` + `components/WriteSummary.tsx` + `pages/JobDetail.tsx` (the Write dialog says "left out as a notice" for those items, and "excluded by you" only for the reviewer's own) | Review finding F6, seen live: the auto-excluded "mock data" banner still raised "Requirement has no Customer ID" and the dialog said "1 excluded by you" when the reviewer had excluded nothing. Tests: `document-boilerplate.spec.ts`, `pipeline.worker.spec.ts`, `writeSummary.test.ts`. If the reviewer includes the notice again, the missing-ID warning does not come back for that job until it is re-run. Jobs made before this change keep the old warning. |
| X in a group queue counts that group | `pages/JobDetail.tsx` (`handleQueueReject`: with a group chip pressed, "Excluded. N left." counts what is left in that group, and everything left once the group has emptied) | Review finding F5, seen live: with Check pressed the counter said "1 of 6" while X said "22 left". Gap left by the group-scoped queue row above (accept already used the scoped queue). Test: `JobDetail.test.tsx` (X with a group chip pressed). |
| Jobs list: a failed load is not "No jobs yet" | `pages/JobsList.tsx` (with the list empty and the load failed, only the error banner and its Retry show; the empty state returns once a load succeeds with no jobs) | Review finding F4, seen live (after a rebuild, while the API was still starting): "Couldn't load jobs" and "No jobs yet · Create your first job" were on screen together. A failing refresh while jobs are already listed still keeps the list. Test: `JobsList.test.tsx`. |
| Narrow tree keeps the title's width | `components/DiffTree.tsx` (`columnsFor`, `wideOnly`: a tree under 800 px wide uses the three-column template and drops the grip, Index, Status and Flags cells whatever the window width, not only below md) | Review finding F1, seen live at 1024x768: the details pane left the tree about 800 px or less, the row already switched to its two-line content, but the grid kept the seven-column template, so each title got about 8 px and read "P" or "N". Test: `DiffTree.test.tsx` (narrow tree, wide tree). |
| Tree focus ring and active row | `components/DiffTree.tsx` (the tree container no longer carries `focus:outline-none`, so the universal ring of §7 shows, inset; every row has an id and the tree's `aria-activedescendant` names the selected row) | Review finding F3, seen live: the tree took focus with no visible ring, and the arrow keys moved `aria-selected` while focus stayed on the container, so a screen reader announced nothing. The id is `<useId>-row-<encoded localId>`. A selected row that is collapsed away is not named. Tests: `DiffTree.focus.test.tsx`. F2's Tailwind note applies here too: `outline-none` overrides the base-layer ring. |
| Field and panel focus rings drawn | `ui/TextField.tsx`, `ui/Select.tsx`, `ui/Combobox.tsx`, `pages/JobDetail.tsx` (both `#phase-view` panels): `focus-visible:outline-solid` next to `focus-visible:outline-2` | Review finding F2, verified live before building: with the keyboard on the phase panel, the text filter and the Select trigger, `:focus-visible` matched but the outline style was `none`, so no ring drew. Cause: in Tailwind 4 `outline-none` sets the outline style to none and `outline-2` only sets a width that reads that style; `outline-solid` restores it on focus-visible. `ui/Dialog.tsx` has the same classes and is left as is: live, focus lands on the dialog's first button, not the dialog box, so its ring is never needed. Tests: `ui/focusRing.test.tsx`, `JobDetail.test.tsx`. |
| One estimate for a cached file | `components/ModeCards.tsx` (`surveyCached`: the SURVEY card says "A few seconds, this file was already processed" instead of the measured range and its "Based on N jobs" line), `pages/NewJobWizard.tsx` (passes `cachedResult`; the side panel's chip drops `n=N` and "none near this size" for a cached file) | Review finding F7, seen live: for a file the result cache holds, the SURVEY card said "3 min – 6 min, typically" while the side panel said "A few seconds", and the chip quoted "n=23". The "Not enough runs yet" line under Model is about model quality, not time, and is unchanged. Tests: `ModeCards.test.tsx`, `NewJobWizard.test.tsx`. |
| Jobs row: the document name is the link | `pages/JobsList.tsx` (the row is a plain `tr`: no `role="link"`, no tab stop; the document name is a `Link` named "View job <id>: <file>, <status>"; a click on the row outside a link or button still opens the job, once) | Review finding F9, seen live: each row was `tr[role=link][tabindex=0]` holding the Resubmit and Delete buttons, so interactive controls sat inside a link and every row was two kinds of tab stop. Tests: `JobsList.test.tsx` (the two older tests now check the `tr` for styling and the link for keyboard access). |
| Skip link first in the app shell | `components/AppShell.tsx` ("Skip to main content" is the first focusable element on every page and moves focus to `<main id="main-content">`; it shows only while focused) | Review finding F8, part A. On a job page the page's own "Skip to proposed items" was the 9th stop, after the rail, status and account controls; there was no way past the shell on any page. The job page's own skip link stays, now the first stop inside the page. Test: `AppShell.test.tsx`. Part B (the tree as one tab stop) follows as its own row. |
| The review tree is one tab stop (roving) | `components/DiffTree.tsx` (only the selected row's checkbox, expander, Details button, chips and work-item link are in the tab order; every other row's are `tabindex=-1` and stay clickable; with nothing selected the tree container is the only stop), `ui/Checkbox.tsx` (`tabIndex`), `components/ActionBadge.tsx` (`linkTabIndex`) | Review finding F8, part B (the user chose the roving model over the full ARIA tree pattern, which would add Enter, Space and Left/Right keys). Before: every mounted row added a checkbox, expander and Details button, about 70 stops before Write. Arrow keys move the selection, so Tab lands on the row the reader is on. A selected row that has scrolled out of the list leaves no row stop; the tree is still one. The list's own scrolling element (a stop of its own in Chrome) is `tabindex=-1` too (`ListScroller`), found when the live count showed a second stop inside the tree. Tests: `DiffTree.focus.test.tsx`; the older criteria-chip test now covers selected and not selected. |
| Field labels in sentence case | `components/ProjectPicker.tsx` (Team project), `AreaPathPicker.tsx` and the Area path fields of `NewJobWizard.tsx` and `BatchJobWizard.tsx`, `IterationPathPicker.tsx` and the wizards' Iteration path field, `StatePicker.tsx` (Initial state), the Area path column header in `JobsList.tsx` | Review finding F10 (DESIGN.md §4: sentence case everywhere, labels included). The finding named the Jobs header and the project and area pickers; the Iteration path and Initial state labels had the same defect and sat beside them, so they are changed too. Left as they are: "Personal Access Token" (Azure DevOps's own term for the credential) and "Customer ID" (an acronym). Tests: the picker tests and `JobsList.test.tsx` now match the exact sentence-case names; new `IterationPathPicker.test.tsx`. |
| Running, Writing, Stale and Stalled chips carry a glyph | `components/StatusChip.tsx` (Running and Writing: `Activity`, the §12 `i-pulse`, static), `pages/JobsList.tsx` (Stalled: `TriangleAlert`; Stale: `Clock`; both `aria-hidden`, the word stays) | Review finding F11 (§13: a text label plus an icon or shape, never colour alone). Only these four chips lacked one; the neutral states (Pending, Rejected, Cancelled and so on) stay plain on purpose. The glyphs are static: a pulse or spin on a list of jobs would break §8's rule on motion in lists. Tests: `StatusChip.test.tsx`, `JobsList.test.tsx`. Built together with F10, which touches the same two files, and committed with it. |
| Write confirm button names the area path | `pages/JobDetail.tsx` (`confirmLabel`: "Write N items to <area path>", and the Finish and Attach variants, use the area path the dialog's own text names, falling back to the team project) | Review finding F12, seen live: the dialog said it creates the items "under elisradevops-project\Customer Requirements" while the button said "Write 23 items to elisradevops-project", dropping the path. The button already truncates with the full text as its title (`ConfirmDialog`). Tests: `JobDetail.test.tsx` (the six label expectations now carry the area path). |
| Plain words for the missing Customer ID record and the Write step | `utils/warningKinds.ts` (`warningRecordText`: "N requirements have no Customer ID. None was invented.", from the items the record names; the record's own text is unchanged, since "mark handled" matches on it), `components/CollapsibleWarnings.tsx` (shows it), `components/JobLifecycleSteps.tsx` (the Write step reads "Writes the reviewed work items to Azure DevOps. Nothing is written until you confirm, and it cannot be undone.") | Review finding F13, seen live: the warning row printed the pipeline's sentence ("1 Requirement(s) have no document-authored Customer ID / source-requirement-number -- none was invented…"), and the Write phase card said "Writing the reviewed work items…" while nothing had been written. The pipeline's sentence is not changed (it is ingestion's, and an acknowledgement key). Tests: `warningKinds.test.ts`, `CollapsibleWarnings.test.tsx`, `JobLifecycleSteps.test.tsx`. |
| Jobs search field shows its placeholder | `pages/JobsList.tsx` (the search `TextField` is `w-[280px] max-w-full` instead of `max-w-[280px]`) | Review finding F14, measured live: in the wrapping filter row the bare field shrank to 171 px at every window width, while "File name, area path or job id…" needs about 213 px with its padding. `fullWidth` was not used: it would make the wrapper take the whole row and push the status filter onto its own line. Test: `JobsList.test.tsx` (a class check; the width itself is measured live). |
| The queue's screen-reader status no longer makes the page scroll | `pages/JobDetail.tsx` (the proposed-items `Card` is `relative`; it already clips with `overflow-hidden`, so the `sr-only` live region `review-queue-status` stays inside it) | Review finding F15, reproduced live before fixing: at 1024x768 the document overflowed the window by 24 px with nothing clicked, and "Fix in tree" scrolled the window; at 1280x600 the overflow was 109 px. The status box was absolutely placed with the page as its containing block, so it sat at a window-relative spot below a short window. Test: `JobDetail.test.tsx`. Other `sr-only` boxes were not audited. |
| A mark wider than the title group drops out whole | `components/DiffTree.tsx` (the `title-trailing` group has a zero-width, line-high `before:` placeholder pulled back over the gap, so even its first mark has a line to wrap away from) | Found by the user in a screenshot, then reproduced live at 1440 (tree 856 px): on the excluded "Product Requirements Document" row the "No Customer ID" chip (106 px) was in a group only 88 px wide and drawn 18 px outside its left edge, cut to "o Customer ID". The group's rule is that a mark that does not fit wraps onto a cut-away second line and drops out whole, but a first item cannot wrap, and `justify-end` pushed the overflow left. After the fix the chip is wholly below the clip edge at 1440 and fully shown at 1600 (group 106 px); all 8 marks of the plain tree stay whole at both. The title keeps its 12 rem minimum (R7), so at 1440 the chip is not shown on that row; the Details dialog has it. Test: `DiffTree.test.tsx` (classes; the geometry was measured live). |
| Dialog box keeps a drawable focus ring | `ui/Dialog.tsx` (`focus-visible:outline-solid` beside `focus-visible:outline-2`) | The last of F2's pattern, found while fixing F2 and left out then because it is inert today: live, focus lands on the dialog's first button, and the dialog box was not focus-visible. Done for consistency with §7 ("never `focus:outline-none` without a replacement ring"): if a dialog with nothing focusable inside ever takes focus from the keyboard, its ring now draws. Test: `ui/Dialog.test.tsx` (a class check). |
| Write bar floats as its own panel, with a summary and its reason in text | `components/WriteBar.tsx` (inset `mx-2 md:mx-4` (full width on a phone), full `hairline-strong` border, `rounded-md`, `shadow-dock`, `sticky bottom-0`; a left zone with "N included · M left out", "to <area path>", the blocker count, and the reason Write is unavailable as a text line linked by `aria-describedby`, not only a tooltip; phone margin clears the safe area), `index.css` (`--shadow-dock`), `pages/JobDetail.tsx` (`writeCounts` from the diff as it stands; the review grid has no `mb-4` while the bar is present) | The user's screenshot: the bar was `rounded-t-md border border-b-0` in the same white and width as the tree card, with no shadow, so it read as that card's footer. Opus reviewed it (read-only). A flat docked bar (top border, upward shadow, page padding dropped with `:has()`) was built first and measured: it fixed a 36 px strip under the bar but still felt blended; tinted (`surface-alt`) and canvas-coloured variants were tried live and were indistinguishable from it; a dark bar separated it but was rejected. Opus's redesign, a floating dock inset on all four sides, was prototyped live before building and is the first that reads as a separate surface. Final geometry: `bottom-0` with `main`'s own padding (a 20 px offset on top of that gave a 40 px gap and overlapped the last rows at the end of the scroll); negative margins on the bar or its parents do not move a sticky box inside its scroll container's padding. The loading fade was checked and needs no change. Not done, found by the review: the count's `AnimatedNumber` inside the `aria-describedby` target may drop its number from the computed description; a "Saving…" line while `busy`; the bar sits inside the phase tabpanel; the same recipe at `NewJobWizard.tsx` and `NodeDetailPanel.tsx`. Tests: `WriteBar.test.tsx` (new), `JobDetail.test.tsx`, `AppShell.test.tsx`. |
| Epics and Features scored by the pipeline (`_score_epics_and_features`) | removed 2026-11-19 | Every Feature scored exactly 45 from its own AI summary, and the screen said "Features aren't scored". Epic/Feature `qualityScore` and `categoryScores` stay null. Quality and grounding flags are Requirement-only (`utils/diffFlagging.ts`, `diff-summary.ts`). **Do not restore.** |
| Item dialog: permanent chat column, shortcut hint bar, `EvidenceStrip` with a verdict, `Scope` card for parents, generic "I have read" assistant opening | issues list, `SourcePane`, assistant drawer (§11.4.5) | `components/NodeDetailDialog.tsx`, `NodeDetailPanel.tsx`, `EvidenceStrip.tsx` (renamed `SourcePane.tsx`), `ChatPanel.tsx`, `ProposalCard.tsx`. |
| Review screen: warnings card always open, vertical rail after the run, floating Write bar, red "Nested Epic" | folded warnings, horizontal strip, flex column, quiet chip (§11.3.5) | `CollapsibleWarnings.tsx`, `jobDetailLayout.ts`, `WriteBar.tsx`, `DiffTree.tsx`, `JobDetail.tsx`. |
| The assistant's proposal card in the chat drawer (suggested text only, one "Predicted score" line) | review mode in the dialog body, beside the Source (§11.4.6) | `components/ChatPanel.tsx` (summary only), new `components/ProposalReview.tsx` and `hooks/useProposalReview.ts`, `components/NodeDetailDialog.tsx`. |
| New job: two or three steps by mode, "Stop waiting", stacked mode cards with an output preview and a "No model cost" chip | one page in both modes with the file study, decisions, "About this file" and "What it will build" (§11.2.6); compact side-by-side cards named Standard / With AI review (§11.2.1) | `pages/NewJobWizard.tsx`, new `components/FileStudyPanel.tsx`, `AboutFilePanel.tsx`, `BuildPreview.tsx`, `utils/buildPreview.ts`, `components/ModeCards.tsx`, `ModeBadge.tsx`, `ui/Dialog.tsx`. Built 2026-11-25. Tests: `NewJobWizard.test.tsx`, `FileStudyPanel.test.tsx`, `buildPreview.test.ts`, `ModeCards.test.tsx`. |
| Review: "Exclude" checkbox, marks as chips, a soft-disabled Write while blocked, no type change | write checkbox, quiet marks with filter chips, Fix N items then Write N items (§11.3.7); Type menu, suggestion origin, what the file states (§11.4.5) | `components/DiffTree.tsx`, `WriteBar.tsx`, `pages/JobDetail.tsx`, `components/NodeDetailDialog.tsx`, `NodeDetailPanel.tsx`, `ProposalReview.tsx`, new `TypeControl` test; server `PATCH /jobs/:id/diff/:localId/type`. Built 2026-11-25. Tests: `DiffTree.test.tsx`, `DiffTree.focus.test.tsx`, `WriteBar.test.tsx`, `JobDetail.test.tsx`, `TypeControl.test.tsx`, `ProposalReview.test.tsx`, `NodeDetailPanel.test.tsx`, `jobs.service.spec.ts`. |
| BASELINE / SURVEY in user copy | Standard / With AI review (§12) | `utils/labels.ts`, `utils/warningKinds.ts`, `components/ProgressBanner.tsx`, `BulkApproveDialog.tsx`, `KbAddDialog.tsx`, `KbAddBatchDialog.tsx`, `KbFileDetailPane.tsx`, `KbUnlistedContentDialog.tsx`, `pages/KnowledgeBase.tsx`, `BatchJobWizard.tsx`, `NewJobWizard.tsx`. 2026-11-25. |
| Review additions from the approved mockup: Suggestion and Left out chips, row notes, "About this file" from the job header, Its decision, Under it, the empty-description line | §11.3.7, §11.4.5 | `pages/JobDetail.tsx`, `components/DiffTree.tsx` (`rowNotes`), new `components/ParentSections.tsx`, `NodeDetailDialog.tsx` (`decisions`, `onOpenEntry`), `NodeDetailPanel.tsx` (`parentSlot`), `AboutFilePanel.tsx` (`showDecisions`), `api/jobs.ts`; server `GET /jobs/:id/file-reading` (`JobsService.getFileReading`, no migration). Built 2026-11-26. Tests: `ParentSections.test.tsx`, `JobDetail.test.tsx`, `NodeDetailDialog.test.tsx`, `NodeDetailPanel.test.tsx`, `DiffTree.test.tsx`, `jobs.service.spec.ts`, `jobs.controller.spec.ts`. |
| Browser walk of the new-job page and the review at 1440 and 390 px (2026-11-26) | fixes found by the walk | Local build against a mock API fed by the TV twin through the real ingestion code (no backend, no model). Fixed: a stray "0" in an Epic's dialog (`NodeDetailPanel.tsx`, the file-details condition); the rail list's screen-reader labels stretching the page by about 300 px (`BuildPreview.tsx`, list `relative`, as F15); the blocked Write bar's screen-reader count making the whole window scroll by 52 px after "Fix 1 item" (`WriteBar.tsx`, now `sticky`, which positions it); the Write bar below the fold on arrival (now sticky, owner decision); the Start bar wrapping to three rows with Back alone (`NewJobWizard.tsx`); "About this file" listing a rename as decided on the new-job page after it was switched in the dialog (`JobDetail.tsx`, `aboutReading`); a With AI review suggestion announced as the assistant's (`utils/itemIssues.ts`). Tests: `NodeDetailPanel.test.tsx`, `WriteBar.test.tsx`, `JobDetail.test.tsx`, `utils/itemIssues.test.ts`. |
| Tree-building rules after the wave 1 production probe (owner, 2026-11-26) | §11.2.6, §11.3.7, §12 | Ingestion: `leveling/tree_rules.py` (R2 judged by what the file states, R1 code repair, R6 cut), `leveling/parent_choice.py` + prompt `choose_parent.v1` (R1, AI places), `distillation/title.py` (`shortened_title`, 255), `leveling/requirement_titles.py` (shortened titles to AI), `document_grammar.py` (proposals apply unless undone; markers always left out). Contract: title `maxLength` 255, mark "No requirement under it", warning `parent_chosen`. Frontend: `FileStudyPanel.tsx` (Undo / Apply again), `utils/buildPreview.ts` (`isApplied`, `appliedCounts`), `BuildPreview.tsx`, `AboutFilePanel.tsx`, `ParentSections.tsx`, `JobDetail.tsx` (chip), `utils/warningKinds.ts`. Tests: `test_tree_rules.py`, `test_grammar_builder_rules.py`, `test_file_rules.py`, accuracy scorecard (`states_types`), `buildPreview.test.ts`, `FileStudyPanel.test.tsx`. |
| One SharePoint connection per user (owner finding, 2026-11-26) | §12 (copy) | The token dialog says the token is the user's own ("Paste your own access token … everyone connects with their own"), never "one token serves everyone"; a user who has not connected sees "Not connected" and **Connect** (`SharePointTokenHelp.tsx`, `utils/connectionHealth.ts`, `KbSourceBar.tsx`). Server: `kb.service.ts` (`userGraphToken`, `SharePointNotConnectedException` 424), `kb.controller.ts`, `kb-ingest-batch.service.ts` (`resumePausedBy` per user), `kb-ingest-runner.ts`, migration `20261127090000_remove_shared_sharepoint_token`; ingestion `main.py` (`_user_graph_token`, no server token). Tests: `kb-sharepoint-per-user.spec.ts`, `tests/kb/*`. |
| File-type icons and drop boxes (owner decisions, 2026-11-27) | §8, §10 | `components/FileTypeIcon.tsx` (kinds, `FileGlyph`, `FileTypeLegend`, `FileTypeFan`), `fileTypeGlyphs.generated.ts` + `scripts/sync-file-type-glyphs.mjs` + `fileTypeGlyphs.LICENSE.md` (Fluent 2 System Icons, MIT), new `components/DropBoxPrompt.tsx` in `FileDropzone` and `MultiFileDropzone`, `index.css` (`.file-fan`, `fanDeal`, reduced motion); bigger icons at every call site (`KbFileList`, `SharePointFolderTree` with folders, `KbFileDetailPane`, `MultiFileDropzone`, `NewJobWizard`). Replaces the Bootstrap glyph tiles; an interim Microsoft file-type artwork set was tried and dropped the same day. Tests: `FileTypeIcon.test.tsx`, `FileDropzone.test.tsx`, `design/motionContract.test.ts`. |
| Knowledge-base removal of legacy and unsupported files; real Azure DevOps icons in the new-job tree (owner findings, 2026-11-26) | §11.2, §11.7 | `components/KbIngestedList.tsx` (Remove per row, Legacy / Not supported labels and chips, Remove all, `onRemoved`), `pages/KnowledgeBase.tsx` (toasts, folder re-read); server `kb/kb-file-types.ts` (`KB_SUPPORTED_EXTENSIONS`, `kbFileStatus`), `kb.service.ts` (`status` on every document). `pipeline/ado.controller.ts` (`GET /ado/work-item-types`), `api/ado.ts` (`getWorkItemTypes`), `NewJobWizard.tsx` + `BuildPreview.tsx` (catalog and real type names). Tests: `KbIngestedList.test.tsx`, `kb-file-status.spec.ts`, `allowed-extensions.drift-guard.spec.ts`, `ado.controller.spec.ts`, `FileStudyPanel.test.tsx`. |
| Toasts above a docked bar; no comment text on screen (2026-11-26) | `components/ToastProvider.tsx` (the toast region moves to `bottom-28`, `bottom-44` on a phone, while the page has a `data-dock` bar: the review's Write bar and the new job's Start bar), `WriteBar.tsx` and `NewJobWizard.tsx` (`data-dock`), `ProposalReview.tsx` (the "// Sticky…" text is now a JSX comment) | Measured live: the acceptance toast ends above the Write bar at 1440 (bar top 802) and the toast region ends at 668 at 390 (bar top 702). Tests: `ToastProvider.test.tsx`, `WriteBar.test.tsx`, `ProposalReview.test.tsx`. |
| Icon-only type in wide review rows; "Stop waiting" code removed (2026-11-26) | `components/DiffTree.tsx` (the wide row's `WorkItemTypeBadge` is `iconOnly`, as the narrow row was: glyph and colour, the type read by assistive tech and in the row's description); `NewJobWizard.tsx`, `FileReadingCard.tsx`, `FileRulesCard.tsx` (the unreachable Stop waiting / Read now handlers, the study's stopped state and `cancelRules`) | Closes the last two items from the walk. Tests: `DiffTree.test.tsx` (wide row), `FileRulesCard.test.tsx` and `FileReadingCard.test.tsx` (the Stop waiting cases now assert there is none; the "after stopping" case is removed with the feature). |

## Review wizard steps (owner, 2026-12-28)

- A step explains itself: a plain title, **Why you see this** and **What it changes in Azure DevOps** (`wizardLabels.ts` `STEP_TEXT`).
- Findings that say the same item was read wrong (holds other requirements, runs past a heading, duplicate Customer ID) are one step,
  one row per item with each reason, when they name the same item.
- An item is asked about in **one step only**, with every reason on its row (`reviewWizard.ts` `askOnce`). The step with more to do keeps
  it (Split, then Enter an ID, then any Fixes step over Warnings). A skipped item is not listed again under Warnings, but stays in another
  Fixes step, because approving the skip does not settle that finding. Customer-link and figure steps ask different questions and are apart.
- What needs no decision is under **For your information**, below the phases, and is never counted.
- Each step has its own icon (`wizardVisuals.tsx` `stepIcon`); the phase gives its colour.
- **Headings to check** is a warning worked out from the current decisions (`reviewWizard.ts` `emptyHeadingIds`): a heading is listed
  only while everything under it is skipped or excluded. It never holds back Write.
- A finding that names no item (a possible missed requirement, text in no item) is information, not a step.
- **Split** (`SplitDialog.tsx`) is offered where requirements were read together. Both parts are shown before anything changes, and
  Undo restores the original until the job is written.
- Every review decision is kept in the review record (CSV, from the job page or the Jobs page), also after the job is deleted.
- The Write dialog's link for unreviewed items is **Go to Final review**.

## Review wizard: what a warning asks (owner decision 2026-12-29)

A warning is a wizard step only when it asks the reviewer for something. Every kind in `utils/warningKinds.ts` declares which in `asks`; the
type requires it. How important a finding is (`group`) and what blocks Write are separate and unchanged.

| `asks` | What the reviewer sees |
|---|---|
| `decide` | A step: keep the items or exclude them. |
| `change` | A step: "Keep as is" is the main answer, each row has "Open item", and there is no bulk Exclude. |
| `tell` | "For your information", with the items named. No step, nothing to click. |
| `missing` | "Check before you write", above the wizard's step and in the Write dialog. No click, never blocks. |

A Review finding that names no item is never a step. An Exclude button whose targets include a heading says how many items go with it.

**Narrow windows (owner, 2026-12-29).** The app is used beside another window, so the wizard adapts to its own width, not the screen's: its
step list becomes one selector below 920 px, and below 720 px of step width each row stacks, the item's name on the first line
(`components/reviewWizard/rowLayout.ts`). A new step's rows use `ROW_STACKS`.
