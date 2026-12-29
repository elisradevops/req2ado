/* eslint-disable */
/**
 * This file was automatically generated from shared/schemas/work-item-tree.schema.json.
 * DO NOT EDIT — run `pnpm --filter @req2ado/shared-ts generate` instead.
 */

/**
 * Canonical hierarchy produced by the leveling engine, ready for distillation and MCP write-back. Single source of truth — generate TS types (shared/ts) and pydantic models (shared/py) from this file.
 */
export interface WorkItemTree {
  nodes: WorkItemNode[];
  /**
   * Non-fatal integrity signals surfaced to a human reviewer. Always [] for BASELINE.
   */
  warnings?: IntegrityWarning[];
  kb_citations?: KbCitation[];
  /**
   * How much of the user's Knowledge Base a SURVEY run could use versus did cite. null when no KB grounding ran (BASELINE, or SURVEY without KB dependencies) or the file listing failed; absent on trees produced before this field existed.
   */
  kb_coverage?: KbCoverage | null;
  trace_links?: TraceLink[];
  /**
   * The pattern that reads this document's customer code, built in code from the shape the rulebook states. The orchestrator reads the same code out of Azure DevOps values with it. Null when the file has no customer-code rule or it is switched off.
   */
  customer_code_pattern?: string | null;
  /**
   * Doc-wide (never per-node): figures SURVEY's figure/table mapping stage judged structurally irrelevant to every work item, or could not place because the mapping call failed. Never present in any node's figure_ids. Always [] for BASELINE.
   */
  excluded_figure_ids?: string[];
  /**
   * Doc-wide (never per-node): tables SURVEY's figure/table mapping stage judged structurally irrelevant to every work item, or could not place because the mapping call failed. Never present in any node's table_ids. Always [] for BASELINE.
   */
  excluded_table_ids?: string[];
}
export interface WorkItemNode {
  local_id: string;
  type: 'Epic' | 'Feature' | 'Requirement';
  parent_local_id: string | null;
  title: string;
  description: string;
  customer_id?: string | null;
  /**
   * The customer requirements this table row names, read from the column and shape the file's rulebook states. Not this item's identity (customer_id stays its own). Each is looked up in Azure DevOps to link the item to the customer's requirement. An empty array: the row was read and names none. Null: not a row the rule reads (a requirement in running text, or the rule is off).
   */
  customer_codes?: string[] | null;
  /**
   * Manually-entered forward reference to a Systems Engineering requirements-layer artifact this Requirement is a basis for coverage of. Requirement-only, like customer_id. NEVER auto-populated/inferred by ingestion -- always null out of ingestion, reviewer-supplied only before confirm. No matching/linking logic exists for this field; it is a hook to hold a future reference, not a resolved relation.
   */
  se_coverage_ref?: string | null;
  /**
   * The canonical reading's verbatim requirement statement (structure engine, SSE). Null on every other path. Never changed by enrichment; description may become a proposed rewrite.
   */
  statement?: string | null;
  /**
   * Notes, conditions and explanations belonging to the requirement, verbatim, kept apart from its statement (canonical reading only).
   */
  statement_notes?: string[];
  /**
   * The requirement's trace references (e.g. 'Satisfies: ...'), verbatim, kept apart from its statement and never compared or scored (canonical reading only).
   */
  trace_refs?: string[];
  source_ref: {
    document_path: string;
    start_offset: number;
    end_offset: number;
    page?: number | null;
    /**
     * Last page this node's folded content covers. Null means same as page, or unknown -- never set without page also being set.
     */
    page_end?: number | null;
    /**
     * Null when page/page_end came from the file's own real pagination (PDF, OCR, pptx slide index). 'rendered' when derived by re-rendering the source through a different layout engine (e.g. docx converted to PDF for pagination purposes). 'interpolated' when bracketed between confidently-matched anchors rather than directly matched.
     */
    page_provenance?: string | null;
    /**
     * Root-first heading/section labels for the section this ref was parsed from, e.g. ["3 Power", "3.2 Backplane"]. Empty when no heading ancestry applies.
     */
    section_path?: string[];
    /**
     * The sheet a spreadsheet item was read from. Null for every other file. Never part of any hash.
     */
    sheet?: string | null;
    /**
     * The item's row in that sheet, numbered as Excel numbers it. Never part of any hash.
     */
    row?: number | null;
    /**
     * The id of the block this ref belongs to, set on every block of a CanonicalDoc. Null on a table's or figure's ref, and on a node made from no block. Never part of any hash.
     */
    block_id?: string | null;
    /**
     * The id of the last block folded into this node's text: the node holds the document's blocks from its own block to this one. Null when nothing was folded into it. Never part of any hash.
     */
    last_block_id?: string | null;
  };
  /**
   * sha256 over the normalized verbatim source span. Required in BASELINE mode, null in SURVEY.
   */
  fidelity_hash?: string | null;
  /**
   * Idempotency key input (orchestrator's sourceHash): description + this node's own fixed source position. Distinct from fidelity_hash (drift detection). Null for a node shape predating this field.
   */
  identity_hash?: string | null;
  /**
   * W1 content-aware identity: sha256 of the section path titles without numbering, the node type, the anchor text (source heading or first sentence) and the ordinal among nodes sharing those. No filename, no offsets. Null for a node shape predating this field, and for a SURVEY node that shares its source block with another node (it cannot be told apart by anchor or span), which keeps the position lookup.
   */
  identity_hash_v2?: string | null;
  /**
   * What the item says, to tell an edited item from an unchanged one under the same identity_hash_v2: sha256 of the normalized source span (the node's source block up to the next node's), in both modes, so a follow-up in the other mode does not flag everything; a BASELINE node with no source block of its own uses fidelity_hash. Null when the node has no content of its own to compare.
   */
  content_hash?: string | null;
  tags?: (
    | 'functional'
    | 'non_functional'
    | 'interface'
    | 'performance'
    | 'regulatory'
    | 'safety'
    | 'security'
    | 'operation'
    | 'maintenance'
    | 'feature'
    | 'behavior'
  )[];
  /**
   * Tags the file itself states for this item (an ADO-export Tags column). Written to System.Tags. Never derived or invented.
   */
  file_tags?: string[];
  /**
   * The Requirement Type the file itself states for this Requirement. It wins over any model-proposed type; null when the file states none.
   */
  requirement_type?: string | null;
  /**
   * The Discipline the file itself states for this Requirement (a labelled Discipline column). Never derived; null when the file states none.
   */
  discipline?: string | null;
  /**
   * Review marks for filtering in the review, never written to Azure DevOps: read from a Requirement's own text (TBD, Should, Will, No obligation), or set on an Epic or Feature the file states with content but no requirement under it.
   */
  derived_marks?: ('TBD' | 'Should' | 'Will' | 'No obligation' | 'No requirement under it')[];
  /**
   * With AI review's suggested wording for this item. Offered to the reviewer, never applied by itself; null when there is none.
   */
  description_suggestion?: string | null;
  /**
   * Ids of figures folded into/relevant to this node -- populated by all 4 node-building paths (BASELINE, deterministic heading/ID-tree, deterministic span-fold, SURVEY's LLM branch), not SURVEY-only. For SURVEY this is the LLM's own judged-relevant subset (see llm_leveling.render_section's figure id injection); for the deterministic paths it's every figure whose block folded into this node's span, no LLM judgment involved.
   */
  figure_ids?: string[];
  /**
   * Ids of tables folded into/relevant to this node -- populated by all 4 node-building paths, not SURVEY-only (see figure_ids' description for the same distinction). A non-empty list means that table's HTML is already embedded into `description` (see _table_to_html).
   */
  table_ids?: string[];
  /**
   * Each table the canonical reading wrote into `description`, by table id: its exact HTML there, so one table can be moved to another item and back. Empty on the legacy paths.
   */
  table_html?: {
    [k: string]: string;
  };
  /**
   * Figures that folded into this node's span but produced no caption (vision disabled, the vision call failed, or the model returned the no-technical-content sentinel) -- disjoint from figure_ids, a figure id appears in exactly one of the two lists.
   */
  uncaptioned_figure_ids?: string[];
  /**
   * SUBSET of uncaptioned_figure_ids -- the figures among that list whose Figure.caption_status is 'insignificant' (the vision model judged them decorative/non-technical, not a failed vision call). Only meaningful when vision was actually active for this run; an id present in uncaptioned_figure_ids but absent here is a genuine vision_failed case (or vision was off for the whole run -- see WarningKind.vision_captioning_disabled for that case instead).
   */
  insignificant_figure_ids?: string[];
  mode: 'BASELINE' | 'SURVEY';
  /**
   * Default work-item type for a new manual child added under this node. Null when ineligible or unresolvable.
   */
  child_type?: 'Epic' | 'Feature' | 'Requirement' | null;
  /**
   * SURVEY-only: how much of the generated description's vocabulary appears in its source block. Null for BASELINE (trivially fully grounded) or when scoring wasn't enabled.
   */
  grounding_score?: number | null;
  /**
   * Every prompt whose answer was used for this item, in the order first used: which prompt produced it. Stored only, never written to ADO. Empty or absent for an item no model answer changed.
   */
  prompts?: {
    name: string;
    version: number;
    sha256: string;
    /**
     * The model that answered: the one a router (such as the gateway's Auto) sent the call to when its answer named it, else the model the call asked for. Null or absent when the call named no model.
     */
    model?: string | null;
  }[];
  /**
   * SURVEY-only: 0-100 quality judgment of the final description. Null for BASELINE or when no scoring_client was supplied.
   */
  quality_score?: number | null;
  quality_issues?: (
    | 'ambiguous'
    | 'not_testable'
    | 'compound'
    | 'missing_acceptance_criteria'
    | 'vague_term'
    | 'passive_voice'
    | 'missing_rationale'
    | 'not_a_requirement'
    | 'fragment'
    | 'placeholder'
    | 'open_item_tbd'
    | 'rationale_as_requirement'
    | 'conflicting_value'
  )[];
  /**
   * Per-dimension 0-100 breakdown backing quality_score. Dynamic keys (KB-checklist-derived) or the 5-dimension fallback (clarity/testability/atomicity/style/rationale). Null whenever quality_score is null.
   */
  quality_category_scores?: {
    [k: string]: number;
  } | null;
  /**
   * The categories of the fixed list assessed without a score: 'not_applicable' (the category does not concern the item), 'insufficient_evidence' (it does, but the text says too little to judge it), 'reviewer_confirms' (one item cannot show it; a person confirms it) or 'pending_ado' (its only judged checks are links the item can carry only once it is in Azure DevOps). Never in quality_category_scores and never part of quality_score. Null when there are none.
   */
  quality_category_status?: {
    [k: string]: 'not_applicable' | 'insufficient_evidence' | 'reviewer_confirms' | 'pending_ado';
  } | null;
  /**
   * Grading by the rubric's fixed checks: one result per check (one per knowledge-base condition), with the words of the item it rests on. Each category's grade is conditions met / conditions judged (quality_category_scores); a check-graded item's quality_score is the plain average of its graded categories (no weights). Null when the item was not graded by checks.
   */
  quality_checks?:
    | {
        category: string;
        kind: 'code' | 'judgment' | 'reviewer';
        question: string;
        codeId: string | null;
        /**
         * The id of the knowledge-base condition this check tests; null without one.
         */
        conditionId?: string | null;
        /**
         * That condition's text; empty without one.
         */
        condition?: string;
        /**
         * The knowledge-base documents that state the condition, comma-separated; empty without one.
         */
        source?: string;
        verdict: 'pass' | 'fail' | 'not_applicable' | 'uncertain' | 'reviewer' | 'unanswered' | 'pending_ado';
        evidence: string;
      }[]
    | null;
  /**
   * Check-graded items: the categories with at least one unmet condition, in the rubric's order (empty: every judged condition is met). Null when the item was not graded by checks.
   */
  quality_failed_categories?: string[] | null;
  /**
   * Legacy: the weights an overall score used, on jobs graded before 2026-12-15. No longer produced: a check-graded item has no weights.
   */
  quality_category_weights?: {
    [k: string]: number;
  } | null;
  /**
   * The Azure DevOps projection of a canonical reading added this node because the configured hierarchy needed it (a bridge Feature); it is not a section of the document. False everywhere else.
   */
  mapping_artifact?: boolean;
  /**
   * On a node the projection moved under a mapping artifact: its parent in the canonical reading.
   */
  canonical_parent_local_id?: string | null;
  /**
   * C10: the quality of the rewrite enrichment proposed for a canonical-reading requirement, judged in the same call as its original statement. quality_score always belongs to the original statement; this never replaces it. Null without a rewrite or on the legacy path.
   */
  proposed_quality_score?: number | null;
  /**
   * The proposed rewrite's per-category breakdown (see proposed_quality_score).
   */
  proposed_quality_category_scores?: {
    [k: string]: number;
  } | null;
  /**
   * The proposed rewrite's check results, shaped like quality_checks (see proposed_quality_score). Null when it was not graded by checks.
   */
  proposed_quality_checks?: {}[] | null;
  /**
   * The proposed rewrite's categories with an unmet condition (see quality_failed_categories).
   */
  proposed_quality_failed_categories?: string[] | null;
  /**
   * Per-category citation text backing a subset of quality_category_scores' keys -- maps a category key to the org's own ingested quality-checklist document's stated definition for it, when one was found (see KbVectorStore.get_quality_checklist_definitions). Not all-or-nothing like quality_category_scores: a category absent from this map is a real, expected case (no KB standard at all, or the org's document states no separate definition for that one category), not a parse failure. Null when nothing matched.
   */
  quality_category_checklist?: {
    [k: string]: string;
  } | null;
  /**
   * SURVEY-only: how sure the scoring model was about quality_score ('high'|'medium'|'low'). Null for BASELINE, when no scoring_client was supplied, or when the model's response carried no usable confidence value. A 'low' value flags the item for human review (see isFlaggedDiffEntry) but never invalidates the score or excludes it from any aggregate.
   */
  quality_confidence?: 'high' | 'medium' | 'low' | null;
}
export interface IntegrityWarning {
  /**
   * Closed vocabulary (app.workitem.model.WarningKind). ado_verification_failed is deliberately absent -- that kind is only ever added by the orchestrator's own post-processing, never by ingestion's /level response this schema describes.
   */
  kind:
    | 'reparented_to_feature'
    | 'group_reparented'
    | 'bridge_feature_synthesized'
    | 'roots_regrouped'
    | 'catchall_epic_wrap'
    | 'parent_chosen'
    | 'near_duplicate_conflict'
    | 'conflict_judgment_skipped'
    | 'output_truncated'
    | 'no_model_title'
    | 'invalid_figure_ids'
    | 'invalid_table_ids'
    | 'invalid_node_type'
    | 'dangling_parent'
    | 'low_grounding'
    | 'zero_nodes'
    | 'dropped_blocks'
    | 'missing_table_group_coverage'
    | 'external_reference'
    | 'scoring_failed'
    | 'scoring_missing'
    | 'scoring_inconsistent_categories'
    | 'scoring_single_vote'
    | 'enhancement_call_failed'
    | 'enhancement_response_incomplete'
    | 'document_study_incomplete'
    | 'dropped_row'
    | 'front_matter_folded'
    | 'front_matter_left_out'
    | 'informational_section_folded'
    | 'trace_link_inference_failed'
    | 'trace_links_partial'
    | 'items_lost'
    | 'requirements_not_items'
    | 'lines_beside_requirements'
    | 'requirement_holds_others'
    | 'item_crosses_heading'
    | 'text_unaccounted'
    | 'obligation_unaccounted'
    | 'oversized_requirement'
    | 'heading_id_offset_mismatch'
    | 'unsupported_content_note'
    | 'empty_table_content'
    | 'vision_captioning_disabled'
    | 'invalid_mapping_target'
    | 'mapping_call_failed'
    | 'ocr_recovered_table_text'
    | 'missing_source_reference'
    | 'survey_title_distilled'
    | 'missing_requirement_row_coverage'
    | 'duplicate_customer_id'
    | 'parent_title_collision'
    | 'criteria_value_ungrounded'
    | 'requirement_heading_is_section'
    | 'changed_since_written'
    | 'spreadsheet_mapped'
    | 'spreadsheet_not_mapped'
    | 'spreadsheet_text_unclear'
    | 'spreadsheet_read_by_code'
    | 'source_type_skipped'
    | 'source_structure_violation'
    | 'rulebook_mismatch'
    | 'prestudy_applied'
    | 'prestudy_rejected'
    | 'kb_context_blocked'
    | 'columns_not_imported'
    | 'kb_conflicts_with_organisation';
  /**
   * auto_fixed: deterministic code already resolved it, no action needed. needs_review: an AI/heuristic judgment call a human should verify. pipeline_issue: something broke or was incomplete for this run.
   */
  severity: 'auto_fixed' | 'needs_review' | 'pipeline_issue';
  /**
   * Affected local ids, if any -- what a 'Review item' UI affordance iterates over. Empty when the warning describes content that never became a node (e.g. a dropped row/block).
   */
  node_ids: string[];
  /**
   * Kind-specific structured payload (e.g. targetFeatureId, threshold, rawType) -- see each WarningKind's own emission site for its shape.
   */
  detail: {};
  /**
   * The fully-formed human sentence -- always populated, so a client that doesn't recognize `kind` yet can still show something sane.
   */
  raw: string;
}
export interface KbCitation {
  source_file: string;
  similarity: number;
  relevance?: 'relevant' | 'not_relevant' | 'unknown';
  /**
   * How the file reached the prompt. 'retrieved' (default when absent): similarity-gated, so `similarity` is a real retrieval score. 'always': an always-include (Full Context) file injected in full, never scored against the query, so `similarity` is a fixed placeholder and must not be shown as a score.
   */
  inclusion?: 'retrieved' | 'always';
  /**
   * Which knowledge base the file is in, when the organisation's is read beside the user's own. Null or absent: only the user's own was read.
   */
  scope?: ('personal' | 'organisation') | null;
}
export interface KbCoverage {
  /**
   * Distinct source files with stored vectors in the user's KB when the run retrieved from it.
   */
  files_available: number;
  /**
   * Distinct source files in kb_citations: files surfaced by retrieval/always-include for this run (any relevance verdict). On the SURVEY fallback path this is broader than any single prompt's grounding.
   */
  files_cited: number;
}
export interface TraceLink {
  source_local_id: string;
  reference_name: string;
  display_name: string;
  target_kind: 'intraJob' | 'crossJob';
  target_local_id?: string | null;
  target_customer_id?: string | null;
  resolution_status: 'resolved' | 'unresolved' | 'pending';
}
