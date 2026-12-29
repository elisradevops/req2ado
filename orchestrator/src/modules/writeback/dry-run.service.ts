import { Injectable } from '@nestjs/common';
import { idempotencyMapKey, type IdempotencyService } from './idempotency.service';
import { mapWithConcurrency } from '../pipeline/map-with-concurrency';
import { stripHtmlTags } from './backfill.service';
import { toAdoDescriptionHtml, withoutAiLabel, type DiffImpact, type DiffProposal } from '../pipeline/description-html';

export interface DryRunSourceRef {
  documentPath: string;
  startOffset: number;
  endOffset: number;
  page: number | null;
  // Last page this node's folded content covers -- see ingestion's
  // WorkItemNode.source_ref.page_end docstring. Null means same as page, or
  // unknown -- never set without page also being set.
  pageEnd: number | null;
  // Null when page/pageEnd came from the file's own real pagination,
  // 'rendered'/'interpolated' otherwise -- see ingestion's own docstring for
  // the full distinction.
  pageProvenance: string | null;
  // Root-first heading/section labels this ref was parsed from, e.g.
  // ["3 Power", "3.2 Backplane"]. Empty when no heading ancestry applies.
  sectionPath: string[];
  // A spreadsheet item's sheet and row. Absent for every other file.
  sheet?: string | null;
  row?: number | null;
  // The item's own first and last block (ingestion's SourceRef.block_id /
  // last_block_id), for the source panel. Absent on an item stored before.
  blockId?: string | null;
  lastBlockId?: string | null;
}

// Mirrors ingestion's quality_category_scores (app.workitem.model) --
// deliberately independent judgments per dimension, not derived from
// whether a quality-issue tag was flagged. See its own docstring for why a
// lone overall score + closed issue tags wasn't informative enough.
//
// A dynamic key->0-100-score map, NOT a fixed 5-field shape -- when an org
// has ingested its own quality-checklist standard into the Knowledge Base,
// the model derives category names FROM that document's own checklist
// (e.g. "Necessary"/"Unambiguous"/"Verifiable"/etc.) instead of the generic
// clarity/testability/atomicity/style/rationale fallback used when no KB
// standard is available. See orchestrator_llm_client.score_requirements_for_document.
export type QualityCategoryScores = Record<string, number>;

// Mirrors ingestion's QualityCategoryStatus (app.workitem.model): the categories of the fixed list assessed WITHOUT a score -- not
// applicable to the item, or not judgeable from its text. Never in QualityCategoryScores and never part of qualityScore; shown beside the
// breakdown so a reviewer sees what the score covers.
export type QualityCategoryStatus = Record<string, 'not_applicable' | 'insufficient_evidence'>;
/** One result of grading by the rubric's fixed checks (ingestion app.leveling.checks.grading), with the words it rests on. Every check is
 * a question the model answers (owner rule, 2026-12-16). */
export interface QualityCheckResult {
  category: string;
  kind: 'judgment';
  question: string;
  verdict: 'pass' | 'fail' | 'not_applicable' | 'uncertain' | 'unanswered';
  evidence: string;
  // The knowledge-base condition the check tests, its words, and the documents it comes from (comma-joined). Absent on older jobs and on
  // checks a person wrote without one.
  conditionId?: string | null;
  condition?: string;
  source?: string;
  // Each thing the condition asks for, as the model read it; `needed` is false for a part the condition's own wording leaves out for this
  // item, `quote` is "" when no words of the item show it. Absent on checks graded before parts were kept.
  parts?: { asks: string; quote: string; needed: boolean }[];
}

// Mirrors ingestion's quality_category_checklist (app.workitem.model) --
// per-category CITATION text backing a SUBSET of QualityCategoryScores'
// keys: the org's own ingested checklist document's stated definition for
// that category, when one was found. Not all-or-nothing like
// QualityCategoryScores -- a category absent from this map is a real,
// expected case (no KB standard at all, or the org's document states no
// separate definition for that one category), not a parse failure. See
// frontend QualityGauge.categoryDescription for how this renders.
export type QualityCategoryChecklist = Record<string, string>;

export interface TraceLink {
  sourceLocalId: string;
  referenceName: string;
  displayName: string;
  targetKind: 'intraJob' | 'crossJob';
  targetLocalId?: string;
  targetCustomerId?: string;
  resolvedAdoId?: number;
  // 'needs_choice': a customer code several existing items carry; the reviewer picks (see `candidates`), and nothing is written until then.
  // 'skipped': the reviewer chose not to link a customer code that had several candidates.
  resolutionStatus: 'resolved' | 'unresolved' | 'pending' | 'needs_choice' | 'skipped';
  origin?: 'customer_code' | 'existing_item';
  // The entry that carries the link when that is not its source: a new Feature's link to an existing item under it is carried by that item.
  carrierLocalId?: string;
  // Customer-code links only (modules/pipeline/customer-links.ts): the existing items that carry the code, and why a link stayed unresolved.
  candidates?: { adoId: number; type: string; title: string; areaPath: string; parentId: number | null; customerId: string }[];
  lookup?: 'not_found' | 'failed';
}

// The canonical fields an entry keeps from its node (only when the node has them: the legacy path's entries are unchanged).
function canonicalFieldsOf(
  node: DryRunTreeNode,
): Pick<
  DryRunTreeNode,
  | 'statement'
  | 'statementNotes'
  | 'traceRefs'
  | 'proposedQualityScore'
  | 'proposedQualityCategoryScores'
  | 'proposedQualityChecks'
  | 'proposedQualityFailedCategories'
  | 'mappingArtifact'
  | 'canonicalParentLocalId'
> {
  const mapping = {
    ...(node.mappingArtifact ? { mappingArtifact: true } : {}),
    ...(node.canonicalParentLocalId ? { canonicalParentLocalId: node.canonicalParentLocalId } : {}),
  };
  if (!node.statement) return mapping;
  return {
    ...mapping,
    statement: node.statement,
    statementNotes: node.statementNotes ?? [],
    traceRefs: node.traceRefs ?? [],
    // A check-graded proposal with no graded category has no overall number, but its grades still travel.
    ...(node.proposedQualityScore != null || node.proposedQualityChecks
      ? {
          proposedQualityScore: node.proposedQualityScore ?? null,
          proposedQualityCategoryScores: node.proposedQualityCategoryScores ?? null,
          ...(node.proposedQualityChecks
            ? { proposedQualityChecks: node.proposedQualityChecks, proposedQualityFailedCategories: node.proposedQualityFailedCategories ?? null }
            : {}),
        }
      : {}),
  };
}

// Each node's section path: the titles of its Epic and Feature ancestors, outermost first. For the duplicate judge's context.
export function parentPathsOf(nodes: ReadonlyArray<Pick<DryRunTreeNode, 'localId' | 'parentLocalId' | 'type' | 'title'>>): Map<string, string[]> {
  const byId = new Map(nodes.map((node) => [node.localId, node]));
  const paths = new Map<string, string[]>();
  for (const node of nodes) {
    const path: string[] = [];
    const seen = new Set<string>();
    let parent = node.parentLocalId ? byId.get(node.parentLocalId) : undefined;
    while (parent && !seen.has(parent.localId)) {
      seen.add(parent.localId);
      if (parent.type === 'Epic' || parent.type === 'Feature') path.unshift(parent.title);
      parent = parent.parentLocalId ? byId.get(parent.parentLocalId) : undefined;
    }
    paths.set(node.localId, path);
  }
  return paths;
}

