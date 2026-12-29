import type { WarningRecord, WarningSeverity } from './warnings';
import type { KbConflict } from '../api/kb';
import { conflictEntry, conflictOrganisation, conflictYours } from './kbConflicts';

// Grouped by what the reviewer has to DO, not by how bad the failure was
// (that is `severity`, which ingestion owns and which stays visible as
// "Reported as" in a row's details). A pipeline failure that leaves the
// output complete -- e.g. an optional enhancement call that fell back to the
// original text -- is `info`; a Requirement that would reach Azure DevOps
// without its Customer ID is `fix`.
export type WarningGroup = 'fix' | 'review' | 'info';

export const GROUP_ORDER: WarningGroup[] = ['fix', 'review', 'info'];

export const GROUP_META: Record<WarningGroup, { title: string; line: string; actionLabel: string }> = {
  fix: {
    title: 'Fix before writing',
    line: 'These would reach Azure DevOps wrong or incomplete.',
    actionLabel: 'Fix in tree',
  },
  review: {
    title: 'Review',
    line: 'Judgment calls. Check each one.',
    actionLabel: 'Review in tree',
  },
  info: {
    title: 'For your information',
    line: 'Nothing to do. Shown so you know what happened.',
    actionLabel: 'Show in tree',
  },
};

export const SEVERITY_LABEL: Record<WarningSeverity, string> = {
  auto_fixed: 'Automatically fixed',
  needs_review: 'Needs review',
  pipeline_issue: 'Pipeline issue',
};

// decide: keep the items or exclude them. change: the items need an edit, never a bulk Exclude. tell: nothing to decide.
// missing: content may be lost, shown to check before writing. `group` says how important a finding is and what blocks; this does not.
export type WarningAsks = 'decide' | 'change' | 'tell' | 'missing';

export interface KindMeta {
  title: string;
  group: WarningGroup;
  // What the review wizard asks of the reviewer. Required, so a new kind cannot fall back to a question it does not have.
  asks: WarningAsks;
  // One-line subtitle on the collapsed row.
  short: string;
  // Details: what the warning means for the output, and what (if anything)
  // the reviewer should do about it.
  means: string;
  todo: string;
  // Reason chip shown on an affected tree row while this kind is focused.
  chip: string;
  // Count noun when a kind has no nodeIds and records are counted instead.
  unit: [singular: string, plural: string];
  // Overrides GROUP_META's action label for the row's tree button.
  actionLabel?: string;
  // How a `fix` kind is cleared before the write. `per_item` (the default): every affected item gets its own decision. `kind_counted`:
  // the value is missing from the source document (nothing to correct), so one counted acknowledgement of the whole kind is allowed.
  // `acknowledge`: each finding (record) is cleared only on purpose -- acknowledged, or one of its items left out of the write; marking
  // the items reviewed never clears it. The server's list is ACKNOWLEDGE_ONLY_KINDS (orchestrator write-gate.ts).
  ackPolicy?: AckPolicy;
  // The tail of the counted action's label: "Accept 7 <countedAckLabel>". Required for a `kind_counted` kind.
  countedAckLabel?: string;
}

export type AckPolicy = 'per_item' | 'kind_counted' | 'acknowledge';

