from __future__ import annotations

from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, Field

from app.canonical.model import SourceRef


class WorkItemType(StrEnum):
    EPIC = "Epic"
    FEATURE = "Feature"
    REQUIREMENT = "Requirement"


class WorkItemMode(StrEnum):
    BASELINE = "BASELINE"
    SURVEY = "SURVEY"


class KbCitationRelevance(StrEnum):
    """Verdict from an LLM relevance-verification call (see
    app.survey.orchestrator_llm_client.OrchestratorLlmClient.judge_kb_relevance)
    judging whether a retrieved KB snippet was actually relevant to the
    branch it was offered to, not just above the retrieval similarity
    cutoff. `unknown` means verification wasn't run (e.g. the call failed --
    KB grounding itself must never fail a SURVEY job, so a failed
    verification degrades to `unknown`, not to blocking the job)."""

    RELEVANT = "relevant"
    NOT_RELEVANT = "not_relevant"
    UNKNOWN = "unknown"


class KbCitation(BaseModel):
    source_file: str
    similarity: float
    relevance: KbCitationRelevance = KbCitationRelevance.UNKNOWN
    # "always": an always-include (Full Context) file, injected in full and
    # never scored against the query -- `similarity` is then a fixed
    # placeholder, not a retrieval score.
    inclusion: Literal["retrieved", "always"] = "retrieved"
    # Which knowledge base it came from when the organisation's is read beside the user's (app.kb.scopes); None when only the user's was.
    scope: Literal["personal", "organisation"] | None = None


class KbCoverage(BaseModel):
    """How much of the user's KB a SURVEY run could use vs. did cite.
    `files_cited` counts distinct source files in WorkItemTree.kb_citations
    (any relevance verdict; on the fallback path broader than any single
    prompt's grounding -- see build_survey_tree's citation merge)."""

    files_available: int = Field(ge=0)
    files_cited: int = Field(ge=0)


# Per-dimension 0-100 breakdown backing the single overall quality_score
# below -- added because a lone number (e.g. 40) with only a closed-
# vocabulary issue TAG list (e.g. ['ambiguous', 'vague_term']) told a
# reviewer THAT something was wrong but not HOW WRONG, nor what was
# actually fine. Each dimension is its own independent judgment call from
# the same scoring prompt (see
# orchestrator_llm_client.score_requirements_for_document), not derived
# mechanically from the issue tags.
#
# A dynamic key->0-100-score dict, NOT a fixed 5-field model -- confirmed
# real gap (user-reported): when an org has ingested its own quality-
# checklist standard into the Knowledge Base (e.g. a 10-item Necessary/
# Correct level/Unambiguous/.../Modifiable checklist), the model derives
# categoryScores keys FROM that document's own checklist instead of being
# locked to a fixed clarity/testability/atomicity/style/rationale vocabulary
# that ignores it. The 5-dimension scheme (mapping onto
# RequirementQualityIssue's 7 tags: clarity=ambiguous/vague_term,
# testability=not_testable/missing_acceptance_criteria, atomicity=compound,
# style=passive_voice, rationale=missing_rationale) is used ONLY as the
# fallback when no KB standard is available -- see
# score_requirements_for_document's own docstring.
QualityCategoryScores = dict[str, int]
# A category of the fixed list that was assessed without a score: "not_applicable" (it does not concern the item) or
# "insufficient_evidence" (it does, but the text says too little to judge it). Never in QualityCategoryScores, never part of the score.
QualityCategoryStatus = dict[str, str]


class RequirementQualityIssue(StrEnum):
    """Closed vocabulary of quality issues a SURVEY requirement's final
    formalized description can be flagged with, judged against
    EARS/INCOSE/ISO/IEC/IEEE-29148 criteria baked into the scoring prompt,
    optionally grounded against retrieved reference criteria (see
    app.quality.criteria_retrieval.CriteriaRetriever) and/or KB citations
    (see app.kb.retrieval). An issue string from the LLM outside this set is
    silently dropped, same tolerant philosophy as RequirementTag."""

    AMBIGUOUS = "ambiguous"
    NOT_TESTABLE = "not_testable"
    COMPOUND = "compound"
    MISSING_ACCEPTANCE_CRITERIA = "missing_acceptance_criteria"
    VAGUE_TERM = "vague_term"
    PASSIVE_VOICE = "passive_voice"
    MISSING_RATIONALE = "missing_rationale"
    # Confirmed real gap (deterministic-hierarchy quality investigation):
    # every tag above presupposes the input IS a requirement statement --
    # none of them can express "this candidate isn't a requirement at all,"
    # so a bare table-cell fragment or heading (e.g. "Size: 3U 1\"") scored
    # as if it were a well-formed, fully atomic requirement (atomicity=100)
    # with no tag available to say why that's wrong.
    NOT_A_REQUIREMENT = "not_a_requirement"
    FRAGMENT = "fragment"
    PLACEHOLDER = "placeholder"
    OPEN_ITEM_TBD = "open_item_tbd"
    RATIONALE_AS_REQUIREMENT = "rationale_as_requirement"
    CONFLICTING_VALUE = "conflicting_value"


class QualityConfidence(StrEnum):
    """How sure the scoring model is about the quality_score it just gave --
    the abstain channel the scoring prompt previously had none of (SWEEP.md
    section 7). The batched scoring prompt forces an answer for EVERY one of
    exactly N input items ("Return exactly __NODE_COUNT__ entries"), which
    is the right instruction for coverage but leaves a model with no way to
    say "this input isn't something I can judge" -- so it fabricates a
    plausible number instead, indistinguishable from a real judgment.

    Deliberately a closed 3-value enum, not a second 0-100 number: the
    point is routing an item to a human, and a second continuous score
    would be a second thing to calibrate and a second thing a reviewer can
    misread against `score`.

    LOW does NOT invalidate the score or exclude the item from any
    aggregate -- the score is still the model's best answer and is still
    displayed. It only sets the existing `flagged` review bit (see
    orchestrator's diff-summary.ts / frontend's diffFlagging.ts
    isFlaggedDiffEntry), exactly the way a low grounding_score or a low
    quality_score already does."""

    HIGH = "high"
    MEDIUM = "medium"
    LOW = "low"


