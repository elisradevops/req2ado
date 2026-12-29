/* eslint-disable */
/**
 * This file was automatically generated from shared/schemas/canonical-doc.schema.json.
 * DO NOT EDIT — run `pnpm --filter @req2ado/shared-ts generate` instead.
 */

/**
 * Normalized representation of an ingested source document. Single source of truth — generate TS types (shared/ts) and pydantic models (shared/py) from this file; never hand-edit the generated code.
 */
export interface CanonicalDoc {
  document: {
    path: string;
    format: 'txt' | 'md' | 'docx' | 'pdf' | 'pdf_scanned' | 'xlsx' | 'pptx' | 'csv' | 'rtf' | 'image';
    sha256: string;
  };
  blocks: Block[];
  tables: Table[];
  figures: Figure[];
  /**
   * Figure ids whose storage (during /ingest) failed -- still captioned, but not viewable/attachable later. Never populated by /level; ado_verification_failed's own WarningKind precedent applies -- the orchestrator, not ingestion, turns a non-empty list here into its own synthesized WarningRecord.
   */
  failed_figure_storage_ids?: string[];
  /**
   * Whether /ingest actually opened the vision-LLM gate for this document (False for BASELINE, a preview call, a model without vision support, or no user identity). Round-tripped from /ingest's response through /level's own `doc` request body -- consumed there to emit a single tree-level WarningKind.vision_captioning_disabled warning when False and figures is non-empty.
   */
  vision_active?: boolean;
  /**
   * The canonical reading (structure engine, SSE) the job's wizard preview approved, claimed from its reading session: the contract and what it is bound to (file hash, model, engine and schema versions). Null: the legacy structure builders.
   */
  structure_reading?: {} | null;
  /**
   * What the pre-study learned about this file's conventions (the rulebook's JSON form: tables, document, hash), set by the orchestrator from the rulebook it stored for the file and carried to /level in this same body. Null: not studied. An empty object: studied, nothing to learn.
   */
  rulebook?: {} | null;
  /**
   * The Study of this document (ingestion's /study: grounded facts, orientation, table vocabulary), set by the orchestrator when STUDY_PHASE is on and carried to /level in this same body. Null: no Study; /level then runs today's primer and background study.
   */
  study?: {} | null;
  /**
   * Why vision did not (fully) run: baseline_mode, skip_vision_requested, model_not_vision_capable, no_user, vision_client_unavailable (vision_active false), or breaker_tripped (vision_active true but captioning stopped after consecutive failures). Null when vision ran normally.
   */
  vision_skip_reason?: string | null;
}
export interface Block {
  id: string;
  kind: 'title' | 'heading' | 'paragraph' | 'list_item' | 'table' | 'figure' | 'note' | 'open_tbd';
  text: string;
  heading_level?: number | null;
  /**
   * e.g. '1.1.1', '1.1.1.a'
   */
  number_label?: string | null;
  /**
   * Formatting evidence the file gives about this block, as facts: 'bold' (every run of its text is bold) and 'style:<name>' (a paragraph style other than the plain body styles). Nothing decides by them alone.
   */
  hints?: string[];
  source_ref: SourceRef;
}
export interface SourceRef {
  document_path: string;
  start_offset: number;
  end_offset: number;
  page?: number | null;
  /**
   * Last page this ref's content covers. Null means same as page, or unknown.
   */
  page_end?: number | null;
  /**
   * Null = real pagination from the file itself. 'rendered' = derived via a re-render (e.g. docx->PDF for pagination). 'interpolated' = bracketed between anchors, not directly matched.
   */
  page_provenance?: string | null;
  /**
   * Root-first heading/section labels for the section this ref was parsed from. Empty when no heading ancestry applies.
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
}
export interface Table {
  id: string;
  /**
   * Row-major grid. null at a position means it's SPANNED (absorbed by a preceding cell's colspan/rowspan) -- render no <td> there. A real TableCell with text:"" at a position is a genuine GAP (e.g. an empty PDF-detected cell) -- render an empty <td>. Every row has the same length (validated) -- a merge/gridBefore/gridAfter mismatch is a bug, not a valid shape.
   */
  cells: (TableCell | null)[][];
  /**
   * Fractions of table width (never source units like twips/EMU/chars/points) -- must sum to ~1.0 when present.
   */
  column_widths?: number[] | null;
  /**
   * Deliberately coarse -- not a full per-side border spec.
   */
  border_style?: 'none' | 'grid' | 'outer' | null;
  /**
   * Null = read from explicit source markup. 'heuristic' = geometrically/heuristically inferred (PDF only). Mirrors SourceRef.page_provenance's precedent.
   */
  style_provenance?: string | null;
  caption?: string | null;
  /**
   * A spreadsheet sheet its author hid: read and kept like any other, marked.
   */
  hidden?: boolean;
  /**
   * Rows of a spreadsheet its author hid (indexes into cells): read and kept, marked.
   */
  hidden_rows?: number[];
  source_ref: SourceRef;
}
export interface TableCell {
  text: string;
  colspan?: number;
  rowspan?: number;
  is_header?: boolean;
  bold?: boolean;
  /**
   * Normalized #rrggbb, contrast-adapted for dual light/dark theme safety. 'No fill' (auto/white/near-white) is normalized to null, not a literal white.
   */
  background_color?: string | null;
  /**
   * Normalized #rrggbb, contrast-adapted -- see background_color.
   */
  text_color?: string | null;
  align?: 'left' | 'center' | 'right' | 'justify' | null;
  /**
   * Set when this cell's text could not be extracted directly and was recovered via OCR on a rendered crop -- see TableCell.ocr_recovered's own docstring in canonical/model.py.
   */
  ocr_recovered?: boolean;
  /**
   * Set when this cell's own DOCX markup contains a nested table whose content could not be represented in the canonical model and was dropped -- see TableCell.nested_table_dropped's own docstring in canonical/model.py.
   */
  nested_table_dropped?: boolean;
}
export interface Figure {
  id: string;
  caption?: string | null;
  /**
   * The author's own short title for this figure, parsed from a 'Figure N: Title' caption line in the source document itself, or an LLM-generated short title when the document provides no caption line of its own. Distinct from `caption` (the vision model's prose description): `name` is a short noun phrase meant for display (UI label, ADO attachment filename).
   */
  name?: string | null;
  source_ref: SourceRef;
  /**
   * Why `caption` is null, when it is. 'insignificant': the vision model judged the figure decorative/non-technical. 'vision_failed': the vision call itself errored/timed out or returned an unparseable response. Null both when a real caption was produced AND when vision never ran for this figure at all (disabled for the whole run, or BASELINE mode) -- the latter is deliberately not distinguished here; see CanonicalDoc.vision_active and WarningKind.vision_captioning_disabled for that case instead.
   */
  caption_status?: 'insignificant' | 'vision_failed' | null;
  /**
   * The vision model's own one-line reason when it judged the figure not significant ('A company logo.'), kept so a reloaded job can say why a figure has no description. Set beside caption_status 'insignificant'; null otherwise.
   */
  caption_reason?: string | null;
  /**
   * The author's own label for the figure as printed on its caption line ('Figure 7'), so a reference to it ('see Figure 7') can be matched. Null when the document gives no numbered caption.
   */
  label?: string | null;
  /**
   * A figure printed inside a table cell: that table's id. Null for a figure in running text.
   */
  table_id?: string | null;
  /**
   * A figure printed inside a table cell: the row it is in (index into the table's cells).
   */
  table_row?: number | null;
}
