// Which Azure DevOps field a value goes into, verified against the project's real fields, and how a value is put into it.
import type { McpClient } from './mcp.client';
import { REQUIREMENT_TAG_PRIORITY, REQUIREMENT_TAG_TO_ADO_VALUE } from '../../config/requirement-type-fields';

type DetailedField = { referenceName: string; allowedValues: string[]; alwaysRequired: boolean };
/** One Write's (or one check's) memo of the fields of each work item type, so each type is asked for once. */
export type FieldsByType = Map<string, Promise<DetailedField[]>>;

export class AdoFieldResolver {
  constructor(
    private readonly mcpClient: McpClient,
    private readonly customerIdFieldCandidates: string[],
    private readonly seCoverageRefFieldCandidates: string[],
    private readonly requirementTypeFieldCandidates: string[],
    private readonly disciplineFieldCandidates: string[],
  ) {}

  // Per-confirm()-call memo of ado_discover_fields_detailed, keyed by the
  // REAL work-item type name -- introduced so customerIdField,
  // sourceRefField, and (Phase 4) the classification field resolver
  // all share ONE ADO round-trip per work-item type instead of one each.
  // Field, not local variable: confirm()'s create phase resolves multiple
  // types concurrently (mapWithConcurrency below), so this must survive
  // across those calls within a single confirm() invocation, not be
  // recreated per call. Cleared implicitly per confirm() invocation since
  // JobsService itself is request-scoped-by-convention here (a fresh
  // Map per call would also work, but every resolver already threads
  // `credential` through per-call, so a per-call Map is simpler to reason
  // about than a field that must remember to reset) -- see confirm()'s own
  // instantiation of this Map at the top of its create phase.
  async fieldsFor(
    fieldsByType: FieldsByType,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]> {
    let pending = fieldsByType.get(workItemType);
    if (!pending) {
      pending = this.mcpClient.discoverFieldsDetailed(workItemType, project, credential);
      fieldsByType.set(workItemType, pending);
    }
    return pending;
  }

