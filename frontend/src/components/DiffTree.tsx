import type { CustomerCandidate } from '../api/jobs';
import { plural } from '../utils/plural';
import type { QualityCategoryStatus, QualityCheckResult } from './ConditionMeter';
import { TreeQualityCell } from './TreeQualityCell';
import { CustomerLinkMark } from './CustomerLinkMark';
import { forwardRef, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import {
  DndContext,
  MouseSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import type { DragEndEvent, DragMoveEvent, DragStartEvent } from '@dnd-kit/core';
import {
  ChevronRight,
  Flag,
  TriangleAlert,
  Link2,
  Table,
  Image,
  Info,
  SquareArrowOutUpRight,
  GripVertical,
  EyeOff,
  Lock,
  Check,
} from 'lucide-react';
import { cn } from '../lib/cn';
import { moveValidationReason as sharedMoveValidationReason } from '../lib/moveValidation';
import { actionLabel } from '../utils/labels';
import { coveredHeadingIds } from '../utils/reviewQueue';
import { matchesDiffFilter } from '../utils/diffFilterMatch';
import { groupByParent } from '../utils/diffTreeOrder';
import { flaggedDiffEntryReason, isFlaggedDiffEntry, isNotCreated } from '../utils/diffFlagging';
import { LABEL_MICRO } from '../utils/labelMicro';
import { buildWorkItemUrl } from '../utils/adoLinks';
import { ActionBadge } from './ActionBadge';
import { WorkItemTypeBadge } from './WorkItemTypeBadge';
import { BELOW_MD, useMediaQuery } from '../hooks/useMediaQuery';
import { Checkbox } from '../ui/Checkbox';
import { Chip } from '../ui/Chip';
import { InfoTip, Tooltip } from '../ui/Tooltip';
import { attachFigureIdsOf } from '../utils/figures';
import type { ReasonTone } from '../utils/warningKinds';
import type { WorkItemTypeCatalogEntry } from '../api/ado';

// Rows are now pure information (exclude toggle, index, type+title,
// action state, a compact issue/trace-link count, a details button) -- all
// the per-node detail that used to live inline (tags, quality gauge/issues,
// trace link chips, KB citations) moved into NodeDetailDialog. Fixed height
// is the direct payoff: no more per-row measurement (MeasuredRow/sizeMap/
// resetAfterIndex) since a single-line row never wraps.
//
// Back to 40 (was briefly bumped to 48 to stack the flagged chip above the
// action badge) -- the flagged signal is a fixed-size icon now, not a text
// chip (see the Flags cell's own comment below), so it fits on the same
// line as the action badge and never needs a second line.
const ROW_HEIGHT = 40;
// Below md a row has two lines (title above, what-it-will-do beneath, both starting at the title's left edge).
const ROW_HEIGHT_NARROW_REM = 4;
// The details pane can leave the tree narrower than the screen is. Below this tree width the one-line row cannot show a Customer ID
// (it was cut to "P…" at 696px; 856px fits), so the two-line row is used, the same layout as below md.
const TWO_LINE_BELOW_TREE_PX = 800;

// The two-line row is 4rem, not 64px, so it grows with the reader's own text size setting (a fixed height would clip larger text).
function narrowRowHeight(): number {
  const root = typeof document === 'undefined' ? NaN : parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Math.round(ROW_HEIGHT_NARROW_REM * (Number.isFinite(root) && root > 0 ? root : 16));
}

// Fallback index-column width when the document is unavailable (e.g.
// SSR/tests) -- matches the approved design's own fallback.
const FALLBACK_INDEX_WIDTH = 44;

// Used only before the container's real height is first measured (see
// useContainerHeight below) -- react-window's `height` prop must be a
// concrete number, it can't take a CSS value directly.
const FALLBACK_LIST_HEIGHT = 600;

// react-window needs a real pixel height, but the tree's actual available
// space depends on the viewport and everything else on the page (header,
// stat tiles, warnings, toolbar) -- a hardcoded 600 either wastes space on
// a tall monitor or gets clipped on a short one. Measures the wrapping
// container (which gets a CSS viewport-relative height) via ResizeObserver
// and feeds that real number to FixedSizeList.
function useContainerHeight(): [React.RefObject<HTMLDivElement | null>, number, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(FALLBACK_LIST_HEIGHT);
  // 0 until measured (and in jsdom): callers treat 0 as "unknown", never as "narrow".
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = (): void => {
      const box = el.getBoundingClientRect();
      setHeight(box.height);
      setWidth(box.width);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return [ref, height, width];
}

// Mirrors the orchestrator's DiscussionEntry (writeback/dry-run.service.ts): a rewrite parked as "To be discussed".
export interface DiscussionEntry {
  id: string;
  proposedTitle?: string;
  proposedDescription?: string;
  createdAt: string;
}

// The assistant's newest suggestion for an item, kept on the item (DESIGN.md §11.4.6) so it survives closing the chat and stepping to another item.
export interface DiffSuggestion {
  id: string;
  proposedTitle: string | null;
  proposedDescription: string | null;
  decision: 'pending' | 'accepted' | 'rejected' | 'discussed';
  createdAt: string;
  // Who suggested it: the item's assistant (absent) or With AI review while the job ran.
  origin?: 'assistant' | 'ai_review';
}

// What an accepted suggestion replaced, kept so Undo can put it back, scores included. The server refuses an Undo once the item was edited since.
export interface DiffRevision {
  title: string;
  description: string;
  createdAt: string;
}

export interface DryRunDiffEntry {
  localId: string;
  parentLocalId: string | null;
  type: string;
  title: string;
  description: string;
  action: 'create' | 'reuse' | 'dedup_skip';
  existingAdoId?: number | null;
  // How alike the matched existing item is (a skipped near-duplicate only), 0 to 1.
  similarity?: number | null;
  // Set when the reviewer chose "Create as new item" for something that matched: what it matched, and what they chose with it.
  duplicateOf?: { existingAdoId: number; similarity: number | null; source?: 'changed_since_written' };
  duplicateOverride?: { linkTree: boolean; relateToExisting: boolean };
  // A reuse whose text differs from the item it matched in Azure DevOps (content-aware identity). Nothing there is updated automatically.
  changedSinceWritten?: boolean;
  splitUndo?: unknown;
  splitFromLocalId?: string;
  customerId: string | null;
  // Manually-entered forward reference to a Systems Engineering
  // requirements-layer artifact, never auto-populated -- see ingestion's
  // WorkItemNode.se_coverage_ref's own docstring. Optional/nullable: older
  // job shapes and non-Requirement entries predate/never carry this field.
  seCoverageRef?: string | null;
  tags?: string[];
  // What the file states (written to System.Tags and the Requirement Type field), the review marks read from a requirement's text (filters
  // only, never written), and the type the reviewer changed it from (Undo goes back to it).
  fileTags?: string[];
  requirementType?: string | null;
  discipline?: string | null;
  derivedMarks?: string[];
  retypedFrom?: string;
  // A section the run generated (proposed acceptance criteria, or a "Needs author input" note), held apart from `description`: it is
  // written to ADO only while `proposalAccepted` is true, and only a criteria proposal can be accepted. See ProposalCard.
  proposal?: { kind: 'criteria' | 'needs-input'; html: string } | null;
  proposalAccepted?: boolean;
  // The business impact the run drafted for a Requirement (plain text), held apart like the proposal: written to the field the job chose
  // (Justification or Impact Assessment) only while `impactAccepted`. `edited` once the reviewer changed it. See ImpactCard.
  impact?: { text: string; edited?: boolean } | null;
  impactAccepted?: boolean;
  // Rewrites the reviewer parked as "To be discussed": written to the ADO Discussion on Confirm; title/description stay as extracted.
  discussion?: DiscussionEntry[];
  suggestion?: DiffSuggestion | null;
  previousRevision?: DiffRevision | null;
  qualityScore?: number | null;
  // Computed server-side alongside qualityScore (vocabulary-overlap check
  // against the node's own source text) -- see DiffTree's own review-chip
  // rendering and NodeDetailPanel's Grounding metric. Same nullability
  // convention as qualityScore: absent for BASELINE and for a manually-
  // added entry.
  groundingScore?: number | null;
  qualityIssues?: string[];
  // Per-dimension 0-100 breakdown backing qualityScore -- a dynamic
  // key->score map (NOT a fixed 5-field shape), see ingestion's
  // quality_category_scores docstring (app.workitem.model): an org's
  // ingested KB checklist can define its own category names. undefined/
  // null whenever qualityScore itself is (BASELINE, no scoring_client, or
  // a malformed scoring entry).
  qualityCategoryScores?: Record<string, number> | null;
  // Per-category citation text backing a SUBSET of qualityCategoryScores'
  // keys -- maps a category key to the org's own ingested quality-
  // checklist document's stated definition for it, when one was found
  // (see ingestion's quality_category_checklist docstring, app.workitem.
  // model). Not all-or-nothing like qualityCategoryScores: a category
  // absent from this map is a real, expected case (no KB standard at all,
  // or the org's document states no separate definition for that one
  // category), not a parse failure -- see QualityGauge.categoryDescription.
  qualityCategoryChecklist?: Record<string, string> | null;
  // Categories assessed without a score (ingestion's QualityCategoryStatus): never part of qualityScore; shown in words.
  qualityCategoryStatus?: Record<string, QualityCategoryStatus> | null;
  // Graded by the knowledge base's conditions: one result per check (one per condition, with its words). Each category's grade is
  // conditions met ÷ judged (qualityCategoryScores); qualityScore is the plain average of the graded categories (no weights).
  qualityChecks?: QualityCheckResult[] | null;
  // Check-graded items: the categories with an unmet condition (empty: every judged condition met). Any puts the item in Check.
  qualityFailedCategories?: string[] | null;
  // Legacy: weights of jobs graded before 2026-12-15. Never shown.
  qualityCategoryWeights?: Record<string, number> | null;
  // The canonical reading (structure engine, inactive by default): the original statement, verbatim, its notes and trace references.
  // qualityScore always scores the statement; proposedQualityScore scores the rewrite enrichment proposed (the description), apart.
  statement?: string | null;
  statementNotes?: string[];
  traceRefs?: string[];
  proposedQualityScore?: number | null;
  proposedQualityCategoryScores?: Record<string, number> | null;
  // The proposed rewrite's check results and failed categories, shaped like qualityChecks / qualityFailedCategories.
  proposedQualityChecks?: QualityCheckResult[] | null;
  proposedQualityFailedCategories?: string[] | null;
  // Added by the Azure DevOps projection because the configured hierarchy needs it (a bridge Feature): generated, not a section of the
  // document. On a node moved under one: its parent in the document's own reading.
  mappingArtifact?: boolean;
  canonicalParentLocalId?: string | null;
  // A 'dedup_skip' holds only once the reviewer approves it; the write is blocked until then (orchestrator write-gate.ts).
  skipApproved?: boolean;
  // The matched work item's stored text, for comparing before approving a skip. Null: not stored with the match.
  matchedText?: string | null;
  // SWEEP.md section 7: how sure the scoring model was about qualityScore
  // (see ingestion's QualityConfidence docstring). 'low' sets the existing
  // ⚠ Review chip and the "Needs review" filter via isFlaggedDiffEntry --
  // there is deliberately no separate confidence UI surface. Absent for
  // BASELINE, for a manually-added entry, and for any job persisted before
  // this field existed.
  qualityConfidence?: 'high' | 'medium' | 'low' | null;
  // CR-7d rescore: true from the moment a description edit invalidates the
  // score above until a successful rescore clears it -- the last-known
  // numbers are KEPT (never zeroed), only their freshness is in question.
  // See QualityGauge's Stale rendering.
  qualityStale?: boolean;
  childType?: string | null;
  excluded?: boolean;
  // Advisory "reviewer has checked this" flag -- see JobsService.setDiffEntriesReviewed.
  reviewed?: boolean;
  isManual?: boolean;
  traceLinks?: {
    sourceLocalId: string;
    referenceName: string;
    displayName: string;
    targetKind: 'intraJob' | 'crossJob';
    targetLocalId?: string;
    targetCustomerId?: string;
    resolvedAdoId?: number;
    resolutionStatus: 'resolved' | 'unresolved' | 'pending' | 'needs_choice' | 'skipped';
    origin?: 'customer_code' | 'existing_item';
    candidates?: CustomerCandidate[];
    lookup?: 'not_found' | 'failed';
  }[];
  // An item that already exists: the Customer ID field this project holds, and the value the reviewer chose to write into it if it is empty.
  customerIdField?: string;
  customerIdFill?: { value: string };
  // Document provenance -- computed server-side (pipeline.worker.ts) and
  // shipped on every entry, but never rendered anywhere in the frontend
  // until now (see NodeDetailPanel's Sources block). null for manually-added
  // entries (addDiffEntry), which have no source document position.
  sourceRef?: {
    documentPath: string;
    startOffset: number;
    endOffset: number;
    page: number | null;
    // See sourceRef.ts's SourceRefLike for what each of these means --
    // same shape, just duplicated here since DryRunDiffEntry doesn't import
    // that type. Optional/nullable so an entry from before Phase 5 (or a
    // manually-added one) renders identically to today.
    sectionPath?: string[];
    pageEnd?: number | null;
    pageProvenance?: string | null;
    sheet?: string | null;
    row?: number | null;
  } | null;
  // Which JobFigureFile row(s) (see orchestrator's DryRunDiffEntry.figureIds
  // doc comment) this entry's description cited -- lets NodeDetailPanel show
  // this entry's OWN referenced figure(s) inline (thumbnail + caption +
  // manual "Upload to ADO" action), distinct from FigureDescriptions'
  // document-wide list of every figure in the source file. Empty/absent for
  // an entry whose description didn't reference any figure, or a manually-
  // added entry (addDiffEntry), which has no source document position at
  // all.
  figureIds?: string[];
  // Sibling of figureIds for tables -- same "folded into this node's
  // description" relationship, but a table's content already renders as a
  // real HTML <table> via DescriptionMarkdown, so there is no image/upload
  // treatment for these, only an id chip (NodeDetailPanel's Sources block).
  tableIds?: string[];
  // Each table written into `description` by a canonical reading, by table id (its exact HTML): what "Move to…" on a table moves.
  tableHtml?: Record<string, string>;
  // Figures folded into this node whose caption failed/was dropped (vision
  // disabled, the vision call failed, or the model found no technical
  // content) -- DISJOINT from figureIds: a given figure id appears in
  // exactly one of the two lists, never both. Rendered as a visually
  // distinct amber chip (NodeDetailPanel) so a reviewer can see a figure was
  // captured but silently contributed nothing to this item's description,
  // instead of that gap being invisible.
  uncaptionedFigureIds?: string[];
  // SUBSET of uncaptionedFigureIds -- the figures among that list the vision
  // model judged insignificant/decorative rather than a genuine vision-call
  // failure (see orchestrator's DryRunDiffEntry.insignificantFigureIds doc
  // comment). NodeDetailPanel uses this to split the uncaptioned-figure chip
  // rendering into two distinct treatments.
  insignificantFigureIds?: string[];
  // Figures the server will attach automatically (see attachFigureIdsOf). Absent on responses that predate it.
  attachFigureIds?: string[];
  // Figures the reviewer chose not to attach. They stay in their normal lists but are not in attachFigureIds.
  detachedFigureIds?: string[];
}

interface FlatRow {
  entry: DryRunDiffEntry;
  depth: number;
  hasChildren: boolean;
  // Ancestor localIds, root-first -- lets the collapse filter below hide a
  // row when ANY ancestor (not just its immediate parent) is collapsed.
  ancestorIds: string[];
  // Generic, always-present per-row reference (e.g. "1.2.3") -- purely a
  // function of this row's OWN position among its siblings and its
  // parent's index, computed fresh from the CURRENT tree shape on every
  // render. Deliberately unrelated to entry.customerId (a per-Requirement,
  // document-derived source reference -- see WorkItemNode.customer_id's
  // own docstring, ingestion side): this index exists purely so a reviewer
  // can point at/search for a specific row, applies uniformly to every
  // node type (Epic/Feature/Requirement alike), and stays correct
  // regardless of how (or whether) the source document itself is
  // numbered -- a drag-and-drop move, an exclude, or a new child added
  // mid-review all naturally renumber it on the next render, with no
  // separate recompute step.
  index: string;
}

function buildFlatRows(entries: DryRunDiffEntry[]): FlatRow[] {
  const byParent = groupByParent(entries);
  const rows: FlatRow[] = [];
  function visit(parentKey: string | null, depth: number, ancestorIds: string[], parentIndex: string): void {
    const siblings = byParent.get(parentKey) ?? [];
    siblings.forEach((entry, position) => {
      const hasChildren = byParent.has(entry.localId);
      const index = parentIndex ? `${parentIndex}.${position + 1}` : `${position + 1}`;
      rows.push({ entry, depth, hasChildren, ancestorIds, index });
      visit(entry.localId, depth + 1, [...ancestorIds, entry.localId], index);
    });
  }
  visit(null, 0, [], '');
  return rows;
}

// Shared, lazily-created 1x1 canvas used purely for text-metrics
// measurement -- CanvasRenderingContext2D.measureText() computes glyph
// width from font metrics without ever touching layout, unlike the
// DOM-append + getBoundingClientRect() approach this replaced (a forced
// synchronous reflow PER measured string). One canvas, created once,
// reused for every column-width recompute -- never appended to the DOM at
// all.
let measurerCanvasContext: CanvasRenderingContext2D | null | undefined;
function getMeasurerContext(): CanvasRenderingContext2D | null {
  if (measurerCanvasContext !== undefined) return measurerCanvasContext;
  measurerCanvasContext = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  return measurerCanvasContext;
}

// letterSpacing is Canvas2D Level 2 (supported in every browser this app
// targets -- Chromium/Firefox/Safari all shipped it years ago); omitting
// it on an unsupported engine just measures very slightly narrower text,
// never wider, so a stale/absent value can only ever make a column too
// narrow by a sub-pixel amount, not clip real content.
function measureTextWidth(text: string, font: string, letterSpacing?: string): number {
  const ctx = getMeasurerContext();
  if (!ctx) return 0;
  ctx.font = font;
  if (letterSpacing !== undefined && 'letterSpacing' in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = letterSpacing;
  }
  return ctx.measureText(text).width;
}

// Resolves a CSS custom property's real computed value ONCE (not once per
// measured string) -- canvas's `font` property cannot resolve a raw
// `var(--font-mono)` token itself, unlike a real DOM element's style.
function resolveCssVar(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

// Index column width is measured from the real content, not guessed -- a
// fixed pixel value fits "3.2.1" but clips "3.2.1.10" the moment a branch
// grows past 9 siblings. Since react-window renders each row as an
// independent absolutely-positioned element (not siblings in one CSS
// Grid), the column can't self-size via `grid-template-columns: auto`
// across rows -- it has to be measured once from every row's own computed
// index and applied as a CSS custom property on a shared ancestor, which
// every row then reads via `var(--index-w)`.
function useIndexColumnWidth(rows: FlatRow[]): number {
  return useMemo(() => {
    const fontFamily = resolveCssVar('--font-mono', 'monospace');
    const font = `12px ${fontFamily}`;
    let widest = 0;
    for (const row of rows) {
      widest = Math.max(widest, measureTextWidth(row.index, font, '-0.02em'));
    }
    return widest > 0 ? Math.ceil(widest) + 18 : FALLBACK_INDEX_WIDTH;
  }, [rows]);
}

// Confirmed real bug (screenshot): the Status column's fixed 108px was
// sized for "New", not for the widest real label this column ever
// renders -- "Near-duplicate of WI-123456" clips mid-word. Same fix shape
// as useIndexColumnWidth above: react-window renders each row as an
// independent absolutely-positioned element, so the column can't
// self-size via `grid-template-columns: auto` across rows -- measured
// once from every entry's real label and applied as a CSS custom
// property every row reads via `var(--status-w)`.
function useStatusColumnWidth(entries: DryRunDiffEntry[]): number {
  return useMemo(() => {
    // No font-family in the original measurer's own inline style --
    // it inherited body's own font-sans (index.css's `body { @apply
    // ... font-sans }`), which this now resolves explicitly since canvas
    // has no ambient inheritance to fall back on.
    const fontFamily = resolveCssVar('--font-sans', 'sans-serif');
    const font = `600 12px ${fontFamily}`;
    let widest = 0;
    for (const entry of entries) {
      // A plain new item draws no pill (ActionBadge hideNew), so it reserves no width: only labels that are really drawn are measured.
      if (!(entry.action === 'create' && entry.duplicateOf?.existingAdoId == null)) widest = Math.max(widest, measureTextWidth(actionLabel(entry), font));
      // R7: a new item's criteria chip sits in this column (it is about what the write will carry), and it is the only mark there on
      // such a row, so the column is as wide as the widest of the two, measured from this job's rows only.
      const criteria = criteriaChipLabel(entry);
      if (criteria && criteriaInStatusColumn(entry)) widest = Math.max(widest, measureTextWidth(criteria, font));
    }
    // Chip's own horizontal padding+border (px-2 + 1px border each side =
    // 18px) plus a small buffer so text never sits flush against the
    // pill's edge.
    // Nothing drawn in any row: the column takes no width and its header goes with it, so titles get the room.
    return widest > 0 ? Math.ceil(widest) + 18 + 8 : 0;
  }, [entries]);
}

// The business-impact chip's text, or null when the row has no drafted impact (only a new Requirement is written, so only it shows one).
function impactChipLabel(entry: DryRunDiffEntry): string | null {
  if (entry.action !== 'create' || !entry.impact) return null;
  return entry.impactAccepted ? 'impact accepted' : 'impact to review';
}

// The criteria chip's text, or null when the row has no criteria proposal (a "needs input" note is not one).
function criteriaChipLabel(entry: DryRunDiffEntry): string | null {
  if (entry.action !== 'create' || entry.proposal?.kind !== 'criteria') return null;
  return entry.proposalAccepted ? 'criteria accepted' : 'criteria to review';
}

// Desktop (R7): a new item's Status cell is otherwise empty ("New" is not drawn), so its criteria chip moves there instead of squeezing the
// title. A matched new item already shows "New, matched WI-n" in Status, so its chip stays on the title line: one mark per Status cell.
function criteriaInStatusColumn(entry: DryRunDiffEntry): boolean {
  return entry.action === 'create' && entry.duplicateOf?.existingAdoId == null;
}

// Shared grid template for both the sticky header and every data row --
// guarantees pixel-exact column alignment (a single source of truth, not
// two hand-kept-in-sync definitions). grip / exclude / index / elastic
// item / status / flags / details-button.
// Flags column widened from 60px -- it used to fit only the issue-count and
// trace-link-count chips; a table-count and a combined figure-count chip
// (Phase 5 provenance work) can now both show alongside them on the same
// row.
// DESIGN.md §11.5 -- the grip track is a CSS custom property, not a forked
// copy of this template string, so the header and every row stay driven by
// this ONE literal regardless of whether the current job can be moved
// (diff_ready) or not. `--grip-w` is set to 0px (not omitted) on the same
// wrapper that already carries `--index-w`/`--status-w` when canMove is
// false, so columns still line up pixel-for-pixel either way.
const GRID_TEMPLATE_COLUMNS = 'var(--diff-cols)';
// Below md a row is two lines in a 3-track grid: checkbox | item (type glyph, then title above and the status/flags line beneath) | details. The drag grip
// (pointer-only), Index and Flags columns are dropped outright; the details dialog still carries their facts. The wrapper's tailwind class
// picks which template `--diff-cols` holds.
const WIDE_COLUMNS = '[--diff-cols:var(--grip-w,20px)_32px_var(--index-w,44px)_minmax(0,1fr)_var(--status-w,108px)_56px_100px_36px]';
const NARROW_TEMPLATE = '[--diff-cols:32px_minmax(0,1fr)_44px]';
const NARROW_COLUMNS = `max-md:${NARROW_TEMPLATE}`;
const WIDE_ONLY = 'max-md:hidden';
// A tree narrower than TWO_LINE_BELOW_TREE_PX is laid out like a phone whatever the window is, so the template and the dropped cells follow `narrow`, not only the md breakpoint.
const columnsFor = (narrow: boolean): string => (narrow ? NARROW_TEMPLATE : `${WIDE_COLUMNS} ${NARROW_COLUMNS}`);
const wideOnly = (narrow: boolean): string => (narrow ? 'hidden' : WIDE_ONLY);
// react-window's scrolling element. A browser makes a scrollable region a keyboard stop of its own; the tree container already is the one stop
// (it moves the selection with the arrow keys and scrolls the list), so this one is taken out. Module level, so its identity never changes.
// It is the direct child of the role="tree" container, and a tree may only own treeitems and groups (axe aria-required-children): it is the
// group that holds the rows.
const ListScroller = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(function ListScroller(props, ref) {
  return <div ref={ref} role="group" tabIndex={-1} {...props} />;
});
// The DOM id of a row, which the tree names in aria-activedescendant (focus stays on the tree while the arrow keys move the selection).
const rowDomId = (prefix: string, localId: string): string => `${prefix}-row-${encodeURIComponent(localId)}`;
const TREE_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'Enter']);

// DESIGN.md §11.5 -- drag-and-drop is scoped to short, in-viewport moves;
// MoveToPicker (a separate component, not part of this file) is the stated
// path for anything requiring a scroll. Dropping in the top/bottom quarter
// of a row reorders as a sibling; the middle half reparents inside it.
const DROP_EDGE_FRACTION = 0.25;

type DropPosition = 'inside' | 'before' | 'after';

// Real bug fixed by switching to @dnd-kit/core (user-reported, live): native
// HTML5 drag-and-drop starts/continues a row-move gesture only when the
// BROWSER'S OWN drag arbitration lets it -- it silently loses to text
// selection over long titles, and to a native <img>/<a> drag the instant the
// pointer is over an icon or a link, no matter what this component does
// (`user-select: none`/`draggable={false}` narrowed but never closed the
// gap: "only the grip icon works reliably" was the exact symptom). dnd-kit's
// MouseSensor drives the whole gesture from mousedown/mousemove/mouseup
// instead of the browser's native dragstart/dragover/drop events,
// so none of that native-element arbitration is ever in the loop -- grabbing
// anywhere on the row (still guarded against interactive children below) is
// reliable everywhere, matching the approved mockup's own "grab anywhere"
// behavior.
function computeDropPosition(
  activeRect: { top: number; height: number },
  overRect: { top: number; height: number },
): DropPosition {
  const activeCenter = activeRect.top + activeRect.height / 2;
  const relative = overRect.height > 0 ? (activeCenter - overRect.top) / overRect.height : 0.5;
  if (relative < DROP_EDGE_FRACTION) return 'before';
  if (relative > 1 - DROP_EDGE_FRACTION) return 'after';
  return 'inside';
}

export interface DiffTreeMoveInput {
  parentLocalId: string | null;
  anchorLocalId?: string | null;
  placement?: 'before' | 'after';
}

export function DiffTree({
  entries,
  selectedId,
  onSelect,
  onOpenDetails,
  filterAction,
  filterText,
  filterFlaggedOnly = false,
  focusNodeIds,
  reasonByLocalId,
  onToggleExclude,
  typeCatalog,
  categoryLabels,
  orgUrl,
  project,
  onMove,
  canMove,
  writtenAdoIds,
  rowNotes,
  jumpRequest,
  collapseRequest,
  treeElementRef,
}: {
  entries: DryRunDiffEntry[];
  // Azure DevOps id of each item already written, by localId (a finished or partly written job). Shown as a link in the Status column.
  writtenAdoIds?: Record<string, number>;
  // Quiet words a row adds after its marks, by localId ("Spelling fixed", "Accepted without ID"), from the job's reading and warnings.
  rowNotes?: Record<string, string[]>;
  // Explicit jump trigger from outside the tree (scrolls and expands ancestors only when requested).
  jumpRequest?: { localId: string; seq: number } | null;
  // "Expand all" / "Collapse all" from outside the tree (the More menu). Acted on once per `seq`, like jumpRequest.
  collapseRequest?: { mode: 'expand' | 'collapse'; seq: number } | null;
  // Exposes the focusable role="tree" container so closed dialogs can restore focus if the opener row virtualized out.
  treeElementRef?: React.RefObject<HTMLDivElement | null>;
  selectedId: string | null;
  onSelect: (localId: string) => void;
  // Opens the details dialog for a node -- distinct from onSelect (which
  // just moves the lightweight selection cursor, e.g. via arrow keys)
  // since a row click/Enter and the explicit details button both need to
  // trigger the SAME dialog-open behavior. Falls back to onSelect when
  // omitted so existing callers/tests that only care about selection are
  // unaffected.
  onOpenDetails?: (localId: string) => void;
  filterAction: string | null;
  filterText: string;
  // Isolates flagged rows (see isFlaggedDiffEntry) -- ANDed with
  // filterAction/filterText, a separate filter dimension from action-type
  // filtering, not a value inside filterAction's own vocabulary.
  filterFlaggedOnly?: boolean;
  // Restricts the tree to one integrity warning's affected items (see
  // JobDetail's focusWarning) -- ANDed with the filters above. A Set of
  // localIds; undefined means no warning focus.
  focusNodeIds?: Set<string>;
  // Why each focused row is listed (the warning kind's short chip label,
  // its explanation, and its group colour). Rendered as a chip after the
  // title, only while a warning is focused.
  reasonByLocalId?: Record<string, { chip: string; tip: string; group: ReasonTone }>;
  onToggleExclude: (localId: string, excluded: boolean) => void;
  // Real per-project work-item-type colors/icons, when available (see
  // useWorkItemTypeCatalog) -- undefined falls back to WorkItemTypeBadge's
  // own hardcoded color map. Keyed by the project's REAL ADO type name
  // (e.g. 'User Story'), not by category -- see categoryLabels below.
  typeCatalog?: Record<string, WorkItemTypeCatalogEntry>;
  // Category ('Epic'/'Feature'/'Requirement', what entry.type always holds)
  // -> this project's real ADO type name. Pre-existing bug this fixes:
  // typeCatalog is keyed by real name, so indexing it directly by
  // entry.type silently missed on every non-CMMI project (where the
  // category and the real name differ, e.g. 'Requirement' vs 'User
  // Story') and fell back to WorkItemTypeBadge's hardcoded colors.
  // Undefined falls back to the identity map (CMMI-shaped labels).
  categoryLabels?: Record<'Epic' | 'Feature' | 'Requirement', string>;
  // Turns a "Links to WI-####"/"Near-duplicate of WI-####" ActionBadge
  // into a real link to that item in Azure DevOps -- see ActionBadge's own
  // doc comment. Undefined/null (e.g. logged out) falls back to the
  // plain, non-linked chip.
  orgUrl?: string | null;
  // The job's team project (areaPath's first `\`-delimited segment) --
  // see buildWorkItemUrl's own docstring for why this matters.
  project?: string | null;
  // DESIGN.md §11.5 -- reparent/reorder. Omitted (or canMove false) hides
  // the grip track entirely and disables dragging; the column still lines
  // up (--grip-w collapses to 0px) rather than shifting every other column.
  onMove?: (localId: string, input: DiffTreeMoveInput) => void;
  canMove?: boolean;
}): React.ReactElement {
  // Collapsed parent nodes -- purely a display concern (not lifted to
  // JobDetail), so toggling one never touches the diff data itself.
  // Starts with every Feature id collapsed (hiding its Requirement
  // children) except the first one that has children, so a large
  // document's tree reads as an outline with one open example, not a
  // wall of leaf text -- Epics stay expanded so their Features are
  // visible immediately. Computed once, from the entries this component
  // mounted with; toggling never re-derives it.
  const belowMd = useMediaQuery(BELOW_MD);
  const [heightRef, listHeight, treeWidth] = useContainerHeight();
  const narrow = belowMd || (treeWidth > 0 && treeWidth < TWO_LINE_BELOW_TREE_PX);
  const treeDomId = useId();
  // Read once per breakpoint change, not on every render (drag-move re-renders would each force a style read).
  const rowHeight = useMemo(() => (narrow ? narrowRowHeight() : ROW_HEIGHT), [narrow]);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => {
    const parents = new Set(entries.map((entry) => entry.parentLocalId));
    // The first Feature that has children stays open, so a reviewer sees real Requirements on arrival; every other Feature starts collapsed.
    // So do the Features nested inside it, down to its Requirements: with "2 Power Requirements > 2.1 Input Power > REQ-001" the
    // requirements (and their Customer IDs) were two closed levels away.
    const firstOpen = entries.find((entry) => entry.type === 'Feature' && parents.has(entry.localId))?.localId;
    const open = new Set<string>(firstOpen ? [firstOpen] : []);
    let grew = true;
    while (grew) {
      grew = false;
      for (const entry of entries) {
        if (entry.type === 'Feature' && !open.has(entry.localId) && entry.parentLocalId && open.has(entry.parentLocalId) && parents.has(entry.localId)) {
          open.add(entry.localId);
          grew = true;
        }
      }
    }
    return new Set(entries.filter((entry) => entry.type === 'Feature' && !open.has(entry.localId)).map((entry) => entry.localId));
  });

  const isFiltering = !!filterAction || !!filterText || filterFlaggedOnly || !!focusNodeIds;

  // Unfiltered/uncollapsed rows -- kept separate from `rows` below so the
  // selectedId-driven effects further down can find a target's real
  // ancestorIds regardless of current collapse state (that's the whole
  // point: discovering which ancestors need to be UNcollapsed).
  const allRows = useMemo(() => buildFlatRows(entries), [entries]);

  // Expand and collapse are instant for the rows; only the chevron turns (DESIGN.md section 8.3). The rows are virtualised
  // and a disclosure is a frequent action, so no row motion.
  const toggleCollapsed = useCallback((localId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(localId)) next.delete(localId);
      else next.add(localId);
      return next;
    });
  }, []);

  const rows = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    return allRows.filter((row) => {
      if (!matchesDiffFilter({ action: row.entry.action, title: row.entry.title, index: row.index, customerId: row.entry.customerId }, filterAction, query)) return false;
      if (filterFlaggedOnly && (isNotCreated(row.entry) || !isFlaggedDiffEntry(row.entry))) return false;
      if (focusNodeIds && !focusNodeIds.has(row.entry.localId)) return false;
      // A search/filter in progress auto-expands -- hiding a real match
      // under a collapsed ancestor would look like the filter silently
      // missed it. Collapse state only applies when browsing unfiltered.
      if (isFiltering) return true;
      return !row.ancestorIds.some((ancestorId) => collapsedIds.has(ancestorId));
    });
  }, [allRows, filterAction, filterText, filterFlaggedOnly, focusNodeIds, isFiltering, collapsedIds]);

  const indexColumnWidth = useIndexColumnWidth(allRows);
  const statusColumnWidth = useStatusColumnWidth(entries);

  const listRef = useRef<FixedSizeList>(null);


  function openDetails(localId: string): void {
    (onOpenDetails ?? onSelect)(localId);
  }

  // Real gap this closes (user-reported): a "jump to node" action from
  // outside the tree (e.g. CollapsibleWarnings' "Review item ->") only ever
  // set `selectedId` -- if the target row's ancestor chain happened to be
  // collapsed, it never rendered at all, so the jump looked like it did
  // nothing. Expands every collapsed ancestor of `selectedId` found in the
  // FULL (unfiltered/uncollapsed) row list; a no-op when nothing needs
  // expanding (e.g. arrow-key navigation between already-visible rows).
  useEffect(() => {
    if (!selectedId) return;
    const target = allRows.find((row) => row.entry.localId === selectedId);
    if (!target || target.ancestorIds.length === 0) return;
    setCollapsedIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const ancestorId of target.ancestorIds) {
        if (next.delete(ancestorId)) changed = true;
      }
      return changed ? next : prev;
    });
  }, [selectedId, allRows]);

  // Scrolls the selected row into view. Depends on `rows` (not just
  // `selectedId`) so this re-runs with the FINAL post-expansion index once
  // the effect above finishes uncollapsing an ancestor -- using `rows` from
  // this same render would still reflect the stale, pre-expansion filtered
  // list and could scroll to the wrong position or find nothing at all.
  //
  // Real gap this closes (user-reported): `rows` also changes identity on
  // every collapse/expand toggle (collapsedIds is one of its own memo deps,
  // see `rows`' own useMemo above) even when `selectedId` hasn't changed at
  // all -- collapsing/expanding an Epic elsewhere in the tree re-ran this
  // effect and yanked the viewport to re-center whatever row was last
  // selected, nowhere near the chevron the user just clicked (the chevron's
  // own handler deliberately calls stopPropagation and never touches
  // selectedId -- see its onClick below). `lastScrolledIdRef` makes this
  // effect fire once per REAL selection change, not once per `rows`
  // identity change: the early return on `index === -1` deliberately leaves
  // the ref unset, so the second render (once the ancestor-expand effect
  // above finishes uncollapsing) still performs the scroll for a genuinely
  // new selection.
  const lastScrolledIdRef = useRef<string | null>(null);
  const lastJumpSeqRef = useRef<number>(0);
  // Every branch open, or every item that has children closed. Rows are virtualised, so this only changes which rows exist.
  const lastCollapseSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!collapseRequest || collapseRequest.seq === lastCollapseSeqRef.current) return;
    lastCollapseSeqRef.current = collapseRequest.seq;
    setCollapsedIds(collapseRequest.mode === 'expand' ? new Set() : new Set(allRows.filter((row) => row.hasChildren).map((row) => row.entry.localId)));
  }, [collapseRequest, allRows]);
  useEffect(() => {
    if (!jumpRequest || jumpRequest.seq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = jumpRequest.seq;
    lastScrolledIdRef.current = null;
    const target = allRows.find((row) => row.entry.localId === jumpRequest.localId);
    if (!target || target.ancestorIds.length === 0) return;
    setCollapsedIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const ancestorId of target.ancestorIds) {
        if (next.delete(ancestorId)) changed = true;
      }
      return changed ? next : prev;
    });
  }, [jumpRequest, allRows]);
  // Leaving a filter: the filtered view showed the selected row with every ancestor open, but the unfiltered tree keeps its own
  // collapse state, so the row could sit under a closed branch or far from where the filtered list had it. Open its ancestors and
  // forget the last scroll so the effect below brings it into view in its real place. Declared before that effect so it runs first.
  const wasFilteringRef = useRef(isFiltering);
  useEffect(() => {
    const leftFilter = wasFilteringRef.current && !isFiltering;
    wasFilteringRef.current = isFiltering;
    if (!leftFilter || !selectedId) return;
    lastScrolledIdRef.current = null;
    const target = allRows.find((row) => row.entry.localId === selectedId);
    if (!target || target.ancestorIds.length === 0) return;
    setCollapsedIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const ancestorId of target.ancestorIds) {
        if (next.delete(ancestorId)) changed = true;
      }
      return changed ? next : prev;
    });
  }, [isFiltering, selectedId, allRows]);
  useEffect(() => {
    if (!selectedId) {
      lastScrolledIdRef.current = null;
      return;
    }
    if (lastScrolledIdRef.current === selectedId) return;
    const index = rows.findIndex((row) => row.entry.localId === selectedId);
    if (index === -1) return;
    lastScrolledIdRef.current = selectedId;
    listRef.current?.scrollToItem(index, 'center');
  }, [selectedId, rows]);

  // The tree's keys (WAI-ARIA tree pattern, DESIGN.md §13): ArrowUp/ArrowDown move selection between currently-VISIBLE rows (post
  // filter/collapse), Home/End to the first/last of them, ArrowRight expands a closed parent or else steps to its first child,
  // ArrowLeft collapses an open parent or else steps to the parent. Enter opens item details for the selected row. Skip when the
  // keypress originated in child inputs, links, selects, or row action buttons so native keys still work normally there.
  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (!TREE_KEYS.has(event.key)) return;
    if (rows.length === 0) return;
    const target = event.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'BUTTON' || target.tagName === 'TEXTAREA' || target.tagName === 'A') return;
    if (event.key === 'Enter') {
      const current = rows.find((row) => row.entry.localId === selectedId);
      if (!current) return;
      event.preventDefault();
      openDetails(current.entry.localId);
      return;
    }
    event.preventDefault();
    const currentIndex = rows.findIndex((row) => row.entry.localId === selectedId);
    const current = currentIndex === -1 ? undefined : rows[currentIndex];
    // Collapse state applies only while browsing unfiltered (see `rows`), the same rule the disclosure follows.
    const canToggle = !!current && current.hasChildren && !isFiltering;
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowDown':
        nextIndex = Math.min(rows.length - 1, currentIndex + 1);
        break;
      case 'ArrowUp':
        nextIndex = Math.max(0, currentIndex === -1 ? 0 : currentIndex - 1);
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = rows.length - 1;
        break;
      case 'ArrowRight':
        if (!current) return;
        if (canToggle && collapsedIds.has(current.entry.localId)) {
          toggleCollapsed(current.entry.localId);
          return;
        }
        // Children are drawn right after their parent, so the first child is the next visible row.
        if (rows[currentIndex + 1]?.entry.parentLocalId !== current.entry.localId) return;
        nextIndex = currentIndex + 1;
        break;
      default: {
        // ArrowLeft
        if (!current) return;
        if (canToggle && !collapsedIds.has(current.entry.localId)) {
          toggleCollapsed(current.entry.localId);
          return;
        }
        const parentIndex = rows.findIndex((row) => row.entry.localId === current.entry.parentLocalId);
        if (parentIndex === -1) return;
        nextIndex = parentIndex;
      }
    }
    onSelect(rows[nextIndex].entry.localId);
    listRef.current?.scrollToItem(nextIndex);
  }

  // Each visible row's place among its visible siblings (aria-posinset/aria-setsize): the virtualized list mounts only a few rows,
  // so the browser cannot count them itself.
  const siblingPositions = useMemo(() => {
    const byParent = new Map<string | null, string[]>();
    for (const row of rows) {
      const siblings = byParent.get(row.entry.parentLocalId) ?? [];
      siblings.push(row.entry.localId);
      byParent.set(row.entry.parentLocalId, siblings);
    }
    const positions = new Map<string, { posInSet: number; setSize: number }>();
    for (const siblings of byParent.values()) {
      siblings.forEach((localId, index) => positions.set(localId, { posInSet: index + 1, setSize: siblings.length }));
    }
    return positions;
  }, [rows]);

  // Category ('Epic'/'Feature'/'Requirement') -> this project's real ADO
  // type name, for the WorkItemTypeBadge lookup below. Fails open to the
  // identity map so an unresolved catalog still shows CMMI-shaped labels
  // rather than crashing.
  const realTypeName = useCallback(
    (category: string): string => categoryLabels?.[category as 'Epic' | 'Feature' | 'Requirement'] ?? category,
    [categoryLabels],
  );

  // ---------------------------------------------------------------------
  // DESIGN.md §11.5 -- reparent/reorder via @dnd-kit/core. Scoped to short,
  // in-viewport moves (see DROP_EDGE_FRACTION above); MoveToPicker is the
  // supported path for anything crossing a scroll boundary.
  // ---------------------------------------------------------------------

  const byLocalId = useMemo(() => new Map(entries.map((entry) => [entry.localId, entry])), [entries]);
  // A new Feature above an item that already exists is joined to it by an Affects link, which that existing item carries (owner decision 2026-12-17):
  // the Feature's own row says so, by the item's number, so the link is visible where it will be written from.
  const existingAffectsOf = useMemo(() => {
    const map = new Map<string, number[]>();
    for (const entry of entries) {
      for (const link of entry.traceLinks ?? []) {
        if (link.origin !== 'existing_item' || link.resolvedAdoId == null) continue;
        const ids = map.get(link.sourceLocalId) ?? [];
        if (!ids.includes(link.resolvedAdoId)) map.set(link.sourceLocalId, [...ids, link.resolvedAdoId]);
      }
    }
    return map;
  }, [entries]);

  // Shared with NodeDetailPanel's own keyboard-accessible "Move to..."
  // control (frontend/src/lib/moveValidation.ts) -- one validity rule for
  // both UI entry points, not two independently-drifting copies.
  const moveValidationReason = useCallback(
    (dragId: string, targetParentId: string | null) => sharedMoveValidationReason(entries, byLocalId, dragId, targetParentId),
    [entries, byLocalId],
  );

  // Ancestor chain has an excluded node above (not the entry itself) --
  // confirm()'s isExcluded() walks this exact chain server-side and drops
  // the whole subtree silently. Surfaced, not blocked (DESIGN.md §11.5).
  function hasExcludedAncestor(entry: DryRunDiffEntry): boolean {
    let cursor = entry.parentLocalId ? byLocalId.get(entry.parentLocalId) : undefined;
    while (cursor) {
      if (cursor.excluded) return true;
      cursor = cursor.parentLocalId ? byLocalId.get(cursor.parentLocalId) : undefined;
    }
    return false;
  }

  // Headings the write leaves out because everything under them already exists (utils/reviewQueue.ts).
  const coveredHeadings = useMemo(() => coveredHeadingIds(entries), [entries]);

  const sensors = useSensors(
    // MouseSensor, not PointerSensor -- this is a desktop reviewer tool
    // (touch input was never supported by the native HTML5 DnD this
    // replaced either), and mouse events give the same native-arbitration-
    // free pointer-driven gesture PointerSensor would, without pulling in
    // pointer-capture/touch-cancellation edge cases this app doesn't need.
    // A 4px activation threshold, not the bare mousedown, is what starts a
    // real drag -- this doubles as the click/drag disambiguation a plain
    // onClick handler needs (a genuine click never moves the pointer 4px,
    // so it never activates a drag at all).
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
  );
  const [dragSourceId, setDragSourceId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; position: DropPosition } | null>(null);
  // Set to the row a drag ended OVER (self-drop included) so that row's own
  // onClick can ignore the click a browser may still fire when pointerdown
  // and pointerup land on the same element -- cleared on the next click.
  // Keyed by localId, not a bare boolean (CR: reparent review fix, carried
  // over from the native-DnD implementation this replaced) -- a bare
  // boolean suppressed the NEXT click on ANY row, not just the one the drag
  // ended over.
  const justCompletedDragRef = useRef<string | null>(null);

  function handleDragStart(event: DragStartEvent): void {
    setDragSourceId(String(event.active.id));
    setDropTarget(null);
  }

  function handleDragMove(event: DragMoveEvent): void {
    const { active, over } = event;
    if (!over) {
      setDropTarget(null);
      return;
    }
    const targetId = String(over.id);
    if (targetId === String(active.id)) {
      setDropTarget(null);
      return;
    }
    const activeRect = active.rect.current.translated ?? active.rect.current.initial;
    if (!activeRect) return;
    const position = computeDropPosition(activeRect, over.rect);
    setDropTarget((prev) => (prev?.id === targetId && prev.position === position ? prev : { id: targetId, position }));
  }

  function handleDragEnd(event: DragEndEvent): void {
    const dragId = String(event.active.id);
    setDragSourceId(null);
    setDropTarget(null);
    // Computed fresh from THIS event, not from the dropTarget state
    // onDragMove maintains for visual feedback -- dnd-kit's own onDragMove
    // callback reads `over` through an internal ref that trails the real
    // collision result by one render (confirmed empirically: its `over`
    // still pointed at the row the drag STARTED on, one tick after
    // collision detection had already resolved the real target), so
    // dropTarget is fine for a highlight a human never notices lagging by
    // one mousemove, but not precise enough to decide the actual move.
    // onDragEnd's own event.over/event.active.rect, by contrast, are
    // correct at the moment the mouse is released.
    const over = event.over;
    if (!over) return;
    const targetLocalId = String(over.id);
    justCompletedDragRef.current = targetLocalId;
    if (targetLocalId === dragId) return;
    const targetEntry = byLocalId.get(targetLocalId);
    if (!targetEntry) return;
    const activeRect = event.active.rect.current.translated ?? event.active.rect.current.initial;
    if (!activeRect) return;
    const position = computeDropPosition(activeRect, over.rect);
    const targetParentId = position === 'inside' ? targetLocalId : targetEntry.parentLocalId;
    if (moveValidationReason(dragId, targetParentId)) return;
    if (position === 'inside') {
      onMove?.(dragId, { parentLocalId: targetParentId });
    } else {
      onMove?.(dragId, { parentLocalId: targetParentId, anchorLocalId: targetLocalId, placement: position });
    }
  }

  function handleDragCancel(): void {
    setDragSourceId(null);
    setDropTarget(null);
  }

  return (
    <div
      className={columnsFor(narrow)}
      style={
        {
          '--index-w': `${indexColumnWidth}px`,
          '--status-w': `${statusColumnWidth}px`,
          '--grip-w': canMove ? '20px' : '0px',
        } as React.CSSProperties
      }
    >
      {/* Sticky header row -- shares GRID_TEMPLATE with every data row below
          so columns always line up exactly. */}
      <div
        className={cn('grid items-center gap-2.5 border-b border-hairline bg-surface-alt px-3.5 py-1.5 max-md:gap-1.5', LABEL_MICRO, 'text-ink-2')}
        style={{ gridTemplateColumns: GRID_TEMPLATE_COLUMNS }}
      >
        <span className={wideOnly(narrow)} />
        {/* The box in each row means "will be written" (owner decision, 2026-11-25); said once here so it is not read as "approved". */}
        <span className="text-center">Write</span>
        <span className={cn('text-right', wideOnly(narrow))}>Index</span>
        <span>Item</span>
        <span className={cn('flex items-center gap-1 overflow-hidden', wideOnly(narrow))}>
          {statusColumnWidth > 0 && <>Status
          <InfoTip content="What will happen to this item when you write to Azure DevOps. No pill means New (written to Azure DevOps for the first time). A pill means: Links to an existing WI-#### (reused, nothing new written, and it keeps its existing Azure DevOps parent regardless of where you place it in this tree), or Near-duplicate of an existing item (skipped, same parent-keeping rule). On a new item, 'criteria to review' or 'criteria accepted' says whether its proposed acceptance criteria will be written with it." /></>}
        </span>
        <span className={cn('flex items-center justify-center gap-1', wideOnly(narrow))}>
          Quality
          <InfoTip content="The item's overall grade: the plain average of its category grades, each conditions met ÷ conditions judged. A red border means a condition is not met (the item is in Check); a dash means nothing could be graded yet. Open the item for each category." />
        </span>
        <span className={cn('flex items-center justify-end gap-1', wideOnly(narrow))}>
          Flags
          <InfoTip content="Quick counts for this item: a flag means the item needs your review (hover for why), a triangle shows how many quality issues were found (open the item for details), a link icon shows how many trace links it has, a table icon shows how many tables fed it, and an image icon shows how many figures fed it (amber when one or more of those figures got no description)." />
        </span>
        <span />
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        {/* A filter that matches nothing said nothing: the tree went blank, which reads as broken (a mistyped requirement ID, say).
            Always mounted, so a screen reader hears the text when it appears; empty:hidden keeps it out of the layout otherwise. */}
        <p role="status" data-testid="tree-filter-empty" className="px-3 py-2 text-sm text-ink-2 empty:hidden">
          {isFiltering && rows.length === 0 && entries.length > 0
            ? filterText.trim()
              ? `Nothing matches "${filterText.trim()}".`
              : 'Nothing matches these filters.'
            : ''}
        </p>
        <div
          ref={(el) => {
            (heightRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
            if (treeElementRef) treeElementRef.current = el;
          }}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          role="tree"
          aria-label="Proposed work items"
          aria-activedescendant={selectedId && rows.some((row) => row.entry.localId === selectedId) ? rowDomId(treeDomId, selectedId) : undefined}
          // As tall as the job's rows (at least 3, so a near-empty tree is still a card), up to the viewport-based cap that used to be the fixed height. Counted from ALL entries, not the visible rows, so filtering or collapsing a branch never makes the card jump.
          // The sticky write bar's height (--dock-h, WriteBar) is left free, so it never covers the tree's last rows (#9).
          style={{ height: `min(max(calc(100vh - 160px - var(--dock-h, 0px)), 280px), ${Math.max(entries.length, 3) * rowHeight}px)` }}
          // The universal focus ring (index.css), inset so the list's own overflow does not clip it; focus:outline-none would remove it.
          className="focus-visible:outline-offset-[-2px]"
        >
          <FixedSizeList
            ref={listRef}
            outerElementType={ListScroller}
            height={listHeight}
            width="100%"
            itemCount={rows.length}
            itemSize={rowHeight}
            // Keyed by localId, not the default index -- a row dragged near
            // the viewport edge during a drag must keep its OWN DOM node as
            // the list scrolls (react-window's default index-based recycling
            // can otherwise reassign a scrolled-past row's DOM node to a
            // different entry mid-drag, which is how a source row can vanish
            // out from under an in-progress drag rather than just scrolling).
            // Also fixes a latent, unrelated bug: index-keyed rows reused DOM
            // across different entries after any dryRunDiff mutation.
            itemKey={(index) => rows[index].entry.localId}
            // More headroom while a drag is active so a source row surviving
            // a few rows of auto-scroll doesn't unmount before the drop lands
            // -- DESIGN.md §11.5 scopes DnD to short, in-viewport moves, this
            // just buys a bit more of "in-viewport" before that boundary hits.
            overscanCount={dragSourceId ? 8 : 2}
            // Everything a row needs travels through itemData, so the row renderer below is ONE component type for the
            // life of the tree. react-window creates its children as a component: a fresh inline render function each
            // render made every row a new type, remounting all of them on any state change and dropping keyboard focus
            // from the toggle that was just pressed.
            itemData={{
              rows,
              existingAffectsOf,
              reasonByLocalId,
              narrow,
              rowIdPrefix: treeDomId,
              selectedId,
              onSelect,
              openDetails,
              onToggleExclude,
              typeCatalog,
              realTypeName,
              orgUrl,
              project,
              writtenAdoIds,
              rowNotes,
              canMove: !!canMove,
              isFiltering,
              collapsedIds,
              toggleCollapsed,
              siblingPositions,
              byLocalId,
              moveValidationReason,
              hasExcludedAncestor,
              coveredHeadings,
              dragSourceId,
              dropTarget,
              justCompletedDragRef,
            }}
          >
            {DiffTreeListRow}
          </FixedSizeList>
        </div>
      </DndContext>
    </div>
  );
}