class RequirementTag(StrEnum):
    FUNCTIONAL = "functional"
    NON_FUNCTIONAL = "non_functional"
    INTERFACE = "interface"
    PERFORMANCE = "performance"
    REGULATORY = "regulatory"
    SAFETY = "safety"
    SECURITY = "security"
    OPERATION = "operation"
    MAINTENANCE = "maintenance"
    FEATURE = "feature"
    BEHAVIOR = "behavior"


class TraceLinkTargetKind(StrEnum):
    INTRA_JOB = "intraJob"
    CROSS_JOB = "crossJob"


class TraceLinkResolutionStatus(StrEnum):
    RESOLVED = "resolved"
    UNRESOLVED = "unresolved"
    PENDING = "pending"


class TraceLink(BaseModel):
    """One trace/coverage link inferred by SURVEY's infer_trace_links call
    (see llm_leveling.py). Lives on WorkItemTree, not per-node — mirrors
    kb_citations — since most nodes carry zero links and a per-node field
    would churn every node's schema for a feature most won't use."""

    source_local_id: str
    reference_name: str
    display_name: str
    target_kind: TraceLinkTargetKind
    target_local_id: str | None = None
    target_customer_id: str | None = None
    resolution_status: TraceLinkResolutionStatus


class PromptRef(BaseModel):
    """A prompt whose answer was used for a work item (app.prompts.assembly.PromptIdentity): its name, the version loaded and a hash
    of every prompt file the call was built from."""

    name: str
    version: int
    sha256: str
    # The model that answered: the one a router (the gateway's `Auto`) sent the call to when its answer named it, else the model the call
    # asked for. None when the call named no model (the orchestrator's default).
    model: str | None = None


# The key under which the LLM client tags each answer entry with the prompt that produced it (record_prompt reads it): one tag, or one
# per model when the answer combines answers from several (scoring's votes).
PROMPT_KEY = "_prompt"
# The key under which a keyed answer's entries note the model that answered them, until the client folds it into the PROMPT_KEY tag.
MODEL_KEY = "_model"
# The key under which a scoring entry notes why the item got one vote where it needed two (the failure's summary); scoring turns it into a
# SCORING_SINGLE_VOTE warning.
SINGLE_VOTE_KEY = "_singleVote"