// What the duplicate check gets beyond the text and title (C4). Unknown values are left out, never guessed.
export interface DedupCanonicalContext {
  statement?: string;
  customerId?: string | null;
  parentPath?: string[];
}

export interface DryRunTreeNode {
  localId: string;
  parentLocalId: string | null;
  type: string;
  title: string;
  description: string;
  sourceHash: string;
  // Migration-safety fallback ONLY (see IdempotencyService.lookup's own
  // doc comment): the pre-identity_hash idempotency key
  // (sha256(description) alone -- ingestion's fidelity_hash) that every
  // IdempotencyMapping row recorded before identity_hash existed is keyed
  // on. A dual lookup (identity_hash first, this as fallback) is what lets
  // re-ingesting an already-ingested document still resolve to 'reuse'
  // instead of duplicating the whole tree in ADO. Never written to by
  // record() -- only ever read as a fallback.
  legacySourceHash?: string | null;
  // W1 content-aware identity (ingestion's identity_hash_v2 / content_hash, see ingestion/app/leveling/identity_v2.py): looked up
  // before sourceHash when IDENTITY_V2_ENABLED, so a renamed or shifted file still matches; the content hash tells an edited item from an
  // unchanged one under the same identity. Absent for an older ingestion result -- the lookup is then exactly the v1 one.
  identityHashV2?: string | null;
  contentHash?: string | null;
  customerId: string | null;
  // The canonical reading (ingestion's structure engine, inactive by default): the verbatim statement, its notes and trace references
  // kept apart. Absent on the legacy path. The statement is what the duplicate check and the original score read; `description` may
  // become a proposed rewrite, the statement never changes.
  statement?: string | null;
  statementNotes?: string[];
  traceRefs?: string[];
  // C10: the proposed rewrite's score (its description), beside qualityScore, which always belongs to the original statement.
  proposedQualityScore?: number | null;
  proposedQualityCategoryScores?: QualityCategoryScores | null;
  // The proposal's check results and the categories with an unmet condition (grading by KB conditions), like the original's below.
  proposedQualityChecks?: QualityCheckResult[] | null;
  proposedQualityFailedCategories?: string[] | null;
  // A node the Azure DevOps projection added for the configured hierarchy (a bridge Feature): generated, not a section of the document.
  mappingArtifact?: boolean;
  // On a node the projection moved under such an artifact: its parent in the document's own reading.
  canonicalParentLocalId?: string | null;
  // Per-Requirement, like customerId -- but NEVER auto-populated by
  // ingestion (always null coming from there). A manually-entered forward
  // reference to a Systems Engineering requirements-layer artifact this
  // Requirement is a basis for coverage of -- see ingestion's
  // WorkItemNode.se_coverage_ref's own docstring. Reviewer-editable via
  // editDiffEntry, same as customerId.
  seCoverageRef: string | null;
  areaPath: string;
  tags: string[];
  // What the file states (System.Tags, the Requirement Type field), the review marks (never written) and With AI review's suggested
  // wording (offered as the entry's suggestion, never applied). See ingestion's WorkItemNode; absent for an older ingestion result.
  fileTags?: string[];
  requirementType?: string | null;
  discipline?: string | null;
  derivedMarks?: string[];
  descriptionSuggestion?: string | null;
  // SURVEY-only signals (see ingestion's WorkItemNode) -- null/undefined for
  // BASELINE nodes and for any SURVEY node when scoring wasn't enabled.
  groundingScore?: number | null;
  // Every prompt whose answer was used for this item (ingestion WorkItemNode.prompts): stored for audit, never written to ADO.
  prompts?: { name: string; version: number; sha256: string }[];
  qualityScore?: number | null;
  qualityIssues?: string[];
  // Per-dimension 0-100 breakdown backing qualityScore -- see ingestion's
  // QualityCategoryScores docstring. undefined/null for BASELINE, or any
  // SURVEY node whose scoring entry was missing/malformed (same
  // all-or-nothing tolerance as qualityScore itself).
  qualityCategoryScores?: QualityCategoryScores | null;
  qualityCategoryChecklist?: QualityCategoryChecklist | null;
  qualityCategoryStatus?: QualityCategoryStatus | null;
  // Grading by checks: one result per check, and the weights the total used (null: equal). Absent when not graded by checks.
  qualityChecks?: QualityCheckResult[] | null;
  qualityCategoryWeights?: Record<string, number> | null;
  // The categories with an unmet knowledge-base condition (grading by KB conditions); any one flags the item. Null when not graded by checks.
  qualityFailedCategories?: string[] | null;
  // SWEEP.md section 7: the scoring model's own abstain channel (see
  // ingestion's QualityConfidence docstring). Same nullability convention as
  // qualityScore -- absent for BASELINE, for a manually-added entry, and
  // when the model's response carried no usable confidence value. A 'low'
  // value sets the existing flagged bit (isFlaggedDiffEntry); it never
  // invalidates the score or excludes the item from a count.
  qualityConfidence?: 'high' | 'medium' | 'low' | null;
  // Carried from ingestion's WorkItemNode (source_ref/child_type/trace_links)
  // so confirm() can eventually write a traceability link, classification
  // tags, and child-type-derived fields to ADO -- previously dropped at
  // pipeline.worker.ts and never reached this far.
  sourceRef?: DryRunSourceRef | null;
  childType?: string | null;
  traceLinks?: TraceLink[];
  // Carried from ingestion's WorkItemNode.figure_ids (SURVEY-only,
  // LLM-judged relevance) so confirm() knows which JobFigureFile rows to
  // attach to this created work item.
  figureIds?: string[];
  // Carried from ingestion's WorkItemNode.table_ids -- a non-empty list
  // means that table's HTML is already embedded into `description` (see
  // figureIds' doc comment for the same all-4-paths distinction). Not
  // consumed for attachment like figureIds -- table content has nothing to
  // attach separately, it's purely informational for the diff view.
  tableIds?: string[];
  // Carried from ingestion's WorkItemNode.table_html (a canonical reading): each table written into `description`, by table id, as the
  // exact HTML there, so a reviewer can move one table to another item and back (JobsService.moveTable).
  tableHtml?: Record<string, string>;
  // Carried from ingestion's WorkItemNode.uncaptioned_figure_ids -- figures
  // that folded into this node's span but produced no caption. Disjoint
  // from figureIds: a figure id appears in exactly one of the two lists.
  // Bytes for these are still retained by pipeline.worker.ts's prune step
  // (see its own doc comment) since an uncaptioned figure might still get
  // manually captioned/reviewed later.
  uncaptionedFigureIds?: string[];
  // SUBSET of uncaptionedFigureIds -- the figures among that list the vision
  // model judged insignificant/decorative rather than a genuine vision-call
  // failure (see ingestion's WorkItemNode.insignificant_figure_ids doc
  // comment). Carried through to DryRunDiffEntry at all 3 diffOneNode return
  // branches below, same requirement as uncaptionedFigureIds itself.
  insignificantFigureIds?: string[];
}