// The rows' props, as DiffTree hands them to the list through itemData.
type DiffTreeRowProps = React.ComponentProps<typeof DiffTreeRow>;
type DiffTreeListData = Omit<DiffTreeRowProps, 'row' | 'reason' | 'style' | 'existingAffects'> & {
  rows: FlatRow[];
  existingAffectsOf: Map<string, number[]>;
  reasonByLocalId?: Record<string, DiffTreeRowProps['reason']>;
};

// Module-level on purpose: a stable component type keeps each row mounted across renders (see itemData above).
function DiffTreeListRow({ index, style, data }: ListChildComponentProps<DiffTreeListData>): React.ReactElement {
  const { rows, reasonByLocalId, existingAffectsOf, ...rowProps } = data;
  const row = rows[index];
  return <DiffTreeRow {...rowProps} row={row} reason={reasonByLocalId?.[row.entry.localId]} existingAffects={existingAffectsOf.get(row.entry.localId)} style={style} />;
}

// Row chips by meaning (owner, 2026-12-16: informative colour): a decision still to make is amber (review), a decision made is green (done),
// a structural note about where the item sits is blue (info). The words carry the meaning too; colour is never the only cue.
const CHIP_TONE: Record<'review' | 'done' | 'info', { bg: string; color: string; border: string }> = {
  // Drafted text waiting for a decision: not a problem, so it is neutral. Warning colours stay for findings.
  review: { bg: 'var(--color-surface-sunken)', color: 'var(--color-ink-2)', border: 'border-hairline-strong' },
  done: { bg: 'var(--color-ok-soft)', color: 'var(--color-ok-ink)', border: 'border-ok-border' },
  info: { bg: 'var(--color-info-soft)', color: 'var(--color-info-ink)', border: 'border-info-border' },
};