class WorkItemNode(BaseModel):
    local_id: str
    type: WorkItemType
    parent_local_id: str | None
    title: str = Field(max_length=255)  # the Azure DevOps limit (owner rule R6)
    # The heading text this node was built from, before any model pass rewrote its title. In-process only (never
    # serialized, so no contract change): whatever must not depend on the model's wording, such as grouping root
    # sections, reads this instead of `title`. None for nodes the model itself created.
    source_title: str | None = Field(default=None, exclude=True)
    # Built by the document's own grammar (leveling/document_grammar.py): its text is the document's, word for word, and no model pass
    # rewrites it. In-process only, like source_title.
    verbatim: bool = Field(default=False, exclude=True)
    # The file itself states this item's type (a tracker export's type column, a heading labelled "Feature:"), and how many of its rows of
    # types req2ado does not import (Test Cases) sit under it: an item the file states with content is kept even with no requirement below
    # it (app.leveling.tree_rules). In-process only, like source_title.
    type_stated: bool = Field(default=False, exclude=True)
    unimported_children: int = Field(default=0, exclude=True)
    # The marks a reviewer filters by, read from a requirement's own text (TBD, Should, Will, No obligation): never written to Azure DevOps
    # and never mixed with the file's own tags (file_tags).
    derived_marks: list[str] = Field(default_factory=list)
    # With AI review's suggested wording for this item (app.leveling.suggestions): offered to the reviewer, never applied by itself.
    description_suggestion: str | None = None
    description: str
    # Per-Requirement, document-derived attribute -- the requirement's own
    # source reference number (e.g. "1.1.2.2"), populated ONLY for a
    # Requirement-type node and ONLY from a real document-authored
    # identifier (never fabricated). Every Epic/Feature, and every
    # Requirement with no real identifier to extract, is None -- see
    # main.py's /level exit enforcement pass, which flags a None here for
    # human review rather than inventing a value. NOT a job/document-level
    # concept: unrelated to the orchestrator's own idempotency key
    # (sourceHash, areaPath), which this field is never part of.
    customer_id: str | None = None
    # The customer requirements this row names (owner decision 2026-12-17), read from the table column and shape the document's rulebook
    # states (study/rulebook.CustomerCodeRule). NOT this item's identity: its own Customer ID stays what it was. Each code is looked up in
    # Azure DevOps to link this item to the customer's requirement. Set only for a requirement read from a table row while the rule is on: [] says the
    # row was read and names none (reported to the reviewer); None says it is not a row the rule reads (a requirement in running text, a rule off).
    customer_codes: list[str] | None = None
    # The canonical reading (app.structure, SSE): the requirement's own statement, verbatim, its notes and its trace references,
    # each kept apart. Set only by the structure adapter (app.structure.adapter); None/empty on every other path. Protected: enrichment
    # may rewrite `description` (a proposal) but never `statement` (app.structure.adapter.restore_canonical).
    statement: str | None = None
    statement_notes: list[str] = Field(default_factory=list)
    trace_refs: list[str] = Field(default_factory=list)
    # Per-Requirement, like customer_id -- but NEVER auto-populated from the
    # document by ingestion, under any circumstance. A manually-entered
    # forward reference to a Systems Engineering requirements-layer
    # artifact this Requirement is a basis for coverage of (the customer
    # spec's own "a basis for coverage by the Systems-Engineering
    # requirements layer" language) -- deliberately just a hook to hold a
    # future reference, not a resolved relation: no matching logic, no new
    # work-item type, no ADO relation exist for this field. Always None out
    # of ingestion; a reviewer fills it in via editDiffEntry before confirm
    # (orchestrator-side), exactly like a Customer ID ingestion couldn't
    # auto-detect.
    se_coverage_ref: str | None = None
    source_ref: SourceRef
    fidelity_hash: str | None = None
    # Distinct from fidelity_hash, which exists purely for drift detection
    # (verify_fidelity: does this node's CURRENT description still match its
    # recorded hash). identity_hash exists for the orchestrator's idempotency
    # lookup (source_hash, area_path) -> System.Id -- it must
    # distinguish two nodes whose description happens to be byte-identical
    # but come from different places in the source document (e.g. a genuine
    # verbatim repeat like "GA2 shall be replaced to signal
    # PS_INPUT_FAIL_L." appearing twice in the AirPro ICD, at two different
    # requirement IDs -- both must ingest as distinct work items on first
    # ingest, not collapse into one via a shared fidelity_hash). Folds
    # description + this node's OWN, never-changing source position
    # (document_path + start_offset) into the hash -- recomputed alongside
    # fidelity_hash on every description fold (see tree_builder.py), using
    # the position of the block/table that ORIGINALLY created this node
    # (source_ref itself never changes across folds, only description
    # does). None for a node shape that predates this field (e.g. an older
    # fixture) -- optional so this is purely additive.
    identity_hash: str | None = None
    # W1 content-aware identity (see app/leveling/identity_v2.py): sha256 of the node's section path (titles without numbering), type,
    # anchor text (its source heading or first sentence) and ordinal among nodes sharing those. No filename, no offsets, so an unchanged
    # item still matches after an inserted paragraph or a renamed file, and an edited one keeps its identity. Additive: identity_hash (v1)
    # is kept, unchanged, for one release. None for a node shape predating this field.
    identity_hash_v2: str | None = None
    # What the item says, to tell an edited item from an unchanged one under the same v2 identity: fidelity_hash for BASELINE, sha256 of
    # the normalized source span for SURVEY (its wording is the model's, so the wording cannot be compared). None when the node has no
    # content of its own to compare (a title made from the filename, a SURVEY node with no source block).
    content_hash: str | None = None
    tags: list[RequirementTag] = Field(default_factory=list)
    # What the file itself states (an ADO-export "Tags" or "Requirement Type" column): written to System.Tags and the Requirement Type
    # field, and a file-stated type wins over any model-proposed one (owner decision, 2026-11-25). Empty / None when the file states none.
    file_tags: list[str] = Field(default_factory=list)
    requirement_type: str | None = None
    # A "Discipline" column of a requirements table (2026-12-14): the value the file states, written to the deployment's discipline field
    # when its allowed values accept it (checked at write). None when the file states none.
    discipline: str | None = None
    # Populated by ALL FOUR node-building paths (BASELINE, the deterministic
    # heading/ID-tree path, the deterministic span-fold, and SURVEY's LLM
    # branch) -- not SURVEY-only, despite this field's original SURVEY-only
    # history. For SURVEY, these are which of a section's candidate
    # figures/tables the LLM judged relevant to this specific node (see
    # llm_leveling.render_section's figure/table id injection and
    # _author_branch_content's figure_ids/table_ids validation against the
    # section's real candidate ids, which _build_survey_skeleton_for_branch
    # collected -- a model-hallucinated id that doesn't match any real
    # Figure/Table in scope is dropped, never trusted verbatim; both stay
    # empty until the whole-document mapping pass that decides them lands).
    # For the deterministic paths, these are simply every
    # figure/table whose block/span folded into this node -- no LLM
    # judgment involved. []/[] for a node with no associated figures/tables.
    # table_ids additionally drives embedding that table's HTML into
    # description (see _table_to_html) -- figure_ids does not yet drive an
    # attachment (no ADO upload capability exists; see known-issues item 20
    # piece (d)), it is currently link-only.
    figure_ids: list[str] = Field(default_factory=list)
    table_ids: list[str] = Field(default_factory=list)
    # Each table written into `description` by the canonical reading, by table id: its exact HTML there, so a reviewer can move one table
    # to another item and back (orchestrator moveTable). Empty on the legacy paths, which fold tables into the text.
    table_html: dict[str, str] = Field(default_factory=dict)
    # Figures that folded into this node's span but produced NO caption --
    # vision disabled, the vision call failed/errored, or the model itself
    # judged the figure insignificant (_figure_line returns None
    # in all three cases, so nothing about the figure reaches `description`
    # and it would otherwise be invisible to a reviewer). Disjoint from
    # figure_ids: a figure id appears in exactly one of the two lists, never
    # both. The review UI renders this as a distinct "figure present but
    # undescribed" signal rather than folding it into a plain figure count,
    # since a silently-dropped figure is exactly the kind of pipeline
    # correctness issue a reviewer needs to catch.
    uncaptioned_figure_ids: list[str] = Field(default_factory=list)
    # SUBSET of uncaptioned_figure_ids (never disjoint from it, every id here
    # also appears there) -- the figures among that list whose Figure.
    # caption_status == "insignificant" (the vision model judged them
    # decorative/non-technical, not a failed vision call). Only meaningful
    # when vision was actually active for this run; deliberately NOT
    # populated to distinguish "vision disabled" from a genuine failure --
    # that whole-run case is covered once, at the tree level, by
    # WarningKind.VISION_CAPTIONING_DISABLED instead. An uncaptioned figure
    # id absent from this list (but present in uncaptioned_figure_ids) is a
    # genuine vision_failed case (or vision was off for the whole run).
    # Populated at every one of uncaptioned_figure_ids' own append/assignment
    # sites (tree_builder.py x3, llm_leveling.py x2) -- see that field's own
    # docstring for the disjoint-from-figure_ids guarantee this list doesn't
    # change.
    insignificant_figure_ids: list[str] = Field(default_factory=list)
    mode: WorkItemMode
    # The work-item type a NEW manual child entry added under this node
    # should default to (see orchestrator's JobsService.addDiffEntry) —
    # None when this node isn't eligible to receive a manual child (e.g. a
    # leaf Requirement) or the type couldn't be inferred.
    child_type: WorkItemType | None = None
    # SURVEY-only: how much of the LLM-generated description's vocabulary
    # actually appears in the source block's own text (see
    # llm_leveling._grounding_score) -- a cheap, deterministic signal for
    # "did the model paraphrase the source, or invent unrelated content",
    # since the LLM's output was previously trusted verbatim with zero
    # comparison against its source span. None for BASELINE (verbatim
    # source-span extraction, trivially fully grounded by construction --
    # this field simply doesn't apply).
    grounding_score: float | None = None
    # Every prompt whose answer was used for this item (record_prompt), in the order first used: which prompt produced it. Stored
    # only; never written to ADO. Empty for an item no model answer changed (BASELINE, or every answer rejected).
    prompts: list[PromptRef] = Field(default_factory=list)
    # SURVEY-only: 0-100 quality judgment of the FINAL formalized
    # description against EARS/INCOSE/ISO/IEC/IEEE-29148 criteria, plus zero
    # or more specific issues (see RequirementQualityIssue). None/[] for
    # BASELINE and for any SURVEY node when no scoring_client was supplied
    # (fully optional/additive capability) -- see
    # llm_leveling.score_requirements_for_document.
    quality_score: int | None = None
    quality_issues: list[RequirementQualityIssue] = Field(default_factory=list)
    # Per-dimension breakdown backing quality_score -- see
    # QualityCategoryScores' own docstring. None whenever quality_score is
    # None (no scoring_client supplied, or this node's scoring entry was
    # missing/malformed) -- same all-or-nothing tolerance as quality_score
    # itself, never partially populated.
    quality_category_scores: QualityCategoryScores | None = None
    # The categories assessed without a score (see QualityCategoryStatus), shown beside the breakdown. None when there are none. A
    # category in neither map was not assessed at all: a required one then withholds quality_score.
    quality_category_status: QualityCategoryStatus | None = None
    # Grading by the rubric's fixed checks (app.leveling.checks.grading): one result per check ({category, kind, question,
    # conditionId, condition, source, verdict, evidence}), what the per-category grades and the assistant explain. A check-graded item
    # has quality_score = the plain average of its graded categories (no weights; owner, 2026-12-16); quality_failed_categories names the categories with an
    # unmet condition. None when the item was not graded by checks. quality_category_weights: legacy, on jobs graded before then only.
    quality_checks: list[dict] | None = None
    quality_failed_categories: list[str] | None = None
    quality_category_weights: dict[str, float] | None = None
    # C10: on a node of the canonical reading whose description enrichment rewrote, the quality of that proposed rewrite, judged in the
    # same call as the original statement (so the two are comparable). quality_score always belongs to the original statement; these
    # never replace it. None when there is no rewrite (the description is still the statement) or on the legacy path.
    proposed_quality_score: int | None = None
    # The Azure DevOps projection of a canonical reading (app.structure.integration.project_for_ado): True on a node the configured
    # work-item hierarchy needed that the document does not have (a bridge Feature). It is a generated mapping artifact, never a source
    # section, shown as such in the dry-run. False everywhere else.
    mapping_artifact: bool = False
    # On a node the projection moved under such an artifact: its parent in the canonical reading (the document's own hierarchy).
    canonical_parent_local_id: str | None = None
    proposed_quality_category_scores: QualityCategoryScores | None = None
    # The proposed rewrite's check results and failed categories, shaped like quality_checks / quality_failed_categories.
    proposed_quality_checks: list[dict] | None = None
    proposed_quality_failed_categories: list[str] | None = None
    # Per-category CITATION text backing quality_category_scores' keys --
    # maps a subset of those SAME keys to the org's own ingested checklist
    # document's stated definition for that category, when one exists (see
    # KbVectorStore.get_quality_checklist_definitions and
    # app.leveling.scoring._match_category_checklist for how this is built
    # and its known matching limitations). Deliberately NOT all-or-nothing
    # like quality_category_scores/quality_category_checklist above --
    # a category with no entry here is a real, common, EXPECTED case (no KB
    # standard behind it at all, or the org's own document states no
    # separate definition for that one category), not a parse failure, so
    # the frontend (QualityGauge.categoryDescription) falls back to a
    # generic sentence PER CATEGORY rather than discarding the whole map.
    # None whenever no category in quality_category_scores had a matched
    # definition (including every SURVEY node when no scoring_client was
    # supplied at all, or the grounding document defined no checklist).
    quality_category_checklist: dict[str, str] | None = None
    # SWEEP.md section 7's abstain channel -- how sure the scoring model was
    # about quality_score above (see QualityConfidence's own docstring for
    # why a closed 3-value enum, and why LOW flags for review rather than
    # invalidating or excluding anything). None for BASELINE, for any SURVEY
    # node when no scoring_client was supplied, and -- distinctly -- when the
    # model's response carried no usable confidence value at all (see
    # scoring._parse_confidence for why that case is NOT treated as HIGH and
    # NOT treated as a review signal).
    quality_confidence: QualityConfidence | None = None
    # Internal-only, never serialized (exclude=True) -- deterministic-
    # hierarchy path only (see id_hierarchy.HierarchyRow.needs_synthesis's
    # own docstring for the per-root-subtree gate that sets this). Signals
    # id_tree_builder's own synthesis pass that this node's `description`
    # is real, source-derived text but reads as a fragment/label, not
    # finished requirement prose -- consumed and cleared within the same
    # request, never meant to reach the API response or the frontend.
    needs_synthesis: bool = Field(default=False, exclude=True)