// Mirrors ingestion's IntegrityWarning (app.workitem.model) -- structured
// integrity signal replacing the old flat warning string. `severity` lets
// the frontend group by "already fixed" vs "needs your judgment" vs
// "something broke" instead of every warning reading as equally urgent
// prose. `raw` is the fully-formed human sentence -- always populated, so a
// client that doesn't recognize `kind` yet can still show something sane.
// `kind` is intentionally `string` (not a closed TS union) -- ingestion owns
// the closed vocabulary (WarningKind, app.workitem.model) and can add a kind
// without a matching orchestrator/frontend release; only severity's 3-value
// contract is enforced here.
export interface WarningRecord {
  kind: string;
  severity: 'auto_fixed' | 'needs_review' | 'pipeline_issue';
  nodeIds: string[];
  detail: Record<string, unknown>;
  raw: string;
  // Reviewer state, set by JobsService.setWarningsAcknowledged -- NOT part
  // of ingestion's IntegrityWarning (shared/schemas/work-item-tree.schema.json):
  // ingestion never emits it, so it is deliberately not in that contract.
  // Advisory only; confirm() never reads it.
  acknowledged?: boolean;
}

// A proposed rewrite a reviewer parked as "To be discussed": written to the work item's ADO Discussion (System.History) at confirm(),
// never merged into title/description (BASELINE keeps those verbatim).
// A type alias, not an interface: it is stored in the Job.dryRunDiff JSON column, and only an alias is assignable to Prisma's JSON input type.
// The assistant's latest suggestion for an item, kept with the item so it survives closing the chat and stepping to another item
// (DESIGN.md §11.4.6). Only the newest is kept; `decision` says what the reviewer did with it.
export type SuggestionDecision = 'pending' | 'accepted' | 'rejected' | 'discussed';
export type DiffSuggestion = {
  id: string;
  proposedTitle: string | null;
  proposedDescription: string | null;
  decision: SuggestionDecision;
  createdAt: string;
  // Who suggested it: the item's assistant (absent, the original meaning) or With AI review while the job ran.
  origin?: 'assistant' | 'ai_review';
};

// What an accepted suggestion replaced, so Undo can put it back exactly, scores included. `afterHash` identifies the text that was applied:
// a revert is refused once the item has been edited since, so it can never overwrite the reviewer's later work.
export type DiffRevision = {
  title: string;
  description: string;
  qualityScore?: number | null;
  qualityIssues?: string[];
  qualityCategoryScores?: QualityCategoryScores | null;
  qualityCategoryChecklist?: QualityCategoryChecklist | null;
  qualityCategoryStatus?: QualityCategoryStatus | null;
  // Grading by checks: one result per check, and the weights the total used (null: equal). Absent when not graded by checks.
  qualityChecks?: QualityCheckResult[] | null;
  qualityCategoryWeights?: Record<string, number> | null;
  // The categories with an unmet knowledge-base condition (grading by KB conditions); any one flags the item. Null when not graded by checks.
  qualityFailedCategories?: string[] | null;
  qualityConfidence?: 'high' | 'medium' | 'low' | null;
  qualityStale?: boolean;
  afterHash: string;
  createdAt: string;
};

export type DiscussionEntry = {
  id: string;
  proposedTitle?: string;
  proposedDescription?: string;
  createdAt: string;
};