const REASON_CHIP_COLORS: Record<ReasonTone, { bg: string; color: string; borderClass: string }> = {
  fix: { bg: 'var(--color-danger-soft)', color: 'var(--color-danger-ink)', borderClass: 'border-danger-border' },
  review: { bg: 'var(--color-warning-soft)', color: 'var(--color-warning-ink)', borderClass: 'border-warning-border' },
  info: { bg: 'var(--color-surface-sunken)', color: 'var(--color-ink-2)', borderClass: 'border-hairline-strong' },
  done: { bg: 'var(--color-ok-soft)', color: 'var(--color-ok-ink)', borderClass: 'border-ok-border' },
};

function DiffTreeRow({
  row,
  reason,
  existingAffects,
  style,
  selectedId,
  onSelect,
  openDetails,
  onToggleExclude,
  typeCatalog,
  realTypeName,
  orgUrl,
  project,
  writtenAdoIds,
  rowNotes,
  canMove,
  narrow,
  rowIdPrefix,
  isFiltering,
  collapsedIds,
  toggleCollapsed,
  siblingPositions,
  byLocalId,
  moveValidationReason,
  hasExcludedAncestor,
  coveredHeadings,
  dragSourceId,
  dropTarget,
  justCompletedDragRef,
}: {
  row: FlatRow;
  reason?: { chip: string; tip: string; group: ReasonTone };
  // The existing items this (new Feature) row is joined to by an Affects link, which they carry.
  existingAffects?: number[];
  style: React.CSSProperties;
  selectedId: string | null;
  onSelect: (localId: string) => void;
  openDetails: (localId: string) => void;
  onToggleExclude: (localId: string, excluded: boolean) => void;
  typeCatalog?: Record<string, WorkItemTypeCatalogEntry>;
  realTypeName: (category: string) => string;
  orgUrl?: string | null;
  project?: string | null;
  writtenAdoIds?: Record<string, number>;
  // Quiet words a row adds after its marks, by localId ("Spelling fixed", "Accepted without ID"), from the job's reading and warnings.
  rowNotes?: Record<string, string[]>;
  canMove: boolean;
  // below md (one query in DiffTree, so header, rows and row height always flip together)
  narrow: boolean;
  rowIdPrefix: string;
  isFiltering: boolean;
  collapsedIds: Set<string>;
  toggleCollapsed: (localId: string) => void;
  siblingPositions: Map<string, { posInSet: number; setSize: number }>;
  byLocalId: Map<string, DryRunDiffEntry>;
  moveValidationReason: (dragId: string, targetParentId: string | null) => 'self' | 'cycle' | 'tier' | 'root-tier' | null;
  hasExcludedAncestor: (entry: DryRunDiffEntry) => boolean;
  coveredHeadings: ReadonlySet<string>;
  dragSourceId: string | null;
  dropTarget: { id: string; position: DropPosition } | null;
  justCompletedDragRef: React.MutableRefObject<string | null>;
}): React.ReactElement {
  const entry = row.entry;
  // A row is both a drag source (useDraggable) and a drop target
  // (useDroppable) at once -- separate internal dnd-kit registries, same id
  // is fine, same as any sortable-list example.
  //
  // No <DragOverlay> -- the row itself follows the pointer via `transform`
  // below (dnd-kit's other supported pattern). This isn't just a style
  // choice: dnd-kit's own `event.active.rect.current`/`over.rect` (which
  // computeDropPosition above relies on for before/inside/after) measure
  // whatever a DragOverlay renders INSTEAD of the dragged node the moment
  // one exists (`draggingNodeRect = dragOverlay.rect ?? activeNodeRect`,
  // see @dnd-kit/core's own DndContext) -- a floating preview sized/
  // positioned differently from a 40px row would silently throw off the
  // before/inside/after math against this row's own real geometry.
  const { attributes, listeners, setNodeRef: setDragNodeRef, isDragging, transform } = useDraggable({
    id: entry.localId,
    disabled: !canMove,
  });
  const { setNodeRef: setDropNodeRef } = useDroppable({ id: entry.localId, disabled: !canMove });
  // useCallback, not a plain inline function -- both setDragNodeRef and
  // setDropNodeRef are themselves stable (dnd-kit's own useNodeRef wraps
  // them in useCallback([])), but an unstable COMBINED wrapper still isn't
  // free: React detaches (calls with null) then reattaches (calls with the
  // real node) any ref callback whose *identity* changes on a re-render,
  // even when the underlying DOM node hasn't moved. Real bug this fixes
  // (found live, not just a lint nit): useDroppable's own measuring is
  // gated on "is a drag active" -- while none is, that false detach/
  // reattach churn is inert, but the instant a drag starts, each row's
  // reattach re-triggers droppable-rect measurement, which schedules a
  // state update, which re-renders every row, which recreates every row's
  // still-unstable ref callback, which reattaches again -- a synchronous
  // render loop that pegs the tab the moment any drag activates.
  const setNodeRef = useCallback(
    (node: HTMLElement | null): void => {
      setDragNodeRef(node);
      setDropNodeRef(node);
    },
    [setDragNodeRef, setDropNodeRef],
  );

  // An item the write will not create carries no Check flag and no quality issues in the tree (isNotCreated).
  const notCreated = isNotCreated(entry);
  const flagged = !notCreated && isFlaggedDiffEntry(entry);
  const issueCount = notCreated ? 0 : (entry.qualityIssues?.length ?? 0);
  const traceLinkCount = entry.traceLinks?.length ?? 0;
  const tableCount = entry.tableIds?.length ?? 0;
  // ONE chip for figures total (captioned + uncaptioned combined), not two
  // -- keeps the Flags column from growing a second figure-specific chip on
  // top of the table one, per DESIGN.md's own width-budget call. Tinted
  // amber below when any of those figures has no description, so the gap is
  // visible without a reviewer needing to open the details dialog first.
  // insignificantFigureIds (a SUBSET of uncaptionedFigureIds) are hidden
  // from the item detail view entirely (NodeDetailPanel.tsx) -- counting
  // them here would show a flag number higher than what a reviewer can
  // actually find by opening the item, exactly the "8 figures shown, only 4
  // real" bug report this excludes.
  const attachFigureIds = attachFigureIdsOf(entry);
  const figureCount = attachFigureIds.length;
  const uncaptionedFigureCount = attachFigureIds.filter((figureId) => entry.uncaptionedFigureIds?.includes(figureId)).length;
  // DESIGN.md §11.5 -- drop feedback. `inside` = valid reparent target;
  // `before`/`after` = valid reorder anchor; a rejected target (tier
  // violation, cycle, self) tints red instead of showing the accent
  // line/fill, so an invalid drop never looks draggable-here right up until
  // release.
  const isDropTarget = dropTarget?.id === entry.localId;
  const dropRejected =
    isDropTarget &&
    dragSourceId != null &&
    !!moveValidationReason(dragSourceId, dropTarget!.position === 'inside' ? entry.localId : entry.parentLocalId);
  const isSameTierParent = !!entry.parentLocalId && byLocalId.get(entry.parentLocalId)?.type === entry.type;
  const headingLeftOut = coveredHeadings.has(entry.localId) && !entry.excluded;
  const parentIsExcluded = hasExcludedAncestor(entry);

  // dnd-kit's MouseSensor listens for mousedown on whatever this spreads
  // onto -- guarded so grabbing an interactive child (exclude checkbox,
  // chevron, details button, ActionBadge link) starts THAT control's own
  // click/toggle, never a row drag.
  const guardedListeners = canMove
    ? {
        ...listeners,
        onMouseDown: (event: React.MouseEvent<HTMLDivElement>) => {
          if ((event.target as HTMLElement).closest('button,input,[role="checkbox"],a')) return;
          listeners?.onMouseDown?.(event);
        },
      }
    : undefined;

  // What follows the title, as separate pieces: on one line (desktop) they sit after the title in this order; on the two-line phone row they
  // are re-ordered onto line 2 (see `phoneLine2`). Each is rendered once, in one place.
  const customerIdEl = (
    <>
    {/* Customer ID -- a per-Requirement, document-derived source
        reference (e.g. a clause/requirement number the customer's own
        document printed), NOT this row's generic Index column to its
        left. Requirement-only (Epic/Feature never carry one) and only
        shown when one was actually found/entered -- see
        WorkItemNode.customer_id's own docstring, ingestion side. */}
    {entry.customerId && (
      <span
        className="max-w-full flex-none truncate font-mono text-xs tracking-tight text-ink-3"
        title={`Customer ID: ${entry.customerId}`}
      >
        {entry.customerId}
      </span>
    )}
    </>
  );
  const lockEl = (
    <>
    {/* DESIGN.md §11.5 -- "already in ADO" badge. Real gap this closes
        (found while investigating whether tree reorder could override
        a matched item's real ADO relationships): dragging this row
        persists a new parentLocalId with the same accepted-move
        feedback as any other row, but confirm()'s own toLink filter
        (jobs.service.ts) unconditionally excludes reuse/dedup_skip
        from linkParentChild -- the move is cosmetic for THIS row's
        own position. The reverse direction is real, though: a NEW
        item placed as this row's child DOES link to its real ADO id
        on confirm (see adoIdByLocalId's seeding for both actions) --
        both halves matter, so the tooltip states both. Neutral
        status, not a warning -- same bg-surface-alt/text-ink-3
        treatment ActionBadge's own non-link chip uses, since this is
        a fact about a read-only property, not a hazard. Icon-only
        (not a chip) because it applies to every matched row, common
        enough that spending truncatable title width on it (like
        same-tier's rarer chip does) isn't worth it. */}
    {entry.action !== 'create' && (
      <span
        // hover-only information and no room below md: the status chip already says the item is matched in ADO
        className="flex flex-none items-center text-ink-3 max-md:hidden"
        title={
          (entry.action === 'reuse'
            ? `Already exists in Azure DevOps${entry.existingAdoId != null ? ` as WI-${entry.existingAdoId}` : ''}`
            : `Matched to a probable duplicate in Azure DevOps${entry.existingAdoId != null ? ` (WI-${entry.existingAdoId})` : ''}`) +
          ' and keeps its parent there. Moving it here only reorganizes this review tree — writing to Azure DevOps never re-parents an existing item. New items you place under it will be linked to it in Azure DevOps.'
        }
      >
        <Lock className="h-3.5 w-3.5" />
      </span>
    )}
    </>
  );
  // One tab stop for the whole tree: only the selected row's controls are in the tab order (roving tabindex); the others stay clickable.
  // Arrow keys move the selection, so Tab lands on the row the reader is on. Chips and the work-item link are further left out on a phone row.
  const isTabStop = entry.localId === selectedId;
  const controlTab = isTabStop ? 0 : -1;
  const chipTab = isTabStop && !narrow ? 0 : -1;
  // A plain fact, not the jargon "same tier" or "Nested" (#8): it reads the same on a phone, where there is no hover to show the tooltip.
  const typeName = realTypeName(entry.type);
  const sameTierLabel = `${typeName} under ${/^[aeiou]/i.test(typeName) ? 'an' : 'a'} ${typeName}`;
  const sameTierTitle = `Parent is also ${/^[aeiou]/i.test(typeName) ? 'an' : 'a'} ${typeName}. This writes fine to Azure DevOps, but its native Backlogs hub cannot reorder links between items of the same category, and sprint backlogs and taskboards show only the lowest item.`;
  // Nesting an item under one of its own type is valid, so this is a quiet fact, not an alarm (DESIGN.md §11.3.5). On the phone line the
  // pill is too wide to leave room for the status beside it, so it is plain text there.
  const sameTierPhoneEl = isSameTierParent && (
    <span className="flex-none text-xs font-medium text-ink-2" title={sameTierTitle}>
      {sameTierLabel}
    </span>
  );
  const sameTierEl = (
    <>
    {isSameTierParent && (
      <Chip
        bg={CHIP_TONE.info.bg}
        color={CHIP_TONE.info.color}
        className={cn('flex-none border', CHIP_TONE.info.border)}
        data-tone="info"
        title={sameTierTitle}
      >
        {sameTierLabel}
      </Chip>
    )}
    </>
  );
  // A Feature the Azure DevOps hierarchy needed (Requirements directly under a section): marked on the row itself, so it is never taken for
  // a section of the document while reviewing. Written to Azure DevOps like any Feature.
  const generatedEl = entry.mappingArtifact ? (
    <Tooltip content="Added automatically so these Requirements have a parent Feature in Azure DevOps. Rename or exclude it like any other item.">
      <Chip
        tabIndex={chipTab}
        bg={CHIP_TONE.info.bg}
        color={CHIP_TONE.info.color}
        className={cn('flex-none border focus-visible:outline-offset-[-2px]', CHIP_TONE.info.border)}
        data-tone="info"
        data-testid="row-generated"
      >
        Auto-added Feature
      </Chip>
    </Tooltip>
  ) : null;
  const impactEl = impactChipLabel(entry) ? (
    <Tooltip
      content={entry.impactAccepted ? 'Business impact accepted: written to Azure DevOps with this item.' : 'A drafted business impact is waiting for review: not written to Azure DevOps unless accepted.'}
    >
      <Chip
        tabIndex={chipTab}
        bg={CHIP_TONE[entry.impactAccepted ? 'done' : 'review'].bg}
        color={CHIP_TONE[entry.impactAccepted ? 'done' : 'review'].color}
        className={cn('flex-none border focus-visible:outline-offset-[-2px]', CHIP_TONE[entry.impactAccepted ? 'done' : 'review'].border)}
        data-tone={entry.impactAccepted ? 'done' : 'review'}
        data-testid="row-impact"
      >
        {impactChipLabel(entry)}
      </Chip>
    </Tooltip>
  ) : null;
  const criteriaEl = (
    <>
    {criteriaChipLabel(entry) && (
      <Tooltip
        content={entry.proposalAccepted ? 'Proposed acceptance criteria accepted: written to Azure DevOps with this item.' : 'Proposed acceptance criteria are waiting for review: not written to Azure DevOps unless accepted.'}
      >
        <Chip
          // a chip that may sit on the hidden wrapped line of a phone row is not a tab stop there (the Details dialog has it)
          tabIndex={chipTab}
          bg={CHIP_TONE[entry.proposalAccepted ? 'done' : 'review'].bg}
          color={CHIP_TONE[entry.proposalAccepted ? 'done' : 'review'].color}
          // inset focus ring: the Status cell and the title's trailing group clip their overflow, which would cut an outer ring
          className={cn('flex-none border focus-visible:outline-offset-[-2px]', CHIP_TONE[entry.proposalAccepted ? 'done' : 'review'].border)}
          data-tone={entry.proposalAccepted ? 'done' : 'review'}
        >
          {criteriaChipLabel(entry)}
        </Chip>
      </Tooltip>
    )}
    </>
  );
  const reasonEl = (
    <>
    {reason && (
      <Tooltip content={reason.tip}>
        <Chip
          tabIndex={chipTab}
          bg={REASON_CHIP_COLORS[reason.group].bg}
          color={REASON_CHIP_COLORS[reason.group].color}
          className={cn('flex-none border focus-visible:outline-offset-[-2px]', REASON_CHIP_COLORS[reason.group].borderClass)}
        >
          {reason.chip}
        </Chip>
      </Tooltip>
    )}
    </>
  );
  // TBD, Should, Will, No obligation: quiet words, read from the requirement's own text, for the filter chips above the tree. Never written.
  // Then the row's notes ("Spelling fixed", "Accepted without ID"): just as quiet.
  const rowWords = [...(entry.derivedMarks ?? []), ...(rowNotes?.[entry.localId] ?? [])];
  // A customer link still to decide (several matches, none found, declined) leads the marks after the title: they wrap whole out of sight from the
  // end, and an open decision is the last thing a row may lose (finding 2026-12-17: "Choose a link" was cut away behind the parent's name).
  const customerDecisionOpen = (entry.traceLinks ?? []).some((link) => link.origin === 'customer_code' && link.resolutionStatus !== 'resolved');
  const marksEl = rowWords.length ? (
    <span className="flex-none text-xs text-ink-3" title="Read from the item's text or decided in this review. Never written to Azure DevOps." data-testid="row-marks">
      {rowWords.join(' · ')}
    </span>
  ) : null;
  // While a filter is on, the tree shows matches without their branches, so two items with the same title look identical. Name
  // the parent next to each match (and in the row's description) so the reviewer can tell which branch it belongs to.
  const parentEntry = isFiltering && entry.parentLocalId ? byLocalId.get(entry.parentLocalId) : undefined;
  const parentContextLabel = parentEntry ? `in ${parentEntry.customerId ? `${parentEntry.customerId} ` : ''}${parentEntry.title}` : null;
  // `className` sizes it per layout: a capped mark on the desktop row; on the phone row it takes the rest of line 2 and truncates
  // there (basis-0 keeps it on that line: wrapped, a line of small text was cut in half by line 2's fixed height).
  const parentContextEl = (className: string) =>
    parentContextLabel ? (
      <span data-testid="row-parent-context" dir="auto" className={cn('truncate text-xs text-ink-3', className)} title={parentContextLabel}>
        {parentContextLabel}
      </span>
    ) : null;
  const excludedEl = (
    <>
    {parentIsExcluded && !entry.excluded && (
      <span
        className="flex flex-none items-center gap-0.5 text-warning"
        title="An ancestor of this item is excluded — this item's whole subtree will be dropped from the write along with it, unless you exclude something else instead."
      >
        <EyeOff className="h-3.5 w-3.5" />
      </span>
    )}
    {headingLeftOut && (
      <span className="flex-none text-xs text-ink-3" title="Everything under this heading is already in Azure DevOps.">
        Not created
      </span>
    )}
    </>
  );

  // The row's accessible name is its title alone (aria-labelledby); type, customer id and what the write does follow as its
  // description. Without these the name was every control's text in turn, the title read three times (DESIGN.md §13).
  const rowId = rowDomId(rowIdPrefix, entry.localId);
  const titleId = `${rowId}-title`;
  const descriptionId = `${rowId}-desc`;
  const actionText =
    entry.action === 'reuse'
      ? `links to ${entry.existingAdoId != null ? `WI-${entry.existingAdoId}` : 'an existing item'}`
      : entry.action === 'dedup_skip'
        ? `near-duplicate${entry.existingAdoId != null ? ` of WI-${entry.existingAdoId}` : ''}, skipped`
        : 'new';
  const description = [typeName, entry.customerId, parentContextLabel, actionText, entry.excluded ? 'excluded' : null, headingLeftOut ? 'not created' : null].filter(Boolean).join(', ');
  const position = siblingPositions.get(entry.localId);
  const expandable = row.hasChildren && !isFiltering;

  return (
    <div
      ref={setNodeRef}
      {...(canMove ? attributes : undefined)}
      {...guardedListeners}
      style={{
        ...style,
        gridTemplateColumns: GRID_TEMPLATE_COLUMNS,
        // Row follows the pointer directly (no DragOverlay -- see the
        // comment on useDraggable above). zIndex keeps it painting over
        // whatever sibling row it's currently translated on top of --
        // react-window's own `style.zIndex` is unset, so without this the
        // row underneath (later in DOM order) would paint on top instead.
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        zIndex: isDragging ? 1 : undefined,
      }}
      role="treeitem"
      id={rowId}
      aria-labelledby={titleId}
      // Replaces dnd-kit's own description (its keyboard-drag instructions): the tree drags by mouse only (MouseSensor).
      aria-describedby={descriptionId}
      // the real depth, even where the phone row draws at most three indent guides
      aria-level={row.depth + 1}
      aria-setsize={position?.setSize}
      aria-posinset={position?.posInSet}
      aria-selected={entry.localId === selectedId}
      // Only a parent the reader can open or close says so (the keys do it); a leaf has no aria-expanded at all.
      aria-expanded={expandable ? !collapsedIds.has(entry.localId) : undefined}
      // Row-level keyboard drag activation isn't wired up (MoveToPicker is
      // the keyboard-accessible reparent path per DESIGN.md §11.5) -- forced
      // to -1 so dnd-kit's own default tabIndex doesn't add every row as an
      // individual tab stop, which would change the tree's existing
      // container-level ArrowUp/ArrowDown navigation.
      tabIndex={-1}
      className={cn(
        // DESIGN.md §6/§7 -- the shared row-hover system (.hoverable-row)
        // replaces this row's previous one-off custom-hex tint + border-l
        // edge; see palette.test.ts's baseline for DiffTree.tsx, lowered in
        // the same change. `group` backs the grip's opacity-0/group-hover
        // visibility below -- not a new hover system, the same pattern
        // JobsList.tsx already ships and tests.
        'hoverable-row group grid items-center gap-2.5 px-3.5 max-md:grid-rows-1 max-md:gap-x-1.5',
        // Phone only: a whole-row tint promotes the rows that need a decision (needs-review).
        // (utilities outrank the component-layer selected fill, so the tint is simply not applied to the selected row)
        entry.localId !== selectedId && ((flagged || issueCount > 0) && 'max-md:bg-warning-soft max-md:hover:bg-surface-alt'),
        canMove && 'select-none',
        canMove ? 'cursor-grab' : 'cursor-pointer',
        isDragging && 'opacity-40',
        entry.excluded && 'opacity-50',
        isDropTarget &&
          dropTarget!.position === 'inside' &&
          (dropRejected ? 'bg-danger-soft' : 'border border-dashed border-accent bg-accent-soft'),
        isDropTarget && dropTarget!.position === 'before' && (dropRejected ? 'bg-danger-soft' : 'border-t-2 border-accent'),
        isDropTarget && dropTarget!.position === 'after' && (dropRejected ? 'bg-danger-soft' : 'border-b-2 border-accent'),
      )}
      onClick={() => {
        if (justCompletedDragRef.current === entry.localId) {
          justCompletedDragRef.current = null;
          return;
        }
        onSelect(entry.localId);
        openDetails(entry.localId);
      }}
      data-excluded={entry.excluded ? 'true' : 'false'}
    >
      {/* Always rendered (even when canMove is false, where --grip-w
          collapses this track to 0px) -- omitting the element entirely
          would shift every column after it one grid track to the left,
          since CSS grid auto-places children in order into the tracks the
          template defines. */}
      <span
        className={cn(
          'flex items-center justify-center text-ink-3',
          wideOnly(narrow),
          canMove && 'cursor-grab opacity-0 transition-opacity duration-instant group-hover:opacity-100 group-focus-within:opacity-100',
        )}
        title={canMove ? 'Drag to move' : undefined}
      >
        {canMove && <GripVertical className="h-3.5 w-3.5" />}
      </span>
      <span onClick={(e) => e.stopPropagation()} className="flex justify-center">
        {/* Checked means "will be written" (owner decision, 2026-11-25): every item starts checked, and unchecking leaves the item and
            everything under it out. Under a left-out parent the box is unchecked and disabled: the parent decides. */}
        <Checkbox
          tabIndex={controlTab}
          ariaLabel={`Write ${entry.title}${parentIsExcluded && !entry.excluded ? ' (its parent is left out)' : headingLeftOut ? ' (everything under it already exists)' : ''}`}
          checked={!entry.excluded && !parentIsExcluded && !headingLeftOut}
          disabled={(parentIsExcluded && !entry.excluded) || headingLeftOut}
          onCheckedChange={(checked) => onToggleExclude(entry.localId, !checked)}
        />
      </span>

      {/* Generic per-row index (see FlatRow.index's own doc comment) -- width
          scales to the widest index actually present (see useIndexColumnWidth). */}
      <span className={cn('text-right font-mono text-xs tabular-nums tracking-tight text-ink-3', wideOnly(narrow))}>{row.index}</span>

      {/* Item column: indent guides -> chevron -> type badge -> title, all single-line (truncated, not
          wrapped -- fixed row height demands it; full title/description is one click away in the
          details dialog). */}
      <div className="flex min-w-0 items-center max-md:overflow-hidden">
        {Array.from({ length: narrow ? Math.min(row.depth, 3) : row.depth }).map((_, i) => (
          <span key={i} className="flex w-[18px] flex-none justify-center self-stretch max-md:w-2.5">
            <span className="w-px bg-hairline" />
          </span>
        ))}
        {expandable && (
          // A pointer control only: the row itself carries aria-expanded and ArrowRight/ArrowLeft open and close it, so the chevron
          // is neither a tab stop nor announced (it repeated the title in the row's name).
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            aria-label={collapsedIds.has(entry.localId) ? `Expand ${entry.title}` : `Collapse ${entry.title}`}
            onClick={(e) => {
              e.stopPropagation();
              toggleCollapsed(entry.localId);
            }}
            className="-ml-1 grid h-6 w-6 flex-none place-items-center rounded-sm text-ink-3 hover:bg-hairline-strong/40 hover:text-ink-1"
          >
            <ChevronRight className={cn('h-3.5 w-3.5 transition-transform duration-fast ease-out', !collapsedIds.has(entry.localId) && 'rotate-90')} />
          </button>
        )}
        {narrow ? (
          <>
            <span className="ml-0.5 mr-1.5 flex flex-none">
              <WorkItemTypeBadge type={entry.type} catalogEntry={typeCatalog?.[realTypeName(entry.type)]} iconOnly />
            </span>
            <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <p
                  id={titleId}
                  dir="auto"
                  className={cn(
                    'min-w-0 flex-1 truncate text-start text-sm font-medium leading-snug',
                    entry.excluded && 'line-through text-ink-3',
                    entry.action === 'dedup_skip' && !entry.excluded && 'text-ink-2',
                  )}
                >
                  {entry.title}
                </p>
                {/* Needs-review triangle at the end of the title line: the same right edge on every row, so flagged rows line up down the list, and
                    it can never push the status off line 2. The tint and this glyph together carry it. */}
                {(flagged || issueCount > 0) && (
                  <span data-testid="narrow-flag" role="img" aria-label="Check" title="Check: open Details for why" className="flex flex-none items-center text-warning-ink">
                    <TriangleAlert className="h-3.5 w-3.5" />
                  </span>
                )}
              </span>
              {/* Line 2, starting at the title's left edge. Order is by what must never be lost: what it will do first (wrapping hides the LAST chips, and the red tint still marks a same-tier row), then the hazard text,
                  then the rest. Whole chips wrap out of sight rather than being cut in half; the Details dialog has all of them. */}
              <span className="flex h-6 min-w-0 flex-wrap content-start items-center gap-x-1 overflow-hidden">
                <ActionBadge action={entry.action} existingAdoId={entry.existingAdoId} matchedWi={entry.duplicateOf?.existingAdoId} linkTabIndex={controlTab} orgUrl={orgUrl} project={project} quiet />
                {customerDecisionOpen && <CustomerLinkMark links={entry.traceLinks} alsoAffects={existingAffects} orgUrl={orgUrl} project={project} linkTabIndex={controlTab} />}
                {sameTierPhoneEl}
                {criteriaEl}
                {reasonEl}
                {impactEl}
                {customerIdEl}
                {parentContextEl('min-w-16 flex-1 basis-0')}
                {excludedEl}
                {marksEl}
                {!customerDecisionOpen && <CustomerLinkMark links={entry.traceLinks} alsoAffects={existingAffects} orgUrl={orgUrl} project={project} linkTabIndex={controlTab} />}
              </span>
            </div>
          </>
        ) : (
        <span data-testid="title-line" className="ml-1 flex min-w-0 flex-1 items-center gap-2">
          {/* Pre-existing bug fixed here: typeCatalog is keyed by the
              project's REAL ADO type name (e.g. 'User Story'), but
              entry.type is always the internal category ('Requirement') --
              on any non-CMMI project this lookup missed silently and every
              badge fell back to hardcoded colors/icons. realTypeName()
              resolves the real name first. */}
          {/* The type's glyph, and its name in words beside it (#8, owner finding 2026-12-15: the crown and trophy alone said nothing). */}
          <span className="flex flex-none items-center gap-1">
            <WorkItemTypeBadge type={entry.type} catalogEntry={typeCatalog?.[realTypeName(entry.type)]} iconOnly />
            <span data-testid="row-type-word" aria-hidden="true" className="text-xs text-ink-3">
              {typeName}
            </span>
          </span>
          {/* The Customer ID leads the title, like a clause number: at the end of a long title it was the first mark to be cut away. */}
          {customerIdEl}
          {/* R7: the title keeps a minimum (rem, so it grows with text size; capped by the cell so it never paints past it) and takes the
              free space; what follows it shrinks first. */}
          <p id={titleId} dir="auto" className={cn('min-w-[min(12rem,50%)] flex-1 truncate text-start text-sm font-medium leading-snug', entry.excluded && 'line-through text-ink-3')}>
            {entry.title}
          </p>
          {/* The marks after the title wrap whole onto a second line that is cut away, the same "never half-clipped" rule as the phone
              row's line 2: a mark that does not fit drops out of sight whole (the Details dialog has every one). Bounded in rem, not px.
              Order is by what must never be lost, since wrapping hides the LAST: the hazard, the focused warning's reason, the excluded
              ancestor, the criteria chip (only for a matched new item; otherwise it is in Status), the lock, then the customer id. */}
          {/* before:*: a zero-width, line-high placeholder as the first item of line 1, pulled back over the gap (-mr-2 = the gap) so it
              costs no width. A mark wider than the group cannot wrap away when it is the first item on its line, so it was drawn
              half outside the end-aligned group and cut ("o Customer ID"); behind the placeholder even the first mark has a line to
              wrap away from, and it drops out whole. A pseudo item does not count for :empty, so the group still leaves layout when
              it has no marks. */}
          <span data-testid="title-trailing" className="flex max-h-6 min-w-0 flex-[0_1_auto] flex-wrap empty:hidden items-center justify-end gap-x-2 overflow-hidden before:h-6 before:w-0 before:flex-none before:-mr-2 before:content-['']">
            {customerDecisionOpen && <CustomerLinkMark links={entry.traceLinks} alsoAffects={existingAffects} orgUrl={orgUrl} project={project} linkTabIndex={controlTab} />}
            {generatedEl}
            {sameTierEl}
            {reasonEl}
            {parentContextEl('max-w-[14rem] flex-none')}
            {excludedEl}
            {!criteriaInStatusColumn(entry) && criteriaEl}
            {impactEl}
            {lockEl}
            {marksEl}
            {!customerDecisionOpen && <CustomerLinkMark links={entry.traceLinks} alsoAffects={existingAffects} orgUrl={orgUrl} project={project} linkTabIndex={controlTab} />}
          </span>
        </span>
        )}
      </div>

      {/* This is the STATUS grid track (var(--status-w), header label
          "Status") -- ActionBadge only. overflow-hidden -- this span IS
          that grid track (the row is a CSS grid, not flex), so it already
          clips anything wider. Without it, a long reuse/dedup_skip label
          ("Near-duplicate of WI-12345") on Chip's own whitespace-nowrap
          (shared by every Chip usage in the app, so not changed here)
          painted past the column boundary into the Signals column next to
          it. */}
      {!narrow && (
        <span data-col="status" className="flex flex-none items-center justify-end overflow-hidden">
          <ActionBadge action={entry.action} existingAdoId={entry.existingAdoId} matchedWi={entry.duplicateOf?.existingAdoId} linkTabIndex={controlTab} orgUrl={orgUrl} project={project} hideNew />
          {criteriaInStatusColumn(entry) && criteriaEl}
          {writtenAdoIds?.[entry.localId] != null && (
            orgUrl ? (
              <a
                href={buildWorkItemUrl(orgUrl, project, writtenAdoIds[entry.localId])}
                target="_blank"
                rel="noreferrer"
                draggable={false}
                className="ml-1 flex-none font-mono text-xs tabular-nums text-ink-2 underline decoration-hairline underline-offset-2 hover:text-ink-1"
              >
                #{writtenAdoIds[entry.localId]}
              </a>
            ) : (
              <span className="ml-1 flex-none font-mono text-xs tabular-nums text-ink-2">#{writtenAdoIds[entry.localId]}</span>
            )
          )}
        </span>
      )}

      {/* Signals / "Flags" grid track (100px, header label "Flags") --
          compact count-only chips, not the full chip wrap this replaced --
          something-needs-attention scanning without reintroducing wrapped
          rows. Full detail (which issues, which links) lives in the
          details dialog.

          The flagged-review signal (isFlaggedDiffEntry: low grounding, low
          quality, or low model confidence) belongs here, not in the Status
          cell above -- it's a per-item quality signal like the other icons
          in this cell, not part of what the write will do with the item.
          Putting it in Status instead (an earlier version of this fix)
          forced useStatusColumnWidth to reserve icon width GLOBALLY for
          every row, even unflagged ones with a short "New" label -- a
          visible gap before the action chip on every row. Confirmed live. */}
      <span data-col="quality" className={cn('flex flex-none items-center justify-center', wideOnly(narrow))}>
        <TreeQualityCell entry={entry} />
      </span>
      <span className={cn('flex flex-none items-center justify-end gap-2 text-xs', wideOnly(narrow))}>
        {entry.reviewed && (
          // Reviewed is a state of the review, not of the write: said here for every reviewed row, whichever warning is in focus.
          <span role="img" aria-label="Reviewed" className="flex items-center text-ok-ink" title="You marked this reviewed.">
            <Check className="h-3.5 w-3.5" />
          </span>
        )}
        {flagged && (
          // A flag, not the issue triangle: two different signals no longer share one glyph. Named for assistive tech; the reason is the tooltip.
          // Dimmed once the reviewer has looked at the item: the reason stays in the tooltip.
          <span role="img" aria-label="Check" className={cn('flex items-center text-warning', entry.reviewed && 'opacity-50')} title={flaggedDiffEntryReason(entry) ?? 'Check'}>
            <Flag className="h-3.5 w-3.5" />
          </span>
        )}
        {issueCount > 0 && (
          <span role="img" aria-label={`${issueCount} quality ${issueCount === 1 ? 'issue' : 'issues'}`} className="flex items-center gap-0.5 text-warning" title={plural(issueCount, 'quality issue')}>
            <TriangleAlert className="h-3.5 w-3.5" />
            {issueCount}
          </span>
        )}
        {traceLinkCount > 0 && (
          <span className="flex items-center gap-0.5 text-ink-3" title={plural(traceLinkCount, 'trace link')}>
            <Link2 className="h-3.5 w-3.5" />
            {traceLinkCount}
          </span>
        )}
        {tableCount > 0 && (
          <span className="flex items-center gap-0.5 text-ink-3" title={plural(tableCount, 'table')}>
            <Table className="h-3.5 w-3.5" />
            {tableCount}
          </span>
        )}
        {figureCount > 0 && (
          <span
            className={cn('flex items-center gap-0.5', uncaptionedFigureCount > 0 ? 'text-warning' : 'text-ink-3')}
            title={
              uncaptionedFigureCount > 0
                ? `${plural(figureCount, 'figure')}, ${uncaptionedFigureCount} without a description`
                : plural(figureCount, 'figure')
            }
          >
            <Image className="h-3.5 w-3.5" />
            {figureCount}
          </span>
        )}
      </span>

      <span className="flex justify-center">
        <button
          type="button"
          tabIndex={controlTab}
          aria-label={`Details for ${entry.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onSelect(entry.localId);
            openDetails(entry.localId);
          }}
          className="grid h-6 w-6 place-items-center rounded-sm text-ink-3 hover:bg-hairline-strong/40 hover:text-ink-1 max-md:h-11 max-md:w-11"
        >
          {narrow ? <Info className="h-4 w-4" /> : <SquareArrowOutUpRight className="h-3.5 w-3.5" />}
        </button>
      </span>
      {/* Last, and outside the grid flow (sr-only is absolute), so it takes no column. */}
      <span id={descriptionId} className="sr-only">
        {description}
      </span>
    </div>
  );
}