class WarningSeverity(StrEnum):
    """How a reviewer should treat an IntegrityWarning. auto_fixed:
    deterministic code already resolved it, no action needed. needs_review:
    an AI/heuristic judgment call a human should verify. pipeline_issue:
    something broke or was incomplete for this run -- re-running (optionally
    with a different model) is the general fix."""

    AUTO_FIXED = "auto_fixed"
    NEEDS_REVIEW = "needs_review"
    PIPELINE_ISSUE = "pipeline_issue"


class WarningKind(StrEnum):
    """Closed vocabulary of integrity-warning kinds a WorkItemTree can carry.
    Severity is a pure function of kind (see WARNING_SEVERITY below) --
    never set ad hoc at an emission site, so the mapping stays auditable in
    one place. ADO_VERIFICATION_FAILED is never emitted here -- it's the
    orchestrator's own (TypeScript-side) kind, listed for parity with its
    mirrored WarningRecord type."""

    REPARENTED_TO_FEATURE = "reparented_to_feature"
    GROUP_REPARENTED = "group_reparented"
    BRIDGE_FEATURE_SYNTHESIZED = "bridge_feature_synthesized"
    # SSE (app.structure.integration): enrichment tried to change the canonical reading (put back, reported).
    CANONICAL_CHANGE_REVERTED = "canonical_change_reverted"
    # A canonical reading's figure or table that no requirement's or section's own spans contain (document-level text, left-out
    # material, or an image with no text): kept and listed for the reviewer, never attached by nearness (app.structure.integration).
    ASSETS_UNATTACHED = "assets_unattached"
    # A requirement or section that refers to a figure or table by its label ("see Figure 7") when the document has no such numbered
    # caption, or several: nothing is attached by guess; the reviewer checks it (app.structure.integration).
    ASSET_REFERENCE_UNRESOLVED = "asset_reference_unresolved"
    ROOTS_REGROUPED = "roots_regrouped"
    CATCHALL_EPIC_WRAP = "catchall_epic_wrap"
    # Items the build left without a parent, placed by the model under the parent it chose among the ones code offered
    # (app.leveling.parent_choice, owner rule R1): the reviewer checks each move.
    PARENT_CHOSEN = "parent_chosen"
    NEAR_DUPLICATE_CONFLICT = "near_duplicate_conflict"
    # A near-duplicate cluster the conflict judge could not be asked about (its model call failed, retry and split
    # included): the items were NOT checked for conflicting values and a reviewer should compare them.
    CONFLICT_JUDGMENT_SKIPPED = "conflict_judgment_skipped"
    OUTPUT_TRUNCATED = "output_truncated"
    # A spreadsheet sheet the model read as a list of requirements (every row mapped to an item by code, from the model's reading of its
    # columns): shown so a reviewer can check the columns it chose. NOT emitted when the sheet could not be read that way:
    SPREADSHEET_MAPPED = "spreadsheet_mapped"
    # ...in which case it stays on the model-driven path, which can miss rows in a large sheet.
    SPREADSHEET_NOT_MAPPED = "spreadsheet_not_mapped"
    SPREADSHEET_TEXT_UNCLEAR = "spreadsheet_text_unclear"
    SPREADSHEET_READ_BY_CODE = "spreadsheet_read_by_code"
    # The file states each item's type (a type column) and nesting: rows whose type is outside Epic/Feature/Requirement (a Test Case, a Task) are
    # not imported, and a stated structure the ladder does not allow is kept as stated, so a reviewer sees both.
    SOURCE_TYPE_SKIPPED = "source_type_skipped"
    SOURCE_STRUCTURE_VIOLATION = "source_structure_violation"
    # The final tree disagrees with what the file states (an item's type or parent differs from the file's). No pass is meant to do this; the
    # check exists so that one that does is seen, never silent.
    RULEBOOK_MISMATCH = "rulebook_mismatch"
    # The model-assisted pre-study read how a table or the document states its items: what it learned, checked against the whole file; or why its
    # answer was refused, in which case the file was read by its recognised headings and its shape as before.
    PRESTUDY_APPLIED = "prestudy_applied"
    PRESTUDY_REJECTED = "prestudy_rejected"
    NO_MODEL_TITLE = "no_model_title"
    INVALID_FIGURE_IDS = "invalid_figure_ids"
    INVALID_TABLE_IDS = "invalid_table_ids"
    INVALID_NODE_TYPE = "invalid_node_type"
    DANGLING_PARENT = "dangling_parent"
    LOW_GROUNDING = "low_grounding"
    ZERO_NODES = "zero_nodes"
    DROPPED_BLOCKS = "dropped_blocks"
    MISSING_TABLE_GROUP_COVERAGE = "missing_table_group_coverage"
    EXTERNAL_REFERENCE = "external_reference"
    SCORING_FAILED = "scoring_failed"
    SCORING_MISSING = "scoring_missing"
    SCORING_INCONSISTENT_CATEGORIES = "scoring_inconsistent_categories"
    # A scoring vote failed (after one repeat) for items that needed it: their scores rest on one vote.
    SCORING_SINGLE_VOTE = "scoring_single_vote"
    ADO_VERIFICATION_FAILED = "ado_verification_failed"
    # Deterministic-hierarchy path (id_tree_builder.py) title/tag,
    # parent-summary, and requirement-synthesis enhancement passes -- all
    # three share these two kinds (see `detail["pass"]` for which one),
    # rather than one kind per pass, since the failure mode and reviewer
    # action are identical across all three.
    ENHANCEMENT_CALL_FAILED = "enhancement_call_failed"
    # The organisation's knowledge base overrode entries of the user's own (app.kb.scopes); `detail.conflicts` lists each with both values.
    KB_CONFLICTS_WITH_ORGANISATION = "kb_conflicts_with_organisation"
    ENHANCEMENT_RESPONSE_INCOMPLETE = "enhancement_response_incomplete"
    # The job's document study did not read every part of the file (or could not start): acceptance-criteria proposals had less context. `detail["pass"]`
    # is "document_study"; the message names which parts were not read. Not an enhancement pass, so it has its own kind and its own plain-language copy.
    DOCUMENT_STUDY_INCOMPLETE = "document_study_incomplete"
    DROPPED_ROW = "dropped_row"
    FRONT_MATTER_FOLDED = "front_matter_folded"
    # Blocks and tables the document layout read as front matter (cover, notices, revision history, contents, abbreviations,
    # anything before the first numbered section): reported once, never made into items. See app/leveling/document_layout.py.
    FRONT_MATTER_LEFT_OUT = "front_matter_left_out"
    # Leaf sections that describe the document (Scope, Purpose, ...) and state no requirement: kept in the parent's description, never a
    # Requirement (app/leveling/informational.py).
    INFORMATIONAL_SECTION_FOLDED = "informational_section_folded"
    TRACE_LINK_INFERENCE_FAILED = "trace_link_inference_failed"
    TRACE_LINKS_PARTIAL = "trace_links_partial"
    ITEMS_LOST = "items_lost"
    # Requirements the document numbers with its own code (leveling/code_shape.py) that are in no Requirement item: computed by comparing
    # the tree with the document, never assumed (leveling/document_grammar.requirement_coverage).
    REQUIREMENTS_NOT_ITEMS = "requirements_not_items"
    LINES_BESIDE_REQUIREMENTS = "lines_beside_requirements"
    # Proof checks (leveling/tree_proof.py): the tree contradicts the document it was built from, computed by comparing each item's source
    # blocks with the document, never assumed. A Requirement holds another of the document's coded requirements; an item runs over a
    # heading that is not its own; body text is in no item and was not reported as left out; a Requirement is far longer than the
    # document's others and states several obligations.
    REQUIREMENT_HOLDS_OTHERS = "requirement_holds_others"
    ITEM_CROSSES_HEADING = "item_crosses_heading"
    TEXT_UNACCOUNTED = "text_unaccounted"
    # A canonical reading's paragraph in no item that states an obligation ("shall", "must"): one record per paragraph, decided one by one
    # (acknowledged as not a requirement), never cleared with the rest of the document's unplaced text.
    OBLIGATION_UNACCOUNTED = "obligation_unaccounted"
    OVERSIZED_REQUIREMENT = "oversized_requirement"
    HEADING_ID_OFFSET_MISMATCH = "heading_id_offset_mismatch"
    UNSUPPORTED_CONTENT_NOTE = "unsupported_content_note"
    EMPTY_TABLE_CONTENT = "empty_table_content"
    # SURVEY stage 2 (whole-document figure/table -> exact-node mapping, see
    # llm_leveling._map_figures_tables_to_nodes). INVALID_MAPPING_TARGET is
    # the direct counterpart of INVALID_FIGURE_IDS/INVALID_TABLE_IDS above,
    # one level up: those catch a hallucinated FIGURE/TABLE id, this catches
    # a hallucinated NODE id -- a mapping call naming a work item that was
    # never in the candidate set that same call was offered. Dropped, never
    # trusted verbatim, exactly as those two do. MAPPING_CALL_FAILED is a
    # genuine CALL failure (error/timeout), not a validation failure: stage 2
    # is deliberately the one fail-OPEN stage of SURVEY's three (stages 1 and
    # 3 both still fail hard), so a failed batch degrades its items to
    # WorkItemTree.excluded_figure_ids/excluded_table_ids instead of failing
    # the whole job.
    INVALID_MAPPING_TARGET = "invalid_mapping_target"
    MAPPING_CALL_FAILED = "mapping_call_failed"
    # Tree-level (never per-figure) warning: vision was off for this WHOLE
    # run (doc.vision_active is False) while the document has at least one
    # figure -- explains every one of that document's uncaptioned_figure_ids
    # at once, disambiguating "vision was never even attempted" from a
    # genuine per-figure vision_failed/insignificant verdict (see Figure.
    # caption_status and WorkItemNode.insignificant_figure_ids). Emitted by
    # main.py's /level route, not build_survey_tree/build_baseline_tree
    # themselves, so it fires exactly once regardless of BASELINE/SURVEY mode.
    VISION_CAPTIONING_DISABLED = "vision_captioning_disabled"
    # PDF-only (docs/superpowers/specs/2026-08-16-pdf-table-header-ocr-recovery-design.md):
    # a table had 1+ grid position whose text could not be extracted
    # directly and was instead reconstructed via OCR on a rendered crop
    # (see TableCell.ocr_recovered, pdf_loader.py's _cell_ocr_recovery).
    # One warning per TABLE with any such cell, not per cell -- matches
    # this codebase's established table/section-level dedup convention.
    OCR_RECOVERED_TABLE_TEXT = "ocr_recovered_table_text"
    # DOCX-only: a table had 1+ cell whose own markup contained a nested
    # table, whose content could not be represented in the canonical model
    # and was therefore dropped entirely (see TableCell.nested_table_dropped,
    # docx_loader.py's _extract_table_cells). One warning per TABLE with any
    # such cell, not per cell -- same dedup convention as
    # OCR_RECOVERED_TABLE_TEXT just above.
    NESTED_TABLE_DROPPED = "nested_table_dropped"
    # Tree-level (never per-node): one or more Requirement nodes have no
    # real, document-authored Customer ID / source-requirement-number (see
    # WorkItemNode.customer_id's own docstring) -- e.g. the document's
    # numbering is Word-auto-numbered with no literal text anywhere, or the
    # node came from an informal-narrative Generation-mode section with no
    # formal numbering at all. Never fabricated: this flag exists precisely
    # so the gap is surfaced for human review instead of invented. One
    # warning per tree, `detail["nodeIds"]` listing every affected
    # Requirement -- same one-per-tree convention as DROPPED_BLOCKS/
    # ZERO_NODES, not one warning per node. Emitted by main.py's /level
    # route exit, same VISION_CAPTIONING_DISABLED precedent, so it fires
    # exactly once regardless of BASELINE/SURVEY mode.
    MISSING_SOURCE_REFERENCE = "missing_source_reference"
    # 300553 smart-title fallback: a SURVEY-mode node's title was too generic and got replaced by a distillation call. Nothing produces it
    # since the model-structure path was removed; the value stays because it is part of the shared work-item-tree contract, and stored
    # trees may carry it.
    SURVEY_TITLE_DISTILLED = "survey_title_distilled"
    # Per-row requirement splitting (2026-08-26): a source table row that
    # carries its own literal requirement identifier (see
    # requirement_rows' id-column gate) but that no generated
    # node's customer_id claimed -- the row may have been merged into
    # another requirement, or dropped entirely. An identified row going
    # unclaimed is a lost, explicitly-numbered customer requirement, the
    # worst failure mode this feature can have, so it gets its own kind
    # rather than reusing DROPPED_ROW (whose grouped message text is
    # hardcoded to the deterministic path's own mechanism) or
    # MISSING_TABLE_GROUP_COVERAGE (a lost GROUPING, not a lost
    # requirement). One warning per branch, same one-per-branch dedup
    # convention as MISSING_TABLE_GROUP_COVERAGE immediately above.
    MISSING_REQUIREMENT_ROW_COVERAGE = "missing_requirement_row_coverage"
    # A genuine customer ID is, by definition, unique to ONE requirement;
    # the model can report the same value on 2+ distinct Requirement
    # nodes when it mistakes a recurring product/variant name mentioned
    # in the source text for a per-row customer-assigned identifier (see
    # docs/handoff-heading-tier-detector-and-customer-id-fixes.md for the
    # confirmed live case). There is no way to tell which report (if any)
    # is genuinely correct -- so main.py's /level exit pass
    # (_enforce_requirement_only_fields) strips the value from EVERY node
    # that shares it rather than guessing, same "never fabricate, prefer
    # honest None" rule as MISSING_SOURCE_REFERENCE. One warning per tree,
    # `node_ids` listing every affected node and `detail["duplicateValue"]`
    # the shared value -- separate from MISSING_SOURCE_REFERENCE (that
    # kind means "no id was ever offered"; this one means "an id WAS
    # offered but couldn't be trusted").
    DUPLICATE_CUSTOMER_ID = "duplicate_customer_id"
    # An Epic/Feature's model-written title (the parent-summary pass) matched
    # one of its own descendant requirement titles, so the original heading
    # title was kept instead -- a Feature with a single Requirement child was
    # otherwise given exactly the child's title. See
    # id_tree_builder._apply_parent_summary_pass. needs_review: when even the
    # heading title collides, both nodes keep the same title and a human
    # should rename one.
    PARENT_TITLE_COLLISION = "parent_title_collision"
    # The acceptance-criteria grounding filter left out proposed criteria (or the whole proposal, for an unsupported assumption) that stated a value
    # the document does not contain. No model call failed; `detail["pass"]` is "acceptance_criteria", `dropped` counts criteria, `assumptionOnly` counts
    # items affected only by an assumption.
    CRITERIA_VALUE_UNGROUNDED = "criteria_value_ungrounded"
    # A heading that states a requirement (an obligation word in its own text) has sub-sections, so it was typed a section (Epic or Feature), not a
    # Requirement: its statement is kept at the top of that section's description, but the tree has one Requirement fewer than the source has statements.
    # Shown in the Check group (needs_review) but never blocks a write: nothing is lost and nothing has to be fixed. `node_ids` are the sections,
    # `detail["headings"]` the heading texts.
    REQUIREMENT_HEADING_IS_SECTION = "requirement_heading_is_section"
    # W1: a follow-up item matched an item already written to Azure DevOps (same v2 identity), but its content differs from what was
    # written. Nothing is updated automatically (D-W1b): the item stays `reuse` and the reviewer compares by hand. Emitted by the
    # orchestrator's dry run (one warning per job, `node_ids` the changed items), never by ingestion -- listed for parity, like
    # ADO_VERIFICATION_FAILED. A Check notice: it never blocks the write.
    CHANGED_SINCE_WRITTEN = "changed_since_written"
    # F1: the model provider's content filter blocked the knowledge-base text a pass sent, so the pass asked once more without it
    # (app.survey.content_filter). `detail["pass"]` names the pass ("scoring", "authoring", "trace_links"), `node_ids` the items it
    # handled without the KB text. Nothing is missing; those items were not grounded on the organization's KB.
    KB_CONTEXT_BLOCKED = "kb_context_blocked"
    # A stated table's columns that carry values but are read into no field of the work items (app.leveling.rule_builder).
    COLUMNS_NOT_IMPORTED = "columns_not_imported"