export interface DryRunDiffEntry {
  localId: string;
  // An item that already exists: the Customer ID field this project holds (named at dry run), and the value the reviewer chose to write into it
  // if it is empty. Written only then, and never over a value.
  customerIdField?: string;
  customerIdFill?: { value: string };
  parentLocalId: string | null;
  type: string;
  title: string;
  description: string;
  action: 'create' | 'reuse' | 'dedup_skip';
  existingAdoId: number | null;
  // Set when the reviewer chose to create an item that had matched an existing one ("Create as new item"). The entry is then a plain
  // 'create' (existingAdoId and similarity are cleared) that remembers what it matched, so the choice can be undone.
  // `source` says what it was before the choice, so undo restores it: a skipped near-duplicate (absent) or an item flagged as changed
  // since it was written ('changed_since_written': a reuse whose text differs from the one in Azure DevOps).
  duplicateOf?: { existingAdoId: number; similarity: number | null; source?: 'changed_since_written' };
  // A 'dedup_skip' is only a proposal until the reviewer approves it: an unapproved one blocks the write (write-gate.ts), so no item
  // is left uncreated on a similarity guess alone. Cleared whenever the entry stops being a skip (create anyway, undo).
  skipApproved?: boolean;
  // The matched work item's text as the duplicate check stored it (its description), shown beside the proposed text so the reviewer
  // can compare them before approving the skip. Null when the match has no stored text. Only on 'dedup_skip' entries.
  matchedText?: string | null;
  // What the reviewer chose with it: whether the new item is linked into this job's tree (to its parent, and its children to it), and
  // whether it also gets a Related link to the item it matched (kept as a resolved trace link on the entry).
  duplicateOverride?: { linkTree: boolean; relateToExisting: boolean };
  // Distinct from 'reuse': an exact-hash match (idempotency lookup) is a
  // certain fact, while a 'dedup_skip' match comes from the embedding
  // service's probabilistic similarity judgment. similarity is populated
  // only for 'dedup_skip' entries so a reviewer can tell which kind of
  // match they're looking at.
  similarity: number | null;
  // Carried forward from the source node so confirm() can record idempotency
  // at the correct (per-node) granularity — Job.sourceHash is a whole-file
  // hash and cannot be used here; each node's own content hash is what the
  // idempotency map is actually keyed on. Found via the golden E2E script:
  // without this, a re-run always showed 'create' since confirm() had no
  // way to record the mapping using the same key diff() looks it up by.
  sourceHash: string;
  // W1, carried from DryRunTreeNode on every branch so confirm() can record the v2 row and the content hash beside the v1 row.
  identityHashV2?: string | null;
  contentHash?: string | null;
  // W1, set on a 'reuse' only. changedSinceWritten: the item matches one already written to ADO, but its content differs from what was
  // written; the action stays 'reuse' -- nothing is updated in ADO (D-W1b) -- and the job carries one changed_since_written warning.
  // writtenContentHash: the content hash stored with the matched row (null when the row predates W1). writtenText: the item's text as
  // it is in ADO, when the text check below fetched it. backfillIdentityV2: matched through a v1/legacy row, so confirm() adds the
  // missing v2 row (lazy backfill). contentCheckPending: transient, the matched row has no content hash, so
  // verifyExistingAdoIdsStillExist compares the text in ADO instead; it never survives that step.
  changedSinceWritten?: boolean;
  writtenContentHash?: string | null;
  writtenText?: string;
  backfillIdentityV2?: boolean;
  contentCheckPending?: boolean;
  customerId: string | null;
  // From the node's canonical reading (see DryRunTreeNode.statement); absent on the legacy path.
  statement?: string | null;
  statementNotes?: string[];
  traceRefs?: string[];
  // C10: the proposed rewrite's score (its description), beside qualityScore, which always belongs to the original statement.
  proposedQualityScore?: number | null;
  proposedQualityCategoryScores?: QualityCategoryScores | null;
  // The proposal's check results and the categories with an unmet condition (grading by KB conditions), like the original's below.
  proposedQualityChecks?: QualityCheckResult[] | null;
  proposedQualityFailedCategories?: string[] | null;
  // A node the Azure DevOps projection added for the configured hierarchy (a bridge Feature): generated, not a section of the document.
  mappingArtifact?: boolean;
  // On a node the projection moved under such an artifact: its parent in the document's own reading.
  canonicalParentLocalId?: string | null;
  // A canonical reading's item that no identity matched, held as a proposed skip because an item with its Customer ID already exists
  // (reconcileByCustomerId): 'customer_id', with how many items carry that ID. 'lookup_failed': the check could not run, so it is held too.
  // 'content': held as a proposed skip because an item already stored has exactly this statement's text, or contains it, or is part of it
  // (contentRelation 'same' | 'contained' | 'contains'): a re-upload read by another engine or model, a merge or a split.
  // 'unreconciled': this job's items already match written ones, so the document was imported before, and nothing matched this one.
  matchedBy?: 'customer_id' | 'lookup_failed' | 'content' | 'unreconciled';
  matchedCandidates?: number;
  contentRelation?: 'same' | 'contained' | 'contains';
  // The identity check could not run for this item ('lookup_failed'), or its identity is uncertain ('unreconciled'): the write waits for
  // the reviewer's decision.
  needsIdentityDecision?: boolean;
  seCoverageRef: string | null;
  tags: string[];
  // The file's own tags (written to System.Tags) and Requirement Type (written to the Requirement Type field, winning over a model's),
  // and the marks the review filters by (read from the requirement's text, never written).
  fileTags?: string[];
  requirementType?: string | null;
  discipline?: string | null;
  derivedMarks?: string[];
  groundingScore?: number | null;
  prompts?: { name: string; version: number; sha256: string }[];
  qualityScore?: number | null;
  qualityIssues?: string[];
  qualityCategoryScores?: QualityCategoryScores | null;
  qualityCategoryChecklist?: QualityCategoryChecklist | null;
  qualityCategoryStatus?: QualityCategoryStatus | null;
  // Grading by checks: one result per check, and the weights the total used (null: equal). Absent when not graded by checks.
  qualityChecks?: QualityCheckResult[] | null;
  qualityCategoryWeights?: Record<string, number> | null;
  // The categories with an unmet knowledge-base condition (grading by KB conditions); any one flags the item. Null when not graded by checks.
  qualityFailedCategories?: string[] | null;
  // Carried from DryRunTreeNode at all THREE diffOneNode return branches --
  // see figureIds' own doc comment for the confirmed, shipped bug caused by
  // updating fewer than all three.
  qualityConfidence?: 'high' | 'medium' | 'low' | null;
  sourceRef?: DryRunSourceRef | null;
  childType?: string | null;
  traceLinks?: TraceLink[];
  // Carried through from DryRunTreeNode.figureIds by diffOneNode below --
  // previously declared on DryRunTreeNode only and silently dropped at the
  // node -> diff-entry conversion (diffOneNode built each returned object
  // as an explicit literal, never including this field), which meant
  // jobs.service.ts's confirm()-time figure-attachment phase always iterated
  // an empty list: entry.figureIds was undefined on every persisted diff
  // entry, so no figure was EVER auto-attached to ADO regardless of what
  // ingestion captioned/stored. Real, confirmed bug -- see the fix at each
  // of diffOneNode's three return branches.
  figureIds?: string[];
  // Carried through from DryRunTreeNode.tableIds/uncaptionedFigureIds by
  // diffOneNode below, same all-3-branches requirement as figureIds above
  // -- see that field's own doc comment for the exact bug this guards
  // against.
  tableIds?: string[];
  // Carried through like tableIds (see DryRunTreeNode.tableHtml): what moveTable moves.
  tableHtml?: Record<string, string>;
  // Set by moveTable on the item a table was moved to: table id -> the item it came from, which alone may take it back (Undo).
  tableMovedFrom?: Record<string, string>;
  uncaptionedFigureIds?: string[];
  insignificantFigureIds?: string[];
  // Figures the reviewer chose not to attach (still listed above, so the choice is undoable).
  detachedFigureIds?: string[];
  excluded?: boolean;
  // Section ingestion generated for this node (proposed acceptance criteria, or a "Needs author input" note), held apart from
  // `description` so it reaches ADO only when the reviewer accepts it (JobsService.setProposalAccepted; confirm() writes it via
  // composeAdoDescriptionHtml). Set by the worker after the diff, so diffOneNode's return branches do not carry it. Absent = no proposal.
  proposal?: DiffProposal | null;
  proposalAccepted?: boolean;
  // The business impact ingestion drafted for this Requirement, held apart like the proposal (description-html.ts splitProposal), and
  // whether the reviewer accepted it: confirm() writes it to the field Start chose (Job.targetProfile) only then. Absent/null = none.
  impact?: DiffImpact | null;
  impactAccepted?: boolean;
  // Reviewer-parked rewrites (JobsService.addDiscussionEntry); written to ADO Discussion by confirm(), baseline text untouched.
  discussion?: DiscussionEntry[];
  // The assistant's newest suggestion for this item and what the reviewer did with it; and what an accepted one replaced (for Undo).
  suggestion?: DiffSuggestion | null;
  previousRevision?: DiffRevision | null;
  // The type the item had before the reviewer changed it (JobsService.changeDiffEntryType), so Undo can put it back. Absent when unchanged.
  retypedFrom?: string;
  // Reviewer has checked this item (see JobsService.setDiffEntriesReviewed).
  // Advisory progress state for working through integrity warnings --
  // confirm() never reads it, so it never changes what is written to ADO.
  reviewed?: boolean;
  isManual?: boolean;
  // CR-7d rescore: set by JobsService.editDiffEntry whenever a patch
  // changes `description` on an entry that already carries a qualityScore
  // -- the score was judged against the PREVIOUS text and no longer
  // reflects the current one. Cleared (false) by JobsService.rescoreDiffEntry
  // once a fresh score for the CURRENT text is persisted. Never implies the
  // score itself was zeroed -- the last-known numbers are kept, only their
  // freshness is in question (see QualityGauge's Stale rendering).
  qualityStale?: boolean;
}

/**
 * Resolves crossJob trace links (targets outside the current job's tree) to
 * a real ADO id via an exact customer-ID field match, at dry-run build time
 * — so the diff view can show resolution status before the user ever
 * confirms. intraJob links are left untouched here; they resolve during
 * confirm() once their sibling gets a real ADO id (see jobs.service.ts).
 * Per the project's "never block" philosophy: no match, more than one
 * match, or the query itself failing all become 'unresolved', never a
 * thrown error — an unresolved link just doesn't get written later.
 */