// Closed vocabulary (ingestion's app.workitem.model.WarningKind). `kind` on
// WarningRecord is `string` on purpose -- ingestion can add one without a
// matching frontend release; kindMeta()'s fallback renders those sanely.
export const KIND_META: Record<string, KindMeta> = {
  // The groups below are not in group order: each entry carries its own `group`, which is what the app reads.
  missing_source_reference: {
    title: 'Requirement has no Customer ID',
    group: 'fix',
    asks: 'decide',
    short: 'No Customer ID was found for these requirements in the document. None was invented.',
    means: 'These requirements will be created in Azure DevOps without a Customer ID.',
    todo: 'If the source document has an ID for them, open each item and add it before you write.',
    chip: 'No Customer ID',
    unit: ['requirement', 'requirements'],
    ackPolicy: 'kind_counted',
    countedAckLabel: 'without a Customer ID',
  },
  duplicate_customer_id: {
    title: 'Customer ID removed: reported on several requirements',
    group: 'fix',
    asks: 'decide',
    short: 'The same Customer ID appeared on more than one requirement, so it was removed from all of them.',
    means: 'These requirements will be created without a Customer ID rather than with a wrong one.',
    todo: 'Check the source document and add the real ID to the right requirement before you write.',
    chip: 'ID removed',
    unit: ['requirement', 'requirements'],
  },
  parent_title_collision: {
    title: 'Epic/Feature title matches a child requirement',
    group: 'fix',
    asks: 'decide',
    short: "An Epic or Feature was given the same title as one of the requirements under it, so its original heading was kept.",
    means: 'The parent and child may still read the same in Azure DevOps if the heading is identical too.',
    todo: 'Open the parent item and give it a title that names the broader capability before you write.',
    chip: 'Same title',
    unit: ['item', 'items'],
  },
  criteria_value_ungrounded: {
    title: 'Acceptance criteria left out',
    group: 'review',
    asks: 'change',
    short: 'Some proposed acceptance criteria were left out because they named values not found in the document.',
    means: 'Nothing wrong was written. These items have no proposed criteria, or fewer than the model suggested.',
    todo: 'If the item needs acceptance criteria, add them by hand before writing to Azure DevOps.',
    chip: 'Criteria left out',
    unit: ['item', 'items'],
  },
  requirement_heading_is_section: {
    title: 'Statement kept as a section',
    group: 'review',
    asks: 'change',
    short: 'A heading that states a requirement has sub-sections, so it is a section, not a Requirement.',
    means: 'The statement is at the top of the section\'s description, so nothing is lost. The tree has one Requirement fewer than the document has statements.',
    todo: 'Open the section and check its statement. Add a Requirement under it if the statement should be tracked on its own.',
    chip: 'Kept as a section',
    unit: ['section', 'sections'],
  },
  changed_since_written: {
    title: 'Changed since it was written',
    group: 'review',
    asks: 'change',
    short: 'An item matches one already in Azure DevOps, but its text is different now.',
    means: 'The item matches one already in Azure DevOps whose text differs from this file. It is linked to that item as it is: nothing is updated automatically.',
    todo: 'Open the item in Azure DevOps and compare. Update the Azure DevOps item by hand, or leave it.',
    chip: 'Changed since written',
    unit: ['item', 'items'],
  },
  spreadsheet_mapped: {
    title: 'Spreadsheet read row by row',
    group: 'review',
    asks: 'tell',
    short: 'The model chose which columns hold each item\'s id, title and text. Check them.',
    means: 'Every row of the sheet became one item, with its text copied word for word. Which column is the id, the title, the text and the section was the model\'s reading of the sheet.',
    todo: 'Compare the columns named in the details with the sheet. If one is wrong, fix the headings in the file and resubmit the job.',
    chip: 'Columns chosen by AI',
    unit: ['sheet', 'sheets'],
  },
  spreadsheet_not_mapped: {
    title: 'Spreadsheet not read row by row',
    group: 'review',
    asks: 'missing',
    short: 'A sheet could not be read as a list of requirements, so it was analysed as ordinary content.',
    means: 'The model could not map this sheet row by row (the details say why). A large sheet read as ordinary content can lose rows.',
    todo: 'Compare the number of items with the number of rows in the sheet. If rows are missing, fix the sheet\'s headings and resubmit, or add the items by hand.',
    chip: 'Not read row by row',
    unit: ['sheet', 'sheets'],
  },
  spreadsheet_read_by_code: {
    title: 'Sheet read by fixed rules',
    group: 'review',
    asks: 'missing',
    short: 'The model did not say how to read a sheet, so fixed rules chose its columns.',
    means: 'The model declined or gave an unusable answer twice (the details name the reason). The columns were chosen by fixed rules, which may not suit this sheet.',
    todo: 'Open a few items and compare them with the sheet. If they are wrong, resubmit the job or give the columns clearer headings.',
    chip: 'Read by fixed rules',
    unit: ['sheet', 'sheets'],
  },
  spreadsheet_text_unclear: {
    title: 'Requirement text not made out',
    group: 'review',
    asks: 'missing',
    short: 'The column holding the requirement text in a sheet could not be made out.',
    means: 'The column the model read as the text holds mostly numbers or codes (the details name it), also after it was asked again. The items may carry the wrong text.',
    todo: 'Open a few items and compare them with the sheet. If the text is wrong, give the text column a clearer heading and resubmit the job.',
    chip: 'Text column unclear',
    unit: ['sheet', 'sheets'],
  },
  source_type_skipped: {
    title: 'Rows not imported',
    group: 'review',
    asks: 'tell',
    short: 'The file has rows of a type this tool does not create (for example Test Case), or rows that state no usable type or title.',
    means: 'Only Epic, Feature and Requirement are created. Those rows were not imported and nothing was retyped to fit: every item that was imported has the type the file states.',
    todo: 'Check the count in the details against the file. Add the skipped rows by hand if they are wanted.',
    chip: 'Rows not imported',
    unit: ['group of rows', 'groups of rows'],
  },
  source_structure_violation: {
    title: 'Structure the ladder does not allow',
    group: 'review',
    asks: 'change',
    short: 'The file nests items in a way Epic > Feature > Requirement does not allow, for example a Requirement directly under an Epic.',
    means: 'The items were kept exactly as the file states them: no type or parent was changed. When the job runs With AI review, each item also has a suggested fix (a place to move it, or another type) with the reason; nothing was applied. Azure DevOps may refuse a link the ladder does not allow when the job is written.',
    todo: 'Check each item and its suggested fix. Fix the nesting in the file and resubmit, or move the items by hand before writing.',
    chip: 'Nesting not allowed',
    unit: ['table', 'tables'],
  },
  rulebook_mismatch: {
    title: 'Result differs from the file',
    group: 'fix',
    asks: 'decide',
    short: 'An item\'s type or parent in the result is not what the file states.',
    means: 'The file states these items\' types and nesting, and a later step changed them. Nothing is meant to do that, so the result for these items cannot be trusted.',
    todo: 'Compare the listed items with the file, correct them by hand, and report the job so the cause can be fixed.',
    chip: 'Differs from file',
    unit: ['item', 'items'],
  },
  prestudy_applied: {
    title: 'File conventions read by the model',
    group: 'review',
    asks: 'tell',
    short: 'The model read how this file states its item types and nesting; the answer was checked against every row or heading.',
    means: 'The file does not use headings the tool already knows, so the model named its conventions (which column is the type, how rows nest, which labels state a type). Code checked that answer against the whole file and built the items from it. The items themselves were not written by the model.',
    todo: 'Compare the rules in the details with the file. If one is wrong, fix the file\'s headings or labels and resubmit.',
    chip: 'Read by the model',
    unit: ['table or document', 'tables or documents'],
  },
  prestudy_rejected: {
    title: 'Model\'s reading of the file not used',
    group: 'review',
    asks: 'tell',
    short: 'The model\'s answer about how this file states its items failed a check, so the file was read by its recognised headings and shape.',
    means: 'The details say why. Nothing from the answer was applied: the result is the same as if the model had not been asked.',
    todo: 'Check the type and nesting of the items against the file. If they are wrong, rename the file\'s headings to the usual ones (Work Item Type, Title 1/2/3, ID/Parent) and resubmit.',
    chip: 'Model reading refused',
    unit: ['table or document', 'tables or documents'],
  },
  zero_nodes: {
    title: 'A section produced no items',
    group: 'fix',
    asks: 'decide',
    short: 'A section with real content produced no work items.',
    means: 'Requirements from this section are missing from the tree.',
    todo: 'Resubmit the job (the button at the top of this page), or add the items manually after you write.',
    chip: 'No items',
    unit: ['section', 'sections'],
  },
  output_truncated: {
    title: 'Model output truncated',
    group: 'fix',
    asks: 'decide',
    short: 'The model hit its output limit, so a section may be incomplete.',
    means: 'Results for this section may be missing items.',
    todo: 'Resubmit the job, or add any missing items by hand. If it keeps happening, ask your administrator to raise the model\'s output limit.',
    chip: 'Possibly incomplete',
    unit: ['section', 'sections'],
  },
  dropped_row: {
    title: 'Row not represented in the tree',
    group: 'fix',
    asks: 'decide',
    short: 'A source row had no item to fold into, so its content is not in the proposed tree.',
    means: 'The content of these rows is not represented anywhere in the tree.',
    todo: 'Check the source table. Add an item for any row that matters.',
    chip: 'Not in tree',
    unit: ['row', 'rows'],
  },
  trace_link_write_failed: {
    title: 'Trace links failed to write to Azure DevOps',
    group: 'fix',
    asks: 'decide',
    short: 'The work items were created, but some trace links could not be written.',
    means: 'Every work item exists in Azure DevOps. Only these links are missing.',
    todo: 'Open the affected item and use the retry control next to its link.',
    chip: 'Link failed',
    unit: ['link', 'links'],
  },

  near_duplicate_conflict: {
    title: 'Near-duplicates with conflicting values',
    // Fix before writing: a confirmed conflict (the judge found the same parameter with different values) needs a decision on each item.
    // Both items stay; nothing is resolved automatically. An unsure judgment is conflict_judgment_skipped, which does not block.
    group: 'fix',
    asks: 'decide',
    short: 'Items that describe the same thing but state different values.',
    means: 'The source restates one parameter inconsistently, or the model split one requirement in two. Both items are kept until you decide.',
    todo: 'Open both items. Keep the correct value, then edit or exclude the other. To keep both as they are, press "Acknowledge" on the conflict: only that unblocks Write. Marking an item reviewed does not.',
    chip: 'Conflicting value',
    unit: ['conflict', 'conflicts'],
    actionLabel: 'Compare',
    ackPolicy: 'acknowledge',
    countedAckLabel: 'keeping both items as they are',
  },
  identity_check_failed: {
    title: 'Not checked against Azure DevOps by Customer ID',
    group: 'fix',
    asks: 'decide',
    short: 'These items could not be looked up by their Customer ID, so they may already exist in Azure DevOps.',
    means: 'Writing them without a check could create a second item for the same requirement.',
    todo: 'Search Azure DevOps for each Customer ID, then exclude the item or mark it reviewed to create it.',
    chip: 'Not checked',
    unit: ['item', 'items'],
  },
  identity_unreconciled: {
    title: 'Imported before, not matched',
    group: 'fix',
    asks: 'decide',
    short: 'This file was imported before, and these items without a Customer ID matched nothing already in Azure DevOps.',
    means: 'The file was read differently this time, so one of them may already exist under other wording, a split or a merge.',
    todo: 'Search Azure DevOps for each item, then exclude it or mark it reviewed to create it.',
    chip: 'Not matched',
    unit: ['item', 'items'],
  },
  canonical_change_reverted: {
    title: 'Changes to the document\'s own reading put back',
    group: 'info',
    asks: 'tell',
    short: 'A later step tried to change a requirement\'s statement, Customer ID, parent or the set of requirements; the change was put back.',
    means: 'The items keep the document\'s own reading. Wording proposals stay as suggestions.',
    todo: 'Nothing to do.',
    chip: 'Put back',
    unit: ['change', 'changes'],
  },
  near_duplicate_kept: {
    title: 'Same as an existing item, but another Customer ID or section',
    group: 'review',
    asks: 'decide',
    short: 'The duplicate check found these items equivalent to existing work items, but their Customer IDs or sections differ.',
    means: 'Both are kept: the same wording can be a different requirement in another part of the system. Nothing was skipped.',
    todo: 'Compare each item with the existing one. Keep it, or exclude it if it really is the same requirement.',
    chip: 'Kept: context differs',
    unit: ['item', 'items'],
  },
  assets_unattached: {
    title: 'Figures or tables not in any item',
    group: 'review',
    asks: 'decide',
    short: 'These figures or tables are not inside any requirement or section of the reading, so no item carries them.',
    means: 'They were kept, not attached by position: one may belong to an item, or be document-level material such as a logo.',
    todo: 'Look at each one, then attach it to the item it belongs to or mark it not needed. Write waits for a decision on each one that may matter.',
    chip: 'Not attached',
    unit: ['figure or table', 'figures or tables'],
  },
  // Not a warning ingestion sends: an item proposed to be skipped as a duplicate of an existing work item, not yet approved. It is counted
  // from the diff (utils/writeGate.ts), and only approving the skip, creating the item anyway or excluding it decides it.
  asset_reference_unresolved: {
    title: 'References to figures or tables not found',
    group: 'review',
    asks: 'change',
    short: 'These items refer to a figure or table by its number ("see Figure 7"), but the document has no such caption, or has several.',
    means: 'Nothing was attached for these references: a guess could put the wrong drawing or table on a requirement.',
    todo: 'Check each reference against the document. If a figure or table belongs to the item, attach it from "Figures and tables not in any item" or in Azure DevOps.',
    chip: 'Reference not found',
    unit: ['item', 'items'],
  },
  // Not a warning ingestion sends: a figure or table no item carries ('assets_unattached') that may hold requirement content and has no
  // decision yet. Counted from that record (utils/writeGate.ts unresolvedAssetCount); only attaching it or marking it not needed decides it.
  asset_unresolved: {
    title: 'Figures and tables to place',
    group: 'fix',
    asks: 'decide',
    short: 'These figures or tables are not in any item, and one may hold requirement content.',
    means: 'Nothing was attached by guess. Until you decide, Write would leave them out without anyone having looked at them.',
    todo: 'Open "Figures and tables not in any item", look at each one, then attach it to its item or mark it not needed.',
    chip: 'To place',
    unit: ['figure or table', 'figures or tables'],
  },
  duplicate_skip_unapproved: {
    title: 'Skips to approve: matches existing work items',
    group: 'fix',
    asks: 'decide',
    short: 'These items match an existing work item (by similarity, or by identity with changed text) and are not created unless you decide otherwise.',
    means: 'A similarity match is a judgment, not proof; an identity match whose text changed may now be a different requirement. Nothing is skipped until you approve it.',
    todo: 'Open each item, compare it with the existing one, then approve the skip or create it as a new item. You can approve all of them at once.',
    chip: 'Skip to approve',
    unit: ['item', 'items'],
    actionLabel: 'Compare',
  },
  // Not a warning ingestion sends: an item to create whose customer code several existing items carry. Counted from the diff (utils/writeGate.ts
  // unchosenCustomerLinkIds); only choosing the items to link, or none, decides it.
  customer_link_unchosen: {
    title: 'Choose the customer requirement to link',
    group: 'fix',
    asks: 'decide',
    short: 'These items name a customer requirement that more than one existing work item carries.',
    means: 'Linking to the wrong one is worse than not linking, so nothing is linked by guess. Until you choose, Write waits.',
    todo: 'Open each item, tick the existing requirements it should Affect, or choose not to link.',
    chip: 'Choose a link',
    unit: ['item', 'items'],
    actionLabel: 'Choose',
  },
  conflict_judgment_skipped: {
    title: 'Near-duplicates not checked for conflicts',
    group: 'review',
    asks: 'decide',
    short: 'The model could not compare these near-duplicate items for conflicting values.',
    means: 'The check failed, so these items may still state different values for the same thing.',
    todo: 'Compare the listed items yourself and keep the correct value.',
    chip: 'Not checked',
    unit: ['cluster', 'clusters'],
    actionLabel: 'Compare',
  },
  low_grounding: {
    title: 'Low grounding: possible fabrication',
    group: 'review',
    asks: 'decide',
    short: "These items' descriptions share little wording with their source text.",
    means: 'The model may have added detail that is not in your document.',
    todo: "Read each item against its source. Edit or exclude anything the document doesn't say.",
    chip: 'Low grounding',
    unit: ['item', 'items'],
  },
  dropped_blocks: {
    title: 'Content the model may have dropped',
    group: 'review',
    asks: 'missing',
    short: "Source text that no generated item refers to, even paraphrased.",
    means: 'Some source text did not end up in any work item. Often these are labels, captions or cross-references that need nothing.',
    todo: 'Read each passage. If it is real technical content, add it as an item by hand.',
    chip: 'Source dropped',
    unit: ['section', 'sections'],
  },
  vision_captioning_disabled: {
    title: 'Figures were not described',
    group: 'review',
    asks: 'tell',
    short: 'The figures in this document have no AI-written description.',
    means:
      'Figure captioning was off for this run, or it stopped after several failed calls. Items that rely on a figure have only the figure itself, with no description of what it shows.',
    todo: 'Check that the selected model can read images and that the model backend is reachable, then resubmit the job. Or describe the important figures by hand.',
    chip: 'No figure captions',
    unit: ['notice', 'notices'],
  },
  missing_requirement_row_coverage: {
    title: 'A numbered source requirement is missing',
    group: 'review',
    asks: 'missing',
    short: 'A source row has its own requirement ID, but no generated item claims it.',
    means: 'It may have been merged into another requirement or dropped.',
    todo: 'Check the source table for this section and add the requirement if it is missing.',
    chip: 'Row missing',
    unit: ['row', 'rows'],
  },
  missing_table_group_coverage: {
    title: 'Table group missing from output',
    group: 'review',
    asks: 'missing',
    short: "A table group with 2+ items didn't produce its own distinct item.",
    means: 'Its children may have been folded into a broader item.',
    todo: 'Check that the group appears the way you expect in the tree.',
    chip: 'Group missing',
    unit: ['group', 'groups'],
  },
  invalid_figure_ids: {
    title: 'Invalid figure reference dropped',
    group: 'review',
    asks: 'change',
    short: "The model referenced a figure that wasn't offered in its section.",
    means: 'The invalid reference was dropped. Real content may have been expected there.',
    todo: "Check the item's attached figures against the source.",
    chip: 'Figure dropped',
    unit: ['item', 'items'],
  },
  invalid_table_ids: {
    title: 'Invalid table reference dropped',
    group: 'review',
    asks: 'change',
    short: "The model referenced a table that wasn't offered in its section.",
    means: 'The invalid reference was dropped. Real content may have been expected there.',
    todo: "Check the item's attached tables against the source.",
    chip: 'Table dropped',
    unit: ['item', 'items'],
  },
  invalid_node_type: {
    title: 'Invalid item type defaulted',
    group: 'review',
    asks: 'change',
    short: 'The model returned a type outside Epic, Feature and Requirement.',
    means: 'These items were set to Requirement.',
    todo: 'Change the type in the item if it should be an Epic or Feature.',
    chip: 'Type defaulted',
    unit: ['item', 'items'],
  },
  dangling_parent: {
    title: 'Unresolved parent reference',
    group: 'review',
    asks: 'change',
    short: "The model named a parent that doesn't exist in its section.",
    means: "These items were attached as their section's root instead.",
    todo: 'Move each item under the right parent if the placement is wrong.',
    chip: 'Parent unknown',
    unit: ['item', 'items'],
  },
  external_reference: {
    title: 'References to documents not in your knowledge base',
    group: 'review',
    asks: 'tell',
    short: "The source points to documents that were never ingested.",
    means: "With AI review can't verify or use content it doesn't have.",
    todo: 'Add the referenced documents to your knowledge base so future runs can ground against them.',
    chip: 'External ref',
    unit: ['reference', 'references'],
  },
  classification_not_representable: {
    title: "Classification not available in this project's field",
    group: 'review',
    asks: 'tell',
    short: "No matching value in this project's Requirement Type field.",
    means: "The requirement was left at Azure DevOps' default value.",
    todo: 'Set the classification manually if it matters.',
    chip: 'Default type',
    unit: ['requirement', 'requirements'],
  },
  customer_id_field_not_configured: {
    title: 'Customer ID field not configured in this project',
    group: 'review',
    asks: 'tell',
    short: 'No matching field exists on the Requirement type in this project.',
    means: "The Customer ID can't be written to Azure DevOps. It is still saved in this app's review UI.",
    todo: 'Add the field in Azure DevOps if you need the ID there.',
    chip: 'ID not written',
    unit: ['requirement', 'requirements'],
  },
  business_impact_field_missing: {
    title: 'Business impact not written',
    group: 'review',
    asks: 'tell',
    short: 'The field chosen for the business impact is no longer on the Requirement type.',
    means: 'The accepted business impact was not written to Azure DevOps. The text is still in this review.',
    todo: 'Add the field back to the Requirement type in Azure DevOps, or copy the text in by hand.',
    chip: 'Impact not written',
    unit: ['requirement', 'requirements'],
  },
  customer_code_not_found: {
    title: 'Customer requirement not found',
    group: 'review',
    asks: 'tell',
    short: 'A customer code names a requirement that Azure DevOps does not have.',
    means: 'These requirements name a customer code that no item in the project carries in its Customer ID, so they are created without an Affects link.',
    todo: 'Check the code in the file, or add the customer requirement in Azure DevOps and start the job again.',
    chip: 'Code not found',
    unit: ['requirement', 'requirements'],
  },
  customer_lookup_failed: {
    title: 'Customer lookup failed',
    group: 'review',
    asks: 'tell',
    short: 'The customer requirement could not be looked up in Azure DevOps.',
    means: 'The search for the customer requirement failed, so these requirements are created without an Affects link.',
    todo: 'Start the job again when Azure DevOps answers, or link them by hand after writing.',
    chip: 'Lookup failed',
    unit: ['requirement', 'requirements'],
  },
  customer_code_missing: {
    title: 'No customer code',
    group: 'info',
    asks: 'tell',
    short: 'These rows name no customer requirement.',
    means: 'The column the customer code is read from holds no code in these rows, so they are created without an Affects link.',
    todo: 'Nothing to do unless a row should name a customer requirement: then add the code to the file and start the job again.',
    chip: 'No code',
    unit: ['requirement', 'requirements'],
  },
  other: {
    title: 'Other analysis notices',
    group: 'review',
    asks: 'tell',
    short: 'Notices from an earlier run, before warning types were tracked.',
    means: 'Lower-level signals. Usually safe to ignore unless the affected item looks wrong.',
    todo: 'Read the details. Check the item in the tree only if something looks off.',
    chip: 'Notice',
    unit: ['notice', 'notices'],
  },

  enhancement_call_failed: {
    title: 'Enhanced wording unavailable',
    group: 'info',
    asks: 'tell',
    short: 'An optional text-enhancement step failed, so these items keep their extracted text.',
    means: 'These items use their original extracted text. Only their wording is affected: this step never adds or removes items.',
    todo: 'Nothing required. To get enhanced wording, resubmit the job.',
    chip: 'Original wording',
    unit: ['item', 'items'],
  },
  overview_reused: {
    title: 'Saved overview reused',
    group: 'info',
    asks: 'tell',
    short: 'This run reused a saved overview of the same file instead of reading it again.',
    means: 'The overview was built by an earlier run on identical content. Nothing is missing.',
    todo: 'Nothing required.',
    chip: 'Reused overview',
    unit: ['notice', 'notices'],
  },
  boilerplate_excluded: {
    title: 'Notices left out',
    group: 'info',
    asks: 'tell',
    short: 'These items look like a notice (a disclaimer, copyright line or revision table), not a requirement, so they were left out.',
    means: 'The text starts like document furniture and states no obligation. Nothing was deleted: each item is still in the tree, marked Excluded.',
    todo: 'Nothing required. If one of them is a real requirement, Include it.',
    chip: 'Left out as a notice',
    unit: ['item', 'items'],
  },
  // Not a warning the pipeline emits: the label the tree filter wears when "Approve clean items" shows its
  // list. "info", so the filter offers no mark-all-reviewed of its own (that would skip the spot-check).
  // Never put a pipeline warning under this kind: it would take this entry's wording.
  clean_items: {
    title: 'Clean items',
    group: 'info',
    asks: 'tell',
    short: 'Items that were not flagged.',
    means: 'Not flagged: no score or warning asks for a closer look. That does not replace reading the item.',
    todo: 'Nothing required.',
    chip: 'Not flagged',
    unit: ['item', 'items'],
  },
  // Not a warning the pipeline emits: the label the tree filter wears when the write summary shows the items left out of the write
  // (excluded by the reviewer or under an excluded ancestor). "info", so no mark-all-reviewed is offered for it.
  excluded_items: {
    title: 'Excluded items',
    group: 'info',
    asks: 'tell',
    short: 'Items left out of the write.',
    means: 'Excluded by you, or under an excluded parent. They are not written to Azure DevOps.',
    todo: 'Nothing required. Include an item again if it should be written.',
    chip: 'Excluded',
    unit: ['item', 'items'],
  },
  document_study_incomplete: {
    title: 'Document study incomplete',
    group: 'info',
    asks: 'tell',
    short: 'The study of the document did not read every part of the file, so some steps had less context.',
    means: 'The unread parts gave no context to the figure descriptions and the acceptance-criteria proposals. The items are built from the document itself, not from the study, so the study does not decide which items exist.',
    todo: 'Nothing required. Resubmit the job to read the unread parts again.',
    chip: 'Study incomplete',
    unit: ['warning', 'warnings'],
  },
  enhancement_response_incomplete: {
    title: 'Enhanced wording incomplete',
    group: 'info',
    asks: 'tell',
    short: "An enhancement response didn't cover every item, so those keep their extracted text.",
    means: 'These items use their original extracted text. Only their wording is affected: this step never adds or removes items.',
    todo: 'Nothing required.',
    chip: 'Original wording',
    unit: ['item', 'items'],
  },
  kb_context_blocked: {
    title: 'Knowledge base left out',
    group: 'info',
    asks: 'tell',
    short: "The model provider's content filter blocked the knowledge-base text, so one step ran without it for these items.",
    means: "These items are complete, but the step named in the details did not use your organization's knowledge base for them.",
    todo: 'Nothing required. If it repeats, check the knowledge-base document for text that reads like an instruction to the model.',
    chip: 'Without knowledge base',
    unit: ['item', 'items'],
  },
  kb_conflicts_with_organisation: {
    title: "Your knowledge base conflicts with the organisation's",
    group: 'info',
    asks: 'tell',
    short: "Entries of your own knowledge base were overridden by your organisation's.",
    means: "Where your knowledge base and your organisation's say different things (a category, a pinned or removed category, a definition, a term, how an obligation is stated), the organisation's was used to score this job. The details list each one with both versions.",
    todo: "Nothing required for this job. To end the conflict, change your own documents or rubric on the Knowledge base page.",
    chip: 'KB conflicts',
    unit: ['entry', 'entries'],
  },
  columns_not_imported: {
    title: 'Columns not imported',
    group: 'info',
    asks: 'tell',
    short: 'The file has columns with values that were not read into any work item field.',
    means: 'Only the type, title, nesting, Customer ID and Description columns are read. The values of the columns named in the details are in no work item; nothing was changed or guessed from them.',
    todo: 'Nothing required. If a listed column matters, add its values to the items by hand for now.',
    chip: 'Columns not imported',
    unit: ['table', 'tables'],
  },
  scoring_failed: {
    title: 'Quality scoring failed',
    group: 'info',
    asks: 'tell',
    short: 'Scoring failed for a batch of items. Their content is unaffected.',
    means: 'These items show no quality score.',
    todo: 'Optional: open an item and use Rescore, or resubmit the job.',
    chip: 'No score',
    unit: ['batch', 'batches'],
  },
  scoring_missing: {
    title: 'No valid score returned',
    group: 'info',
    asks: 'tell',
    short: "The scoring response didn't include a usable score for some items.",
    means: 'These items show no quality score.',
    todo: 'Optional: open an item and use Rescore.',
    chip: 'No score',
    unit: ['batch', 'batches'],
  },
  scoring_single_vote: {
    title: 'Scores rest on one vote',
    group: 'info',
    asks: 'tell',
    short: "A second scoring pass failed, so these items' scores come from one pass.",
    means: 'The scores are shown but are less certain. The details name the failure.',
    todo: 'Optional: open an item and use Rescore.',
    chip: 'One vote',
    unit: ['item', 'items'],
  },
  scoring_inconsistent_categories: {
    title: 'Inconsistent scoring categories',
    group: 'info',
    asks: 'tell',
    short: 'Different category names were used across items in one scoring batch.',
    means: 'Category gauges may look inconsistent for this batch.',
    todo: 'Nothing required.',
    chip: 'Mixed categories',
    unit: ['batch', 'batches'],
  },
  trace_link_inference_failed: {
    title: 'No trace links suggested',
    group: 'info',
    asks: 'tell',
    short: 'Whole-document trace-link inference failed for this run.',
    means: 'Every proposed item is complete. None of them has suggested trace links.',
    todo: 'Add links in Azure DevOps after you write, or resubmit the job to retry.',
    chip: 'No links',
    unit: ['run', 'runs'],
  },
  items_lost: {
    title: 'Items restored after a processing step',
    group: 'review',
    asks: 'missing',
    short: 'A processing step dropped items that came straight from your document.',
    means: 'The listed items were put back automatically. A bug may be behind it.',
    todo: 'Check the listed items, and report the job if this appears again.',
    chip: 'Restored',
    unit: ['item', 'items'],
  },
  lines_beside_requirements: {
    title: 'Lines not attached to a requirement',
    group: 'info',
    asks: 'tell',
    short: 'List or reference lines stand directly under a requirement, but are not part of it.',
    means: 'They were kept as section text or left out, so the requirement may be missing part of its text or its references.',
    todo: 'Nothing to decide. If a requirement is missing a line, add it in that item\'s Details.',
    chip: 'Loose lines',
    unit: ['line', 'lines'],
  },
  requirements_not_items: {
    title: 'Numbered requirements with no item',
    group: 'info',
    asks: 'missing',
    short: 'The document numbers these requirements with its own code, but no Requirement item holds them.',
    means: 'Their text is inside another item or was not read, so they would not be written as items of their own.',
    todo: 'Nothing to decide. If one of these codes should be an item of its own, read the file again.',
    chip: 'Not an item',
    unit: ['requirement', 'requirements'],
  },
  requirement_holds_others: {
    title: 'Item holds other requirements',
    group: 'fix',
    asks: 'decide',
    short: 'These Requirement items hold other requirements the document numbers with its own code.',
    means: 'Each of those requirements would be written inside another item, not as an item of its own.',
    todo: 'Compare each item with the document. Split out the requirements it holds, or leave the item out of the write.',
    chip: 'Holds others',
    unit: ['item', 'items'],
  },
  item_crosses_heading: {
    title: 'Item runs past a heading',
    group: 'fix',
    asks: 'decide',
    short: 'These items run on past a heading of the document that is not their own.',
    means: 'The text after that heading belongs to its own item, but would be written inside this one.',
    todo: 'Compare each item with the document, and move the text after the heading to its own item before you write.',
    chip: 'Past a heading',
    unit: ['item', 'items'],
  },
  text_unaccounted: {
    title: 'Document text in no item',
    group: 'info',
    asks: 'tell',
    short: 'Some paragraphs of the document are in no item and were not reported as left out.',
    means: 'Their text would not be written to Azure DevOps.',
    todo: 'Nothing to decide. If a requirement is among this text, read the file again.',
    chip: 'Not written',
    unit: ['paragraph', 'paragraphs'],
  },
  obligation_unaccounted: {
    title: 'Possible missed requirement',
    // Information only, like every finding that names no item (owner, 2026-12-28): there is nothing to decide.
    group: 'info',
    asks: 'missing',
    short: 'A paragraph that states an obligation is in no item.',
    means: 'If it is a requirement, it would not be written to Azure DevOps.',
    todo: 'Nothing to decide. If it is a requirement, read the file again or add the item.',
    chip: 'Obligation not written',
    unit: ['paragraph', 'paragraphs'],
  },
  oversized_requirement: {
    title: 'Requirement much longer than the others',
    group: 'review',
    asks: 'change',
    short: "These Requirement items are much longer than the document's other requirements and state several obligations.",
    means: 'Each may hold more than one requirement.',
    todo: 'Check each one against the document. Split it if it holds several requirements.',
    chip: 'Very long',
    unit: ['item', 'items'],
  },
  trace_links_partial: {
    title: 'Trace links missing for some items',
    group: 'review',
    asks: 'tell',
    short: 'Link inference failed for part of the document.',
    means: 'The listed items have no suggested trace links. All other items were processed normally.',
    todo: 'Add the missing links in Azure DevOps after you write.',
    chip: 'Links missing',
    unit: ['group', 'groups'],
  },
  ado_verification_failed: {
    title: 'Could not verify Azure DevOps items',
    group: 'info',
    asks: 'tell',
    short: 'A check that matched items still exist in Azure DevOps failed.',
    means: 'The matched items are shown unverified instead of blocked.',
    todo: 'Nothing required. Check the item in Azure DevOps if it matters.',
    chip: 'Unverified',
    unit: ['batch', 'batches'],
  },
  dedup_check_failed: {
    title: 'Duplicate check did not run',
    group: 'review',
    asks: 'missing',
    short: 'Some items could not be compared with the items already in Azure DevOps.',
    means: 'Those items are proposed as new without being checked, so one of them may already exist in Azure DevOps.',
    todo: 'Search Azure DevOps for the affected items before you write, or resubmit the job later.',
    chip: 'Not checked',
    unit: ['check', 'checks'],
  },
  figure_caption_failed: {
    title: 'Figures without a description',
    group: 'review',
    asks: 'tell',
    short: 'The vision model could not describe some figures.',
    means: 'These figures have no caption, so items that rely on them were written without that detail.',
    todo: 'Open the figures in the source document and add what matters to the affected items, or resubmit the job.',
    chip: 'No caption',
    unit: ['figure', 'figures'],
  },
  primer_unavailable: {
    title: 'Document overview unavailable',
    group: 'info',
    asks: 'tell',
    short: 'The whole-document overview could not be generated.',
    means: 'The analysis ran without that orientation hint, so figure descriptions and how items are grouped may differ from a run that had it. The text of the items is unchanged.',
    todo: 'Resubmit later for a run with the overview (after a timeout the same document is skipped for an hour), or ask your administrator if it happens on every job.',
    chip: 'No overview',
    unit: ['job', 'jobs'],
  },
  reparented_to_feature: {
    title: 'Re-parented under a Feature',
    group: 'info',
    asks: 'tell',
    short: 'Moved to keep Epic → Feature → Requirement valid. Text unchanged.',
    means: 'Only the structure changed. No text was edited.',
    todo: 'Nothing required. Open them in the tree if you want to check the new parent.',
    chip: 'Moved',
    unit: ['item', 'items'],
  },
  group_reparented: {
    title: 'Table group re-parented',
    group: 'info',
    asks: 'tell',
    short: "Moved to match the table's own ID hierarchy.",
    means: 'Only the structure changed.',
    todo: 'Nothing required.',
    chip: 'Moved',
    unit: ['item', 'items'],
  },
  bridge_feature_synthesized: {
    title: 'Grouping Feature inserted',
    group: 'info',
    asks: 'tell',
    short: 'Sections with requirements and no Feature above them got a grouping Feature.',
    means: 'The new Feature carries no requirement text of its own.',
    todo: 'Nothing required. Rename it if you want a clearer title.',
    chip: 'Inserted',
    unit: ['item', 'items'],
  },
  roots_regrouped: {
    title: 'Sections grouped by topic',
    group: 'info',
    asks: 'tell',
    short: 'No single top heading or cover title was found, so root sections were grouped by topic.',
    means: 'The group items are new: their titles and descriptions were written from the sections they hold. The sections themselves are unchanged.',
    todo: 'Nothing required.',
    chip: 'Regrouped',
    unit: ['item', 'items'],
  },
  catchall_epic_wrap: {
    title: 'Wrapped under a catch-all Epic',
    group: 'info',
    asks: 'tell',
    short: 'Root Features with no Epic were wrapped under a new Epic.',
    means: 'Every Feature now traces to an Epic.',
    todo: 'Nothing required. Rename the Epic if you want a clearer title.',
    chip: 'Wrapped',
    unit: ['item', 'items'],
  },
  parent_chosen: {
    title: 'Placed by AI',
    group: 'info',
    asks: 'tell',
    short: 'Items left without a parent when the tree was built were placed by AI under the item they belong to.',
    means: 'Each item moved, with its children. The warning says where each one went and why.',
    todo: 'Check each place. Move an item in its dialog if it belongs elsewhere.',
    chip: 'Placed',
    unit: ['item', 'items'],
  },
  no_model_title: {
    title: 'Title derived from description',
    group: 'info',
    asks: 'tell',
    short: "The model didn't return a title, so one was taken from the description.",
    means: 'The title changed. The description is the model output.',
    todo: 'Nothing required.',
    chip: 'Derived title',
    unit: ['item', 'items'],
  },
  survey_title_distilled: {
    title: 'Title replaced automatically',
    group: 'info',
    asks: 'tell',
    short: 'Generic titles were replaced with one distilled from the description.',
    means: 'The title changed. The description is unchanged.',
    todo: 'Nothing required.',
    chip: 'New title',
    unit: ['item', 'items'],
  },
  front_matter_folded: {
    title: 'Front matter folded automatically',
    group: 'info',
    asks: 'tell',
    short: 'Content before the first heading was folded into a front-matter item.',
    means: 'Nothing was dropped.',
    todo: 'Nothing required.',
    chip: 'Folded',
    unit: ['block', 'blocks'],
  },
  front_matter_left_out: {
    title: 'Left out of the items',
    group: 'info',
    asks: 'tell',
    short: 'Front matter (cover, notices, revision history, contents), back matter, and sections with nothing to plan ("None.", "Reserved") were not made into items.',
    means: 'They are not requirements. Each part is listed with its pages.',
    todo: 'Check the list. If a part holds requirements, tell us the file shape.',
    chip: 'Left out',
    unit: ['block', 'blocks'],
  },
  informational_section_folded: {
    title: 'Descriptive sections kept as context',
    group: 'info',
    asks: 'tell',
    short: 'Sections such as Scope or Purpose describe the document and state no requirement, so their text is kept in the parent item.',
    means: 'They are not made Requirements, and no requirement is written from them.',
    todo: 'Check the list. If one of them does state a requirement, edit the parent item.',
    chip: 'Kept as context',
    unit: ['section', 'sections'],
  },
  heading_id_offset_mismatch: {
    title: 'Heading ID offset mismatch',
    group: 'info',
    asks: 'tell',
    short: "Some headings' IDs didn't match the document's dominant level offset.",
    means: 'Those headings were handled by the model path instead of deterministic detection.',
    todo: 'Nothing required.',
    chip: 'Offset mismatch',
    unit: ['heading', 'headings'],
  },
};