WARNING_SEVERITY: dict[WarningKind, WarningSeverity] = {
    WarningKind.REPARENTED_TO_FEATURE: WarningSeverity.AUTO_FIXED,
    WarningKind.GROUP_REPARENTED: WarningSeverity.AUTO_FIXED,
    WarningKind.CANONICAL_CHANGE_REVERTED: WarningSeverity.AUTO_FIXED,
    WarningKind.ASSETS_UNATTACHED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.ASSET_REFERENCE_UNRESOLVED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.BRIDGE_FEATURE_SYNTHESIZED: WarningSeverity.AUTO_FIXED,
    WarningKind.ROOTS_REGROUPED: WarningSeverity.AUTO_FIXED,
    WarningKind.CATCHALL_EPIC_WRAP: WarningSeverity.AUTO_FIXED,
    WarningKind.PARENT_CHOSEN: WarningSeverity.NEEDS_REVIEW,
    WarningKind.NEAR_DUPLICATE_CONFLICT: WarningSeverity.NEEDS_REVIEW,
    WarningKind.CONFLICT_JUDGMENT_SKIPPED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.OUTPUT_TRUNCATED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.SPREADSHEET_MAPPED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.SPREADSHEET_NOT_MAPPED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.SPREADSHEET_TEXT_UNCLEAR: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.SPREADSHEET_READ_BY_CODE: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.SOURCE_TYPE_SKIPPED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.SOURCE_STRUCTURE_VIOLATION: WarningSeverity.NEEDS_REVIEW,
    WarningKind.RULEBOOK_MISMATCH: WarningSeverity.NEEDS_REVIEW,
    WarningKind.PRESTUDY_APPLIED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.PRESTUDY_REJECTED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.NO_MODEL_TITLE: WarningSeverity.AUTO_FIXED,
    WarningKind.INVALID_FIGURE_IDS: WarningSeverity.NEEDS_REVIEW,
    WarningKind.INVALID_TABLE_IDS: WarningSeverity.NEEDS_REVIEW,
    WarningKind.INVALID_NODE_TYPE: WarningSeverity.NEEDS_REVIEW,
    WarningKind.DANGLING_PARENT: WarningSeverity.NEEDS_REVIEW,
    WarningKind.LOW_GROUNDING: WarningSeverity.NEEDS_REVIEW,
    WarningKind.ZERO_NODES: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.DROPPED_BLOCKS: WarningSeverity.NEEDS_REVIEW,
    WarningKind.MISSING_TABLE_GROUP_COVERAGE: WarningSeverity.NEEDS_REVIEW,
    WarningKind.MISSING_REQUIREMENT_ROW_COVERAGE: WarningSeverity.NEEDS_REVIEW,
    WarningKind.EXTERNAL_REFERENCE: WarningSeverity.NEEDS_REVIEW,
    WarningKind.SCORING_FAILED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.SCORING_MISSING: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.SCORING_INCONSISTENT_CATEGORIES: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.SCORING_SINGLE_VOTE: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.ADO_VERIFICATION_FAILED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.ENHANCEMENT_CALL_FAILED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.ENHANCEMENT_RESPONSE_INCOMPLETE: WarningSeverity.AUTO_FIXED,
    WarningKind.DOCUMENT_STUDY_INCOMPLETE: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.DROPPED_ROW: WarningSeverity.NEEDS_REVIEW,
    WarningKind.FRONT_MATTER_FOLDED: WarningSeverity.AUTO_FIXED,
    WarningKind.FRONT_MATTER_LEFT_OUT: WarningSeverity.AUTO_FIXED,
    WarningKind.INFORMATIONAL_SECTION_FOLDED: WarningSeverity.AUTO_FIXED,
    WarningKind.TRACE_LINK_INFERENCE_FAILED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.TRACE_LINKS_PARTIAL: WarningSeverity.NEEDS_REVIEW,
    WarningKind.ITEMS_LOST: WarningSeverity.NEEDS_REVIEW,
    WarningKind.REQUIREMENTS_NOT_ITEMS: WarningSeverity.NEEDS_REVIEW,
    WarningKind.LINES_BESIDE_REQUIREMENTS: WarningSeverity.NEEDS_REVIEW,
    WarningKind.REQUIREMENT_HOLDS_OTHERS: WarningSeverity.NEEDS_REVIEW,
    WarningKind.ITEM_CROSSES_HEADING: WarningSeverity.NEEDS_REVIEW,
    WarningKind.TEXT_UNACCOUNTED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.OBLIGATION_UNACCOUNTED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.OVERSIZED_REQUIREMENT: WarningSeverity.NEEDS_REVIEW,
    WarningKind.HEADING_ID_OFFSET_MISMATCH: WarningSeverity.NEEDS_REVIEW,
    WarningKind.UNSUPPORTED_CONTENT_NOTE: WarningSeverity.NEEDS_REVIEW,
    WarningKind.EMPTY_TABLE_CONTENT: WarningSeverity.NEEDS_REVIEW,
    WarningKind.VISION_CAPTIONING_DISABLED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.INVALID_MAPPING_TARGET: WarningSeverity.NEEDS_REVIEW,
    WarningKind.MAPPING_CALL_FAILED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.OCR_RECOVERED_TABLE_TEXT: WarningSeverity.NEEDS_REVIEW,
    WarningKind.NESTED_TABLE_DROPPED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.MISSING_SOURCE_REFERENCE: WarningSeverity.NEEDS_REVIEW,
    WarningKind.SURVEY_TITLE_DISTILLED: WarningSeverity.AUTO_FIXED,
    WarningKind.DUPLICATE_CUSTOMER_ID: WarningSeverity.NEEDS_REVIEW,
    WarningKind.PARENT_TITLE_COLLISION: WarningSeverity.NEEDS_REVIEW,
    WarningKind.CRITERIA_VALUE_UNGROUNDED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.REQUIREMENT_HEADING_IS_SECTION: WarningSeverity.NEEDS_REVIEW,
    WarningKind.CHANGED_SINCE_WRITTEN: WarningSeverity.NEEDS_REVIEW,
    WarningKind.KB_CONTEXT_BLOCKED: WarningSeverity.PIPELINE_ISSUE,
    WarningKind.COLUMNS_NOT_IMPORTED: WarningSeverity.NEEDS_REVIEW,
    WarningKind.KB_CONFLICTS_WITH_ORGANISATION: WarningSeverity.NEEDS_REVIEW,
}