export async function resolveCrossJobTraceLinks(
  links: TraceLink[],
  queryByCustomerId: (customerId: string) => Promise<number[]>,
  concurrency = 8,
): Promise<TraceLink[]> {
  // Real perf gap this closes: links sharing the same target customer-id
  // (a real, common case -- several requirements in one document can all
  // reference the same external item) each issued their own sequential
  // WIQL query. Dedupe the distinct target set first, then resolve with
  // bounded concurrency so large documents never burst unboundedly.
  const distinctCustomerIds = new Set<string>();
  for (const link of links) {
    if (link.targetKind === 'crossJob' && link.targetCustomerId !== undefined) {
      distinctCustomerIds.add(link.targetCustomerId);
    }
  }
  const idsByCustomerId = new Map<string, number[] | null>();
  await mapWithConcurrency(Array.from(distinctCustomerIds), concurrency, async (customerId) => {
    try {
      idsByCustomerId.set(customerId, await queryByCustomerId(customerId));
    } catch {
      idsByCustomerId.set(customerId, null);
    }
  });
  return links.map((link) => {
    if (link.targetKind !== 'crossJob' || link.targetCustomerId === undefined) return link;
    const ids = idsByCustomerId.get(link.targetCustomerId);
    if (ids && ids.length === 1) {
      return { ...link, resolvedAdoId: ids[0], resolutionStatus: 'resolved' as const };
    }
    return { ...link, resolutionStatus: 'unresolved' as const };
  });
}

/**
 * Real gap this closes (confirmed live): a `reuse`/`dedup_skip` match is
 * recorded once (IdempotencyMapping at confirm-time, or the Chroma dedup
 * vector store at confirm/backfill-time) and trusted forever after, with
 * no re-check against ADO's CURRENT state -- an item genuinely created by
 * this app, then deleted directly in ADO by someone/something else,
 * silently kept matching every future job against a dead reference (the
 * diff view showed a "Near-duplicate of WI-533"/"Links to WI-533" chip
 * whose link opens a real, correctly-formed ADO URL that resolves to
 * nothing).
 *
 * Collects the distinct existingAdoId across every reuse/dedup_skip entry
 * (a small set relative to the full node list -- 43 on a real 554-node
 * job, not one extra API call per node) and verifies them in ONE batched
 * call. Any id NOT present in the result is downgraded to a fresh
 * 'create' entry -- same shape a node that never matched anything already
 * gets, so no new DryRunDiffEntry fields are needed. `getWorkItemsBatch`
 * is a callback (not a concrete McpClient import) for the same reason
 * resolveCrossJobTraceLinks above takes `queryByCustomerId` as a callback
 * -- this module stays independent of the pipeline module.
 *
 * Fail-open, same "never block the job over an optional verification"
 * convention as dryRunService.diff's own dedupCheck catch: any exception
 * from the batch call itself (ADO outage, expired credential) returns
 * `diff` completely untouched -- an unverified match is exactly today's
 * pre-existing behavior, not a regression.
 *
 * `onError` (optional): previously this catch was completely silent -- a
 * failed verification pass was indistinguishable from a successful one that
 * happened to confirm every match, both from logs (nothing printed either
 * way) and from the job's own persisted state (confirmed live: a stale
 * dedup_skip match survived to review with zero trace of whether existence
 * verification ever ran). The caller decides what to do with the message
 * (log it, surface it as a job warning) -- this function's own fail-open
 * behavior is unchanged either way.
 */
export async function verifyExistingAdoIdsStillExist(
  diff: DryRunDiffEntry[],
  getWorkItemsBatch: (ids: number[]) => Promise<{ id: number; fields?: Record<string, string> }[]>,
  onError?: (message: string) => void,
  // W1: compare the text in ADO for a 'reuse' whose mapping has no content hash (contentCheckPending), in the same batched call. Only
  // for verbatim (BASELINE) text: a SURVEY description is the model's wording and differs run to run, so it is never compared.
  options: { compareText?: boolean } = {},
): Promise<DryRunDiffEntry[]> {
  const idsToVerify = [
    ...new Set(diff.filter((e) => e.existingAdoId !== null).map((e) => e.existingAdoId as number)),
  ];
  if (idsToVerify.length === 0) {
    return diff;
  }
  let stillExisting: Set<number>;
  let descriptionById: Map<number, string | undefined>;
  try {
    const items = await getWorkItemsBatch(idsToVerify);
    stillExisting = new Set(items.map((item) => item.id));
    descriptionById = new Map(items.map((item) => [item.id, item.fields?.['System.Description']]));
  } catch (error) {
    onError?.(
      `Could not verify whether ${idsToVerify.length} matched ADO work item(s) still exist -- ` +
        `showing them unverified. (${error instanceof Error ? error.message : String(error)})`,
    );
    return diff.map((entry) => (entry.contentCheckPending ? withoutKeys(entry, ['contentCheckPending']) : entry));
  }
  return diff.map((entry) => {
    if (entry.existingAdoId === null) {
      return entry;
    }
    if (!stillExisting.has(entry.existingAdoId)) {
      return { ...withoutKeys(entry, IDENTITY_MATCH_KEYS), action: 'create' as const, existingAdoId: null, similarity: null };
    }
    if (!entry.contentCheckPending) {
      return entry;
    }
    const checked = withoutKeys(entry, ['contentCheckPending']);
    const adoDescription = descriptionById.get(entry.existingAdoId);
    if (!options.compareText || typeof adoDescription !== 'string') {
      return checked;
    }
    const writtenText = stripHtmlTags(withoutAiLabel(adoDescription)); // the label req2ado adds is not the item's text
    const currentText = normaliseText(stripHtmlTags(toAdoDescriptionHtml(entry.description)));
    // A prefix, not equal and not merely contained: an accepted acceptance-criteria section is written AFTER the description, so what was
    // written starts with the current text. Words cut from it, or text before it, mean the item says something else now.
    if (currentText === '' || normaliseText(writtenText).startsWith(currentText)) {
      return { ...checked, writtenContentHash: entry.contentHash ?? null };
    }
    return { ...checked, changedSinceWritten: true, writtenText: writtenText.slice(0, WRITTEN_TEXT_MAX_CHARS) };
  });
}

// What a 'reuse' match set on an entry (W1); dropped with the match when its ADO item no longer exists.
const IDENTITY_MATCH_KEYS = ['changedSinceWritten', 'writtenContentHash', 'writtenText', 'backfillIdentityV2', 'contentCheckPending'] as const;
// Kept on the entry for the reviewer to compare; long enough for a requirement, bounded so the stored diff stays small.
const WRITTEN_TEXT_MAX_CHARS = 4000;

function withoutKeys(entry: DryRunDiffEntry, keys: readonly (keyof DryRunDiffEntry)[]): DryRunDiffEntry {
  const copy = { ...entry };
  for (const key of keys) delete copy[key];
  return copy;
}

function normaliseText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * W1: the job's one changed_since_written warning (a Check notice, never in the write gate's Fix list), listing every item that matches
 * one already in ADO whose content differs. Null when nothing changed.
 */
/**
 * Re-upload safety for a canonical reading (SSE). Its items' identities come from another reading of the document (another engine,
 * model, section path, boundary or split), so an identity hash that does not match proves nothing: the item may already be in Azure DevOps.
 * An item of the reading that no identity matched and that carries a Customer ID is looked up by that ID; if an item with it exists, the
 * entry becomes a proposed skip of that item (matchedBy 'customer_id'), which the write gate holds until the reviewer approves the skip or
 * creates the item as new (needsSkipApproval). A failed lookup holds the entry the same way ('lookup_failed'): never a silent create. The
 * legacy path's entries (no statement) are untouched.
 */