function humanizeKind(kind: string): string {
  return kind.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function groupFromSeverity(severity: WarningSeverity | undefined): WarningGroup {
  // An unlisted kind we can't read gets the conservative default: auto-fixed
  // is by definition resolved; anything else might need a human.
  return severity === 'auto_fixed' ? 'info' : 'review';
}

// The sentence shown for one record. The record's own text (`raw`) is the pipeline's, kept as it is because "mark handled" matches on it; for the
// missing Customer ID record the pipeline's sentence is written for engineers, so the panel says the same thing in plain words, from the items
// the record names. A record that names none, and every other kind, shows its own text.
// One line per overridden entry of a kb_conflicts_with_organisation record: what differs, yours, and the organisation's that was used.
// Empty for any other record, or one with no readable details.
export function kbConflictLines(record: WarningRecord): string[] {
  if (record.kind !== 'kb_conflicts_with_organisation' || !Array.isArray(record.detail?.conflicts)) return [];
  return (record.detail.conflicts as Partial<KbConflict>[])
    .filter((c): c is KbConflict => typeof c?.name === 'string' && typeof c?.kind === 'string')
    .map((c) =>
      c.kind === 'document'
        ? `${conflictEntry(c)}: the organisation's copy was used, not yours`
        : `${conflictEntry(c)}: the organisation's “${conflictOrganisation(c)}” was used, not yours (“${conflictYours(c)}”)`,
    );
}

export function warningRecordText(record: WarningRecord): string {
  if (record.kind === 'kb_conflicts_with_organisation') {
    // Each overridden entry, so the job says what the organisation's replaced (owner decision 2026-12-15). One string for the downloaded
    // report; the panel shows the same lines as a list (kbConflictLines).
    const lines = kbConflictLines(record);
    return lines.length > 0 ? `${record.raw} ${lines.join('; ')}.` : record.raw;
  }
  if (record.kind === 'missing_source_reference' && record.nodeIds.length > 0) {
    const count = record.nodeIds.length;
    return `${count.toLocaleString()} ${count === 1 ? 'requirement has' : 'requirements have'} no Customer ID. None was invented.`;
  }
  return record.raw;
}

export function kindMeta(kind: string, severity?: WarningSeverity): KindMeta {
  const known = KIND_META[kind];
  if (known) return known;
  return {
    title: humanizeKind(kind),
    group: groupFromSeverity(severity),
    asks: 'tell',
    short: 'See the details for this notice.',
    means: 'See the details below.',
    todo: 'Check the affected items in the tree, if any are listed.',
    chip: 'Notice',
    unit: ['notice', 'notices'],
  };
}

export function warningGroup(warning: Pick<WarningRecord, 'kind' | 'severity'>): WarningGroup {
  const group = kindMeta(warning.kind, warning.severity).group;
  // Already resolved by the pipeline: nothing left for the reviewer to do, whatever the kind's usual group.
  return warning.severity === 'auto_fixed' && group !== 'info' ? 'info' : group;
}

// A warning is actionable when it needs the reviewer to do something. Info
// warnings never count toward the "needs your attention" banner.
export function isActionableWarning(warning: Pick<WarningRecord, 'kind' | 'severity'>): boolean {
  return warningGroup(warning) !== 'info';
}

export interface WarningKindGroup {
  kind: string;
  group: WarningGroup;
  meta: KindMeta;
  records: WarningRecord[];
  // Unique affected item ids across every record of this kind, in first-seen order.
  nodeIds: string[];
  severities: WarningSeverity[];
}

// One entry per kind, ordered by group (fix, review, info) then first-seen.
// A kind is one row in the panel however many records ingestion emitted.
export function buildKindGroups(warnings: WarningRecord[]): WarningKindGroup[] {
  const byKind = new Map<string, WarningKindGroup>();
  const seenNodeIds = new Map<string, Set<string>>();
  for (const warning of warnings) {
    let entry = byKind.get(warning.kind);
    if (!entry) {
      const meta = kindMeta(warning.kind, warning.severity);
      entry = { kind: warning.kind, group: warningGroup(warning), meta, records: [], nodeIds: [], severities: [] };
      byKind.set(warning.kind, entry);
      seenNodeIds.set(warning.kind, new Set());
    }
    entry.records.push(warning);
    // The kind's row takes its most actionable record's group (fix before review before info).
    const recordGroup = warningGroup(warning);
    if (GROUP_ORDER.indexOf(recordGroup) < GROUP_ORDER.indexOf(entry.group)) entry.group = recordGroup;
    if (!entry.severities.includes(warning.severity)) entry.severities.push(warning.severity);
    const seen = seenNodeIds.get(warning.kind)!;
    for (const nodeId of warning.nodeIds) {
      if (!seen.has(nodeId)) {
        seen.add(nodeId);
        entry.nodeIds.push(nodeId);
      }
    }
  }
  const all = [...byKind.values()];
  return GROUP_ORDER.flatMap((group) => all.filter((entry) => entry.group === group));
}

export function kindGroupCount(entry: WarningKindGroup): { count: number; label: string } {
  const [singular, plural] = entry.nodeIds.length > 0 ? ['item', 'items'] : entry.meta.unit;
  // A knowledge-base conflict record carries every overridden entry: count the entries, not the one record.
  const conflictEntries = entry.records.reduce((sum, record) => sum + kbConflictLines(record).length, 0);
  const count = entry.nodeIds.length > 0 ? entry.nodeIds.length : conflictEntries > 0 ? conflictEntries : entry.records.length;
  return { count, label: count === 1 ? singular : plural };
}

// Progress through a kind's review. Only fix/review kinds are trackable --
// an info kind asks nothing of the reviewer, so there is nothing to finish.
// A kind with affected items is complete when every one is marked reviewed;
// a kind without items (e.g. zero_nodes, dropped_blocks) tracks its own
// records via `acknowledged`. Acknowledging every record also completes an
// items kind, but only where acknowledgement may clear it
// (`acknowledgementClears`): never a per-item Fix kind (DESIGN.md §11.3.6),
// even when its records carry `acknowledged` from before the write gate.
export interface KindProgress {
  trackable: boolean;
  reviewed: number;
  total: number;
  complete: boolean;
  // Every record carries `acknowledged` (so an Undo can be offered).
  allAcknowledged: boolean;
}

// Whether acknowledging a kind's records may clear it. A Fix kind with affected items is cleared only by item decisions, unless it is
// `kind_counted` (the value is missing from the source, so one counted acknowledgement is allowed); an item-less kind is decided notice
// by notice; Review kinds may be accepted. The queue, the write gate and the warning rows all read this one answer.
export function acknowledgementClears(entry: WarningKindGroup): boolean {
  if (entry.group !== 'fix' || entry.nodeIds.length === 0) return true;
  return entry.meta.ackPolicy === 'kind_counted' || entry.meta.ackPolicy === 'acknowledge';
}

// `leftOutIds`: items left out of the write (excluded, themselves or through a parent). Only an `acknowledge` kind reads it: there a finding
// is decided by its acknowledgement or by one of its items being left out, never by the reviewed mark in `reviewedIds`.
export function kindProgress(entry: WarningKindGroup, reviewedIds?: ReadonlySet<string>, leftOutIds?: ReadonlySet<string>): KindProgress {
  const allAcknowledged = entry.records.length > 0 && entry.records.every((record) => record.acknowledged === true);
  if (entry.group === 'info') {
    return { trackable: false, reviewed: 0, total: 0, complete: false, allAcknowledged };
  }
  if (entry.meta.ackPolicy === 'acknowledge') {
    const decided = entry.records.filter(
      (record) => record.acknowledged === true || (record.nodeIds ?? []).some((nodeId) => leftOutIds?.has(nodeId)),
    ).length;
    return { trackable: true, reviewed: decided, total: entry.records.length, complete: decided === entry.records.length, allAcknowledged };
  }
  if (entry.nodeIds.length > 0) {
    const reviewed = reviewedIds ? entry.nodeIds.filter((nodeId) => reviewedIds.has(nodeId)).length : 0;
    const acknowledgedAway = allAcknowledged && acknowledgementClears(entry);
    return { trackable: true, reviewed, total: entry.nodeIds.length, complete: reviewed === entry.nodeIds.length || acknowledgedAway, allAcknowledged };
  }
  const reviewed = entry.records.filter((record) => record.acknowledged === true).length;
  return { trackable: true, reviewed, total: entry.records.length, complete: reviewed === entry.records.length, allAcknowledged };
}

// What a tree row's reason chip can say: the warning's own group, or that
// the reviewer already marked this item.
export type ReasonTone = WarningGroup | 'done';

// Enhancement failures that can be retried for just their affected items.
// One batch group per pass, since the server retries one pass at a time.
// `parent_summary` is retryable too: the server writes each parent's summary
// from the descendants in the job's own tree.
// The two With AI review suggestion passes come back as the item's pending suggestion, never as new text (owner, 2026-12-23).
export type RetryablePass = 'title_tag' | 'synthesis' | 'parent_summary' | 'summary_suggestions' | 'wording_suggestions';
const RETRYABLE_PASSES: readonly RetryablePass[] = ['title_tag', 'synthesis', 'parent_summary', 'summary_suggestions', 'wording_suggestions'];

// Items per retry request. One LLM call each, so a Stop takes effect within a
// short wait; parent_summary requests are smaller because every item carries
// all of its descendants' text (the server caps them at 25).
export const RETRY_ENHANCEMENT_BATCH_SIZE: Record<RetryablePass, number> = {
  title_tag: 50,
  synthesis: 50,
  parent_summary: 25,
  summary_suggestions: 25,
  wording_suggestions: 50,
};

export function retryableEnhancementBatches(entry: WarningKindGroup): { pass: RetryablePass; localIds: string[] }[] {
  if (entry.kind !== 'enhancement_call_failed' && entry.kind !== 'enhancement_response_incomplete') return [];
  // A Set beside each list keeps the dedupe linear (first-seen order is the list's own), however many records name the same items.
  const byPass = new Map<RetryablePass, { ids: string[]; seen: Set<string> }>();
  for (const record of entry.records) {
    const pass = record.detail?.pass as RetryablePass | undefined;
    if (!pass || !RETRYABLE_PASSES.includes(pass)) continue;
    const bucket = byPass.get(pass) ?? { ids: [], seen: new Set<string>() };
    for (const nodeId of record.nodeIds) {
      if (bucket.seen.has(nodeId)) continue;
      bucket.seen.add(nodeId);
      bucket.ids.push(nodeId);
    }
    byPass.set(pass, bucket);
  }
  return [...byPass].filter(([, { ids }]) => ids.length > 0).map(([pass, { ids }]) => ({ pass, localIds: ids }));
}