  // docs/architecture.md's "Customer ID Field Resolution": verified at
  // runtime against ado_discover_fields_detailed, never hardcoded to
  // System.CustomerId (System.* is ADO's reserved built-in namespace, not
  // custom fields). Candidate priority list is configurable
  // (CUSTOMER_ID_FIELD_CANDIDATES), defaulting to DocGen's real-world
  // discovered naming conventions; each candidate is verified present
  // before use rather than trusted blind. If none match on this work-item
  // type, customerIdField itself leaves it off (traceability
  // metadata, not a required field) -- and, since the drop-don't-tag fix,
  // that's the end of it: no System.Tags fallback stamps it anywhere else.
  async customerIdField(
    fieldsByType: FieldsByType,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<string | null> {
    const availableFields = (await this.fieldsFor(fieldsByType, workItemType, project, credential)).map((f) => f.referenceName);
    return this.customerIdFieldCandidates.find((candidate) => availableFields.includes(candidate)) ?? null;
  }

  // Same runtime-verified resolution pattern as customerIdField, for the
  // same reason: there is no persistent, addressable URL for an uploaded source
  // document in this system (no object storage / MinIO exists here), so an ADO
  // Hyperlink relation would point at a URL that doesn't resolve to anything.
  // Appending the reference into System.Description was also rejected -- that
  // would violate BASELINE's verbatim-fidelity contract (the description must
  // be exactly the source text, nothing appended). A dedicated field, set only
  // when the real org actually exposes one, is the only mechanism that is both
  // real and non-destructive. Left off (not a hard failure, and -- since the
  // drop-don't-tag fix -- not a System.Tags fallback either) when no candidate
  // field exists on that work-item type, exactly like Customer ID.
  async sourceRefField(
    fieldsByType: FieldsByType,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<string | null> {
    const candidates = ['Custom.SourceReference', 'Custom.SourceDocument', 'Custom.TraceabilityRef'];
    const availableFields = (await this.fieldsFor(fieldsByType, workItemType, project, credential)).map((f) => f.referenceName);
    return candidates.find((candidate) => availableFields.includes(candidate)) ?? null;
  }

  // Same runtime-verified resolution pattern as customerIdField/
  // sourceRefField. Candidate list is empty by default (see
  // se-coverage-ref-fields.ts's own doc comment), so this resolves to null
  // on every org until SE_COVERAGE_REF_FIELD_CANDIDATES is explicitly
  // configured -- seCoverageRef stays reviewer-editable in the diff, just
  // never reaches ADO until then. No System.Tags fallback, ever, for this
  // field -- same "drop, don't tag" rule as Customer ID/source ref.
  async seCoverageRefField(
    fieldsByType: FieldsByType,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<string | null> {
    const availableFields = (await this.fieldsFor(fieldsByType, workItemType, project, credential)).map((f) => f.referenceName);
    return this.seCoverageRefFieldCandidates.find((candidate) => availableFields.includes(candidate)) ?? null;
  }

  // Same runtime-verified resolution pattern as customerIdField, but
  // ALSO needs the field's real allowedValues (not just its name) -- this is
  // exactly what ado_discover_fields_detailed (Phase 1) exists for. Unlike
  // Customer ID / source ref, resolving no candidate field here is not the
  // end of the story on its own: resolveClassificationValue below still has
  // to decide, per-Requirement, whether any of its tags actually map to one
  // of the field's real values.
  async requirementTypeField(
    fieldsByType: FieldsByType,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ referenceName: string; allowedValues: string[] } | null> {
    const fields = await this.fieldsFor(fieldsByType, workItemType, project, credential);
    for (const candidate of this.requirementTypeFieldCandidates) {
      const match = fields.find((f) => f.referenceName === candidate);
      if (match) {
        return { referenceName: match.referenceName, allowedValues: match.allowedValues };
      }
    }
    return null;
  }

  async disciplineField(
    fieldsByType: FieldsByType,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ referenceName: string; allowedValues: string[] } | null> {
    const fields = await this.fieldsFor(fieldsByType, workItemType, project, credential);
    for (const candidate of this.disciplineFieldCandidates) {
      const match = fields.find((f) => f.referenceName === candidate);
      if (match) {
        return { referenceName: match.referenceName, allowedValues: match.allowedValues };
      }
    }
    return null;
  }
}

// Collapses a Requirement's classification tags (WorkItemNode.tags, up to
// 11 possible values) into the single value ADO's picklist-constrained
// field can actually hold. Matched case/whitespace-insensitively against
// the field's REAL allowedValues (never assumed present verbatim, even
// for a value this codebase's own REQUIREMENT_TAG_TO_ADO_VALUE table
// expects to exist) -- an org on a legacy api-version that doesn't honor
// $expand=allowedValues (Phase 1) simply resolves an empty allowedValues
// list, which correctly makes every tag "unmappable" there rather than
// risking an unvalidated write.
//
// REQUIREMENT_TAG_PRIORITY decides the winner when more than one of the
// Requirement's tags maps to a real value (product-owner-confirmed,
// safety-first order). Returns null when NONE of the Requirement's tags
// map to anything the org's field actually allows -- the caller (below)
// is responsible for warning in that case, not this pure function.
export function resolveClassificationValue(tags: string[], allowedValues: string[]): string | null {
  const normalizedAllowed = new Map(allowedValues.map((value) => [value.toLowerCase().trim(), value]));
  for (const tag of REQUIREMENT_TAG_PRIORITY) {
    if (!tags.includes(tag)) continue;
    const mapped = REQUIREMENT_TAG_TO_ADO_VALUE[tag];
    const real = mapped ? normalizedAllowed.get(mapped.toLowerCase()) : undefined;
    if (real !== undefined) {
      return real;
    }
  }
  return null;
}

// A Requirement Type the file itself states, as one of the field's real allowed values (compared case/whitespace-insensitively, written
// in the picklist's own spelling); null when the picklist has no such value.
export function resolveStatedValue(stated: string, allowedValues: string[]): string | null {
  const wanted = stated.toLowerCase().trim().replace(/\s+/g, ' ');
  return allowedValues.find((value) => value.toLowerCase().trim().replace(/\s+/g, ' ') === wanted) ?? null;
}

// The tags the file states for an item, as ADO's System.Tags value: trimmed, without the separators ADO would split a tag on, without
// duplicates (ADO compares tags case-insensitively), joined with "; ". Empty when nothing is left.
export function systemTagsValue(fileTags: string[]): string {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of fileTags) {
    const tag = raw.replace(/[;,]/g, ' ').replace(/\s+/g, ' ').trim();
    if (tag && !seen.has(tag.toLowerCase())) {
      seen.add(tag.toLowerCase());
      tags.push(tag);
    }
  }
  return tags.join('; ');
}

export function formatSourceRef(sourceRef: {
  documentPath: string;
  startOffset: number;
  endOffset: number;
  page: number | null;
}): string {
  const range = `${sourceRef.startOffset}-${sourceRef.endOffset}`;
  return sourceRef.page !== null
    ? `${sourceRef.documentPath}#page=${sourceRef.page}&offset=${range}`
    : `${sourceRef.documentPath}#offset=${range}`;
}