export async function reconcileByCustomerId(
  diff: DryRunDiffEntry[],
  queryIds: (customerId: string) => Promise<number[]>,
  concurrency = 8,
): Promise<DryRunDiffEntry[]> {
  const distinctCustomerIds = new Set<string>();
  for (const entry of diff) {
    if (entry.statement && entry.customerId && entry.action === 'create' && !entry.duplicateOf) {
      distinctCustomerIds.add(entry.customerId);
    }
  }
  const idsByCustomerId = new Map<string, number[] | null>();
  await mapWithConcurrency(Array.from(distinctCustomerIds), concurrency, async (customerId) => {
    try {
      idsByCustomerId.set(customerId, await queryIds(customerId));
    } catch {
      idsByCustomerId.set(customerId, null);
    }
  });
  return diff.map((entry) => {
    if (!entry.statement || !entry.customerId || entry.action !== 'create' || entry.duplicateOf) return entry;
    const ids = idsByCustomerId.get(entry.customerId);
    if (!ids) {
      return { ...entry, matchedBy: 'lookup_failed' as const, needsIdentityDecision: true };
    }
    if (ids.length === 0) return entry;
    return {
      ...entry,
      action: 'dedup_skip' as const,
      existingAdoId: ids[0],
      similarity: null,
      matchedBy: 'customer_id' as const,
      matchedCandidates: ids.length,
    };
  });
}

function contentRelationOf(relation: string | null | undefined): 'same' | 'contained' | 'contains' {
  return relation === 'contained' || relation === 'contains' ? relation : 'same';
}

/**
 * Uncoded re-upload safety for a canonical reading. Its identities never match another engine's or model's (another section path, boundary,
 * split or merge), so a create can be a requirement already in Azure DevOps under a different identity. When the job shows the document
 * was imported before -- one of its items reused, matched by Customer ID or by exact text -- every item still to be created that has no
 * Customer ID is held ('unreconciled') until the reviewer decides it: never a silent create. Nothing is matched, moved or deleted by
 * similarity. Coded items were already looked up by their Customer ID (reconcileByCustomerId) and are not held again. Requirements only: a
 * heading has no Customer ID to match by (owner, 2026-12-28); the wizard lists headings with nothing under them.
 */
export function holdUnreconciledIdentities(diff: DryRunDiffEntry[]): DryRunDiffEntry[] {
  const importedBefore = diff.some((entry) => entry.action === 'reuse' || entry.matchedBy === 'customer_id' || entry.matchedBy === 'content');
  if (!importedBefore) return diff;
  return diff.map((entry) =>
    entry.action === 'create' && entry.type === 'Requirement' && !entry.customerId && !entry.needsIdentityDecision
      ? { ...entry, matchedBy: 'unreconciled' as const, needsIdentityDecision: true }
      : entry,
  );
}

export function changedSinceWrittenWarning(diff: DryRunDiffEntry[]): WarningRecord | null {
  const nodeIds = diff.filter((entry) => entry.changedSinceWritten === true).map((entry) => entry.localId);
  if (nodeIds.length === 0) return null;
  const matches =
    nodeIds.length === 1
      ? '1 item matches an item already in Azure DevOps whose text differs.'
      : `${nodeIds.length} items match items already in Azure DevOps whose text differs.`;
  return {
    kind: 'changed_since_written',
    severity: 'needs_review',
    nodeIds,
    detail: { count: nodeIds.length },
    raw: `${matches} Nothing was updated in Azure DevOps.`,
  };
}

// A node's idempotency match: the ADO id it reuses, plus the W1 fields the match sets on its entry.
interface IdentityMatch {
  existingAdoId: number;
  fields: Partial<DryRunDiffEntry>;
}

// Only the W1 fields a node actually has, so an entry from an older ingestion result keeps exactly its previous shape.
/**
 * What the file states and the review reads, carried onto every entry (all three diffOneNode branches): the file's tags and Requirement
 * Type, the review marks, and With AI review's suggested wording as the entry's pending suggestion -- the same slot the item's assistant
 * uses, so the reviewer accepts, discusses or rejects it the same way. Its id is derived from the item, so the same tree gives the same diff.
 */
function fileReadFieldsOf(node: DryRunTreeNode): Pick<DryRunDiffEntry, 'fileTags' | 'requirementType' | 'discipline' | 'derivedMarks' | 'suggestion'> {
  return {
    ...(node.fileTags?.length ? { fileTags: node.fileTags } : {}),
    ...(node.requirementType ? { requirementType: node.requirementType } : {}),
    ...(node.type === 'Requirement' && node.discipline ? { discipline: node.discipline } : {}),
    ...(node.derivedMarks?.length ? { derivedMarks: node.derivedMarks } : {}),
    ...(node.descriptionSuggestion
      ? {
          suggestion: {
            id: `ai-review-${node.localId}`,
            proposedTitle: null,
            proposedDescription: node.descriptionSuggestion,
            decision: 'pending' as const,
            createdAt: new Date(0).toISOString(),
            origin: 'ai_review' as const,
          },
        }
      : {}),
  };
}

function identityFieldsOf(node: DryRunTreeNode): Pick<DryRunDiffEntry, 'identityHashV2' | 'contentHash'> {
  return {
    ...(node.identityHashV2 !== undefined ? { identityHashV2: node.identityHashV2 } : {}),
    ...(node.contentHash !== undefined ? { contentHash: node.contentHash } : {}),
  };
}

/**
 * Pure diff against the idempotency map — no MCP tool call, no ADO write.
 * Satisfies Phase 7's DoD "dry-run diff" and config.yaml's dry_run: true
 * default: a caller can show this diff to a user for confirmation before
 * performing any real write-back.
 */
@Injectable()
export class DryRunService {
  // Matches JobsService's writeConcurrency convention/default exactly --
  // every node's idempotency lookup (and, on a follow-up job, dedup check)
  // is independent of every other node's, so bounding concurrency instead
  // of running them one at a time cuts wall time roughly proportionally
  // for a document with hundreds of leveled nodes.
  //
  // identityV2Enabled (IDENTITY_V2_ENABLED, W1): look nodes up by identity_hash_v2 first and flag a reuse whose content changed. False
  // restores the v1 lookup exactly; it is also what a node without a v2 identity (an older ingestion result) gets either way.
  constructor(
    private readonly concurrency: number = 8,
    private readonly identityV2Enabled: boolean = true,
  ) {}