class IntegrityWarning(BaseModel):
    """A single structured integrity signal surfaced to a human reviewer.
    Named IntegrityWarning (not `Warning`) to avoid shadowing the builtin.
    `raw` is the fully-formed human sentence -- always populated, so a
    client that doesn't recognize `kind` yet (or a legacy plain-string
    warning normalized on read by the frontend) can still show something
    sane. Construct via `make()`, never set `severity` directly, so
    WARNING_SEVERITY stays the single source of truth for the mapping."""

    kind: WarningKind
    severity: WarningSeverity
    node_ids: list[str] = Field(default_factory=list)
    detail: dict = Field(default_factory=dict)
    raw: str

    @classmethod
    def make(
        cls,
        kind: WarningKind,
        raw: str,
        node_ids: list[str] | None = None,
        detail: dict | None = None,
        severity: WarningSeverity | None = None,
    ) -> IntegrityWarning:
        """`severity` overrides the kind's default only when an instance is resolved differently (PARENT_TITLE_COLLISION)."""
        return cls(
            kind=kind,
            severity=severity or WARNING_SEVERITY[kind],
            node_ids=node_ids or [],
            detail=detail or {},
            raw=raw,
        )


class WorkItemTree(BaseModel):
    nodes: list[WorkItemNode] = Field(default_factory=list)
    # Non-fatal integrity signals surfaced to a human reviewer -- e.g.
    # SURVEY's LLM output covering noticeably fewer/more nodes than the
    # source document had blocks (see build_survey_tree's sanity check).
    # Always [] for BASELINE, which has no LLM step to produce a mismatch.
    warnings: list[IntegrityWarning] = Field(default_factory=list)
    # Source document excerpts (SharePoint/OneDrive KB, see app/kb/) cited
    # while formalizing this tree's requirements -- whole-document, not
    # per-node, mirroring trace_links below.
    kb_citations: list[KbCitation] = Field(default_factory=list)
    # None when no KB grounding ran (BASELINE, SURVEY without KB deps) or the
    # KB file listing failed -- reporting coverage never fails a job.
    kb_coverage: KbCoverage | None = None
    trace_links: list[TraceLink] = Field(default_factory=list)
    # The pattern that reads this document's customer code (study/rulebook.CustomerCodeRule), built in code from its learned shape. The orchestrator
    # reads the same code out of Azure DevOps values with it ("SHAPE-023#" is the code "SHAPE-023"), so both sides use one definition of a code.
    # None when the file has no such rule or it is switched off.
    customer_code_pattern: str | None = None
    # Figures/tables SURVEY's whole-document mapping stage judged structurally
    # irrelevant to every work item (a decorative logo, a divider, a page
    # ornament), or could not place at all because the mapping call itself
    # failed (see WarningKind.MAPPING_CALL_FAILED's fail-open contract).
    # Doc-wide, deliberately NOT per-node: an excluded item belongs to no
    # node by definition, so it appears in exactly one place -- here -- and
    # never in any node's figure_ids/table_ids. Populated only by
    # build_survey_tree's stage 2; always [] for BASELINE (no LLM stage, no
    # scope-judgment concept) and for a SURVEY run whose analysis client
    # doesn't implement map_figures_tables at all. Existing to be COUNTED and
    # shown ("N figure(s) excluded as decorative"), so a filtered-out item is
    # visible to a reviewer rather than silently dropped.
    excluded_figure_ids: list[str] = Field(default_factory=list)
    excluded_table_ids: list[str] = Field(default_factory=list)


def record_prompt(node: WorkItemNode, entry: object) -> None:
    """Notes on `node` the prompt that produced `entry` (the client's PROMPT_KEY tag), once. Called where an answer is applied, so only
    a prompt whose answer was used is listed; an untagged entry (a test double, an old cached answer) is no-op."""
    tags = entry.get(PROMPT_KEY) if isinstance(entry, dict) else None
    for tag in tags if isinstance(tags, list) else [tags]:
        if not isinstance(tag, dict):
            continue
        try:
            ref = PromptRef(**tag)
        except (TypeError, ValueError):
            continue
        if ref not in node.prompts:
            node.prompts.append(ref)