  async diff(
    nodes: DryRunTreeNode[],
    idempotencyService: IdempotencyService,
    // localId: which item is being checked (the decision log keys on it); the first four are what is compared.
    dedupCheck?: (
      text: string,
      title: string,
      areaPath: string,
      typeCategory: string,
      localId: string,
      // What the canonical reading gives the duplicate judge (C4): the statement, the printed Customer ID and the section path.
      canonical?: DedupCanonicalContext,
    ) => Promise<{
      isDuplicate: boolean;
      matchedItemId: string | null;
      similarity: number | null;
      matchedText?: string | null;
      contentMatchItemId?: string | null;
      contentRelation?: string | null;
    }>,
    // Optional -- previously this burst (confirmed live: ~543 calls on a
    // real job) published NO progress signal at all, so the UI showed
    // nothing for however long it took. `completed`/`total` (not a
    // percentage) so a caller decides its own display format; called after
    // EVERY node rather than throttled, since the redis publish this
    // drives is trivial next to the per-node idempotency/embed/Chroma
    // round trips already happening. `currentTitle` is whichever node JUST
    // finished (not a "now starting" signal -- concurrency=8 means several
    // are in flight at once, there's no single "current" node to report
    // before completion) -- previously the dedup-check narration carried
    // only a bare N-of-M count with no way to tell which items were
    // actually involved.
    onProgress?: (completed: number, total: number, currentTitle: string) => void,
  ): Promise<DryRunDiffEntry[]> {
    // One batched idempotency-mapping lookup for the WHOLE tree, not one
    // findFirst per node (N+1 -- 500-1100+ DB round trips on a large
    // document, bounded to 8-concurrent so it doesn't stampede, but still
    // 60-130+ sequential batches of latency). Every node's own hash, plus
    // its legacy-hash fallback when present and different, is prefetched
    // here; diffOneNode below reads this map synchronously instead of
    // awaiting a per-node DB call.
    let match: (node: DryRunTreeNode) => IdentityMatch | null;
    if (this.identityV2Enabled && nodes.some((node) => node.identityHashV2)) {
      const rows = await idempotencyService.lookupMappings(
        nodes.flatMap((node) => this.candidateHashes(node).map(({ hash }) => ({ sourceHash: hash, areaPath: node.areaPath }))),
      );
      match = (node) => this.matchByIdentity(node, rows);
    } else {
      const idempotencyKeys: { sourceHash: string; areaPath: string }[] = [];
      for (const node of nodes) {
        idempotencyKeys.push({ sourceHash: node.sourceHash, areaPath: node.areaPath });
        const legacyHash = node.legacySourceHash ?? undefined;
        if (legacyHash !== undefined && legacyHash !== node.sourceHash) {
          idempotencyKeys.push({ sourceHash: legacyHash, areaPath: node.areaPath });
        }
      }
      const idempotencyMap = await idempotencyService.lookupMany(idempotencyKeys);
      match = (node) => {
        const existingAdoId = this.resolveExistingAdoId(node, idempotencyMap);
        return existingAdoId === null ? null : { existingAdoId, fields: {} };
      };
    }

    const parentPaths = parentPathsOf(nodes);
    let completedCount = 0;
    const settled = await mapWithConcurrency(nodes, this.concurrency, async (node) => {
      try {
        return await this.diffOneNode(node, match, dedupCheck, parentPaths.get(node.localId));
      } finally {
        completedCount += 1;
        onProgress?.(completedCount, nodes.length, node.title);
      }
    });

    // Preserve the exact pre-parallelization failure semantics: a failed
    // idempotency lookup previously propagated straight out and aborted the
    // whole diff() call (and the pipeline job with it) -- lookupMany above
    // is a plain awaited call BEFORE mapWithConcurrency even starts, so a
    // rejection there already propagates the same way, even earlier. This
    // re-throw covers any OTHER unexpected exception inside diffOneNode
    // (mapWithConcurrency captures per-item exceptions into a rejected
    // result rather than letting them propagate on their own) -- re-throw
    // the first one here so such a failure still fails the job exactly as
    // before, instead of silently degrading into a partial/incomplete diff.
    const firstError = settled.find((r) => r.status === 'rejected');
    if (firstError && firstError.status === 'rejected') {
      throw firstError.reason;
    }
    return settled.map((r) => (r as { status: 'fulfilled'; value: DryRunDiffEntry }).value);
  }

  // Same two-tier resolution IdempotencyService.lookup() used to do
  // per-node (new identity_hash first, legacy fidelity_hash fallback) --
  // now a synchronous read against the whole-batch map diff() prefetched,
  // instead of a second DB round trip per node on a miss.
  private resolveExistingAdoId(node: DryRunTreeNode, idempotencyMap: Map<string, number>): number | null {
    const direct = idempotencyMap.get(idempotencyMapKey(node.sourceHash, node.areaPath));
    if (direct !== undefined) return direct;
    const legacyHash = node.legacySourceHash ?? undefined;
    if (legacyHash === undefined || legacyHash === node.sourceHash) return null;
    return idempotencyMap.get(idempotencyMapKey(legacyHash, node.areaPath)) ?? null;
  }

  // W1 lookup order (the generalised legacySourceHash fallback): identity v2, then the v1 position hash, then the legacy text hash.
  private candidateHashes(node: DryRunTreeNode): { hash: string; version: 1 | 2 }[] {
    const hashes: { hash: string; version: 1 | 2 }[] = [];
    // Only a Requirement is matched by identity v2: its identity is its own wording, which is what a follow-up file is about. An Epic or a
    // Feature is identified by its heading, and "Introduction" or "Scope" is the same heading in unrelated documents, so a v2 match would let
    // one document adopt another's sections. They keep matching by the v1 hash (which includes the file name), as before.
    if (node.identityHashV2 && node.type === 'Requirement') hashes.push({ hash: node.identityHashV2, version: 2 });
    for (const hash of [node.sourceHash, node.legacySourceHash]) {
      if (hash && !hashes.some((candidate) => candidate.hash === hash)) hashes.push({ hash, version: 1 });
    }
    return hashes;
  }

  private matchByIdentity(
    node: DryRunTreeNode,
    rows: Map<string, { adoWorkItemId: number; contentHash: string | null }>,
  ): IdentityMatch | null {
    for (const { hash, version } of this.candidateHashes(node)) {
      const row = rows.get(idempotencyMapKey(hash, node.areaPath));
      if (!row) continue;
      const fields: Partial<DryRunDiffEntry> = { writtenContentHash: row.contentHash };
      if (version === 1 && node.identityHashV2 && node.type === 'Requirement') fields.backfillIdentityV2 = true;
      if (node.contentHash && row.contentHash && node.contentHash !== row.contentHash) fields.changedSinceWritten = true;
      else if (node.contentHash && !row.contentHash) fields.contentCheckPending = true;
      return { existingAdoId: row.adoWorkItemId, fields };
    }
    return null;
  }

  private async diffOneNode(
    node: DryRunTreeNode,
    match: (node: DryRunTreeNode) => IdentityMatch | null,
    // localId: which item is being checked (the decision log keys on it); the first four are what is compared.
    dedupCheck?: (
      text: string,
      title: string,
      areaPath: string,
      typeCategory: string,
      localId: string,
      // What the canonical reading gives the duplicate judge (C4): the statement, the printed Customer ID and the section path.
      canonical?: DedupCanonicalContext,
    ) => Promise<{
      isDuplicate: boolean;
      matchedItemId: string | null;
      similarity: number | null;
      matchedText?: string | null;
      contentMatchItemId?: string | null;
      contentRelation?: string | null;
    }>,
    // The titles of the node's Epic/Feature ancestors, outermost first (see parentPathsOf).
    parentPath?: string[],
  ): Promise<DryRunDiffEntry> {
    {
      const identity = { ...identityFieldsOf(node), ...fileReadFieldsOf(node) };
      const matched = match(node);
      if (matched !== null) {
        const { existingAdoId } = matched;
        return {
          ...identity,
          ...matched.fields,
          localId: node.localId, parentLocalId: node.parentLocalId, type: node.type,
          title: node.title, description: node.description, action: 'reuse' as const,
          existingAdoId, similarity: null, sourceHash: node.sourceHash, customerId: node.customerId, ...canonicalFieldsOf(node),
          seCoverageRef: node.seCoverageRef,
          tags: node.tags, groundingScore: node.groundingScore, prompts: node.prompts, qualityScore: node.qualityScore,
          qualityIssues: node.qualityIssues, qualityCategoryScores: node.qualityCategoryScores,
          qualityCategoryChecklist: node.qualityCategoryChecklist, qualityCategoryStatus: node.qualityCategoryStatus,
          qualityChecks: node.qualityChecks, qualityCategoryWeights: node.qualityCategoryWeights, qualityFailedCategories: node.qualityFailedCategories,
          qualityConfidence: node.qualityConfidence,
          sourceRef: node.sourceRef, childType: node.childType,
          traceLinks: node.traceLinks, figureIds: node.figureIds,
          tableIds: node.tableIds, ...(node.tableHtml ? { tableHtml: node.tableHtml } : {}), uncaptionedFigureIds: node.uncaptionedFigureIds,
          insignificantFigureIds: node.insignificantFigureIds,
        };
      }
      if (dedupCheck) {
        // Fail OPEN, never closed: an embedding-service outage must not fail
        // BASELINE jobs, which had zero LLM/embed dependency before this
        // phase — that would be a straight regression introduced by an
        // unrelated feature. On any dedup-check error, log it and fall
        // through to the same 'create' path as if dedup were never enabled;
        // creating a possible duplicate is always safer than blocking every
        // submission on a dedup-service hiccup.
        try {
          // Strip HTML before the similarity check -- node.description is
          // req2ado's own generated rich-text HTML (plain prose today,
          // increasingly table-markup-heavy as table fidelity ships), while
          // backfill.service.ts's equivalent seeding call
          // (resolveBackfillableRealTypes's caller, backfillAreaPath)
          // already strips ADO's own System.Description HTML with this
          // SAME stripHtmlTags before embedding it. Confirmed real
          // asymmetry (see stripHtmlTags's own doc comment): comparing raw
          // HTML against backfill's stripped text cost ~2.5 similarity
          // points on plain prose alone, byte-identical content scoring
          // 0.975 instead of 1.0 -- a table-bearing description carries far
          // more markup per character of real content than a <p> wrapper
          // ever did, so the same asymmetry left unfixed here would widen
          // sharply and risk real duplicate ADO item creation for exactly
          // the requirements this feature touches.
          const dedupResult = await dedupCheck(stripHtmlTags(node.description), node.title, node.areaPath, node.type, node.localId, {
            ...(node.statement ? { statement: node.statement } : {}),
            customerId: node.customerId,
            ...(parentPath && parentPath.length > 0 ? { parentPath } : {}),
          });
          // A canonical statement whose text is already stored is held as a proposed skip of that item even below the similarity threshold:
          // exact text is identity evidence for a re-upload read by another engine or model, and the reviewer decides (needsSkipApproval).
          const byContent = !dedupResult.isDuplicate && !!node.statement && !!dedupResult.contentMatchItemId;
          const matchedItemId = byContent ? (dedupResult.contentMatchItemId as string) : dedupResult.matchedItemId;
          const matchedAdoId = matchedItemId !== null ? Number(matchedItemId) : null;
          // A bad dedup-store record (matchedItemId not a real numeric ADO
          // id) must fall through to 'create' below, same "creating a
          // possible duplicate is always safer" philosophy as this whole
          // block -- Number.isFinite guards against Number(...) silently
          // producing NaN here and propagating into a PATCH .../workItems/NaN
          // call (confirm()'s adoIdByLocalId map) and a NaN audit-table write.
          if ((dedupResult.isDuplicate || byContent) && matchedAdoId !== null && Number.isFinite(matchedAdoId)) {
            return {
              ...identity,
              ...(byContent ? { matchedBy: 'content' as const, contentRelation: contentRelationOf(dedupResult.contentRelation) } : {}),
              localId: node.localId, parentLocalId: node.parentLocalId, type: node.type,
              title: node.title, description: node.description, action: 'dedup_skip' as const,
              existingAdoId: matchedAdoId, similarity: dedupResult.similarity, matchedText: dedupResult.matchedText ?? null,
              sourceHash: node.sourceHash, customerId: node.customerId, ...canonicalFieldsOf(node), seCoverageRef: node.seCoverageRef, tags: node.tags,
              groundingScore: node.groundingScore, prompts: node.prompts, qualityScore: node.qualityScore, qualityIssues: node.qualityIssues,
              qualityCategoryScores: node.qualityCategoryScores, qualityCategoryChecklist: node.qualityCategoryChecklist,
              qualityCategoryStatus: node.qualityCategoryStatus,
              qualityChecks: node.qualityChecks, qualityCategoryWeights: node.qualityCategoryWeights, qualityFailedCategories: node.qualityFailedCategories,
              qualityConfidence: node.qualityConfidence,
              sourceRef: node.sourceRef, childType: node.childType, traceLinks: node.traceLinks,
              figureIds: node.figureIds,
              tableIds: node.tableIds, ...(node.tableHtml ? { tableHtml: node.tableHtml } : {}), uncaptionedFigureIds: node.uncaptionedFigureIds,
              insignificantFigureIds: node.insignificantFigureIds,
            };
          }
        } catch (error) {
          // eslint-disable-next-line no-console -- operational visibility for a fail-open path, not app logging
          console.error(`Dedup check failed for node ${node.localId}, falling through to 'create':`, error);
        }
      }
      return {
        ...identity,
        localId: node.localId, parentLocalId: node.parentLocalId, type: node.type,
        title: node.title, description: node.description, action: 'create' as const,
        existingAdoId: null, similarity: null, sourceHash: node.sourceHash, customerId: node.customerId, ...canonicalFieldsOf(node),
        seCoverageRef: node.seCoverageRef,
        tags: node.tags, groundingScore: node.groundingScore, prompts: node.prompts, qualityScore: node.qualityScore,
        qualityIssues: node.qualityIssues, qualityCategoryScores: node.qualityCategoryScores,
        qualityCategoryChecklist: node.qualityCategoryChecklist, qualityCategoryStatus: node.qualityCategoryStatus,
          qualityChecks: node.qualityChecks, qualityCategoryWeights: node.qualityCategoryWeights, qualityFailedCategories: node.qualityFailedCategories,
        qualityConfidence: node.qualityConfidence,
        sourceRef: node.sourceRef, childType: node.childType,
        traceLinks: node.traceLinks, figureIds: node.figureIds,
        tableIds: node.tableIds, ...(node.tableHtml ? { tableHtml: node.tableHtml } : {}), uncaptionedFigureIds: node.uncaptionedFigureIds,
        insignificantFigureIds: node.insignificantFigureIds,
      };
    }
  }
}
