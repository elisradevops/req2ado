/**
 * Finding the customer's requirement a row names (owner decision 2026-12-17).
 *
 * A follow-up document's row names a customer code ("SHAPE-023"); the customer's requirement is already in Azure DevOps with that code in
 * its Customer ID field, usually among other characters ("SHAPE-023#"). This looks each distinct code up in the whole project, never one
 * area path (the customer's items live elsewhere), and answers one of four things per code:
 *
 *   resolved       exactly one item carries the code
 *   needs_choice   several do: the reviewer chooses which to link, so each candidate says what tells it apart
 *   not_found      none does
 *   failed         the question could not be asked (never thrown: one code failing must not fail the job)
 *
 * A value carries a code only when the document's own pattern finds exactly that code in it ("SHAPE-0231" is another code, never
 * "SHAPE-023" cut short). The pattern is the one ingestion built from the learned shape; the shared test vectors hold both readers to the same answers.
 */
import type { TraceLink } from '../writeback/dry-run.service';

export interface CustomerCandidate {
  adoId: number;
  type: string;
  title: string;
  areaPath: string;
  parentId: number | null;
  // The field's value as Azure DevOps holds it ("SHAPE-023#"), so the reviewer sees what matched.
  customerId: string;
}

export type CustomerLookup =
  | { status: 'resolved'; candidates: [CustomerCandidate] }
  | { status: 'needs_choice'; candidates: CustomerCandidate[] }
  | { status: 'not_found' }
  | { status: 'failed' };

interface WorkItemRecord {
  id: number;
  type: string;
  fields: Record<string, string>;
  parentId: number | null;
}

/** The distinct codes `pattern` finds in `value`, in order of appearance. */
export function codesIn(value: string, pattern: string): string[] {
  const found: string[] = [];
  for (const match of (value ?? '').matchAll(new RegExp(pattern, 'g'))) {
    if (!found.includes(match[0])) found.push(match[0]);
  }
  return found;
}

const DEFAULT_CONCURRENCY = 8;
const ITEM_BATCH = 200;

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function lookupCustomerCodes(input: {
  codes: string[];
  pattern: string;
  customerIdField: string;
  project: string;
  allowedTypes?: string[];
  queryIds: (fieldMatch: Record<string, string>) => Promise<number[]>;
  getItems: (ids: number[]) => Promise<WorkItemRecord[]>;
  concurrency?: number;
}): Promise<Map<string, CustomerLookup>> {
  const { pattern, customerIdField, project, allowedTypes, queryIds, getItems } = input;
  const codes = [...new Set(input.codes)];
  const idsByCode = new Map<string, number[] | null>();
  await mapWithConcurrency(codes, input.concurrency ?? DEFAULT_CONCURRENCY, async (code) => {
    try {
      // The project and the field only: no area path, because the customer's requirements are not under the job's. "~" asks for the code anywhere in the value.
      idsByCode.set(code, await queryIds({ 'System.TeamProject': project, [`${customerIdField}~`]: code }));
    } catch {
      idsByCode.set(code, null);
    }
  });

  // Each item is fetched once, however many codes it came up for.
  const wanted = [...new Set([...idsByCode.values()].flatMap((ids) => ids ?? []))];
  const records = new Map<number, WorkItemRecord>();
  let fetchFailed = false;
  for (let i = 0; i < wanted.length; i += ITEM_BATCH) {
    try {
      for (const record of await getItems(wanted.slice(i, i + ITEM_BATCH))) records.set(record.id, record);
    } catch {
      fetchFailed = true;
    }
  }

  const result = new Map<string, CustomerLookup>();
  for (const code of codes) {
    const ids = idsByCode.get(code);
    if (ids === null || ids === undefined) {
      result.set(code, { status: 'failed' });
      continue;
    }
    if (ids.length === 0) {
      result.set(code, { status: 'not_found' });
      continue;
    }
    if (fetchFailed && ids.some((id) => !records.has(id))) {
      result.set(code, { status: 'failed' });
      continue;
    }
    const candidates: CustomerCandidate[] = [];
    for (const id of ids) {
      const record = records.get(id);
      if (!record) continue;
      if (allowedTypes && !allowedTypes.includes(record.type)) continue;
      const value = record.fields[customerIdField] ?? '';
      if (!codesIn(value, pattern).includes(code)) continue;
      candidates.push({
        adoId: record.id,
        type: record.type,
        title: record.fields['System.Title'] ?? '',
        areaPath: record.fields['System.AreaPath'] ?? '',
        parentId: record.parentId,
        customerId: value,
      });
    }
    if (candidates.length === 0) result.set(code, { status: 'not_found' });
    else if (candidates.length === 1) result.set(code, { status: 'resolved', candidates: [candidates[0]] });
    else result.set(code, { status: 'needs_choice', candidates });
  }
  return result;
}

/** One Affects link per customer code each row names, as its lookup ended. A row names no code, or a code never looked up: no link. */
export function customerTraceLinks(input: {
  nodes: { local_id: string; customer_codes?: string[] | null }[];
  lookups: Map<string, CustomerLookup>;
  affects: { referenceName: string; displayName: string };
}): TraceLink[] {
  const links: TraceLink[] = [];
  for (const node of input.nodes) {
    for (const code of node.customer_codes ?? []) {
      const lookup = input.lookups.get(code);
      if (!lookup) continue;
      const base = {
        origin: 'customer_code' as const,
        sourceLocalId: node.local_id,
        referenceName: input.affects.referenceName,
        displayName: input.affects.displayName,
        targetKind: 'crossJob' as const,
        targetCustomerId: code,
      };
      if (lookup.status === 'resolved') links.push({ ...base, resolvedAdoId: lookup.candidates[0].adoId, resolutionStatus: 'resolved' });
      else if (lookup.status === 'needs_choice') links.push({ ...base, resolutionStatus: 'needs_choice', candidates: lookup.candidates });
      else links.push({ ...base, resolutionStatus: 'unresolved', lookup: lookup.status });
    }
  }
  return links;
}

/** Names the Customer ID field on the items that already exist, so a fill the reviewer opts in for knows where to write. */
export function stampCustomerIdField<T extends { action: string }>(diff: T[], field: string): (T & { customerIdField?: string })[] {
  return diff.map((entry) => (entry.action === 'reuse' || entry.action === 'dedup_skip' ? { ...entry, customerIdField: field } : entry));
}

/** The diff with each customer link on the item it belongs to. The same array when there is nothing to add. */
export function attachCustomerLinks<T extends { localId: string; traceLinks?: TraceLink[] }>(diff: T[], links: TraceLink[]): T[] {
  if (links.length === 0) return diff;
  const byItem = new Map<string, TraceLink[]>();
  for (const link of links) {
    const carrier = link.carrierLocalId ?? link.sourceLocalId;
    byItem.set(carrier, [...(byItem.get(carrier) ?? []), link]);
  }
  return diff.map((entry) => {
    const added = byItem.get(entry.localId);
    if (!added) return entry;
    // The Affects link says what the row's own Related link (drawn by the trace pass from the same code in its text) only hinted at: the row keeps
    // the one link, not both. A link to anything else stays.
    const codes = new Set(added.filter((l) => l.origin === 'customer_code' && l.targetCustomerId).map((l) => l.targetCustomerId));
    const kept = (entry.traceLinks ?? []).filter((l) => l.origin !== undefined || l.targetKind !== 'crossJob' || !l.targetCustomerId || !codes.has(l.targetCustomerId));
    return { ...entry, traceLinks: [...kept, ...added] };
  });
}

export interface CustomerLinkWarning {
  kind: 'customer_code_not_found' | 'customer_lookup_failed' | 'customer_code_missing';
  severity: 'needs_review' | 'info';
  nodeIds: string[];
  detail: Record<string, unknown>;
  raw: string;
}

const countOf = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/**
 * What the reviewer is told about the rows' customer codes beyond each row's own mark (owner decision 2026-12-17): the rows naming a code no item in
 * Azure DevOps carries and the rows whose lookup could not be made (review: they are created without that link), and the rows that name no code
 * (info). A code several items carry is the reviewer's choice on the row, and a row the rule does not read (`customer_codes` null) says nothing.
 */
export function customerLinkWarnings(input: { nodes: { local_id: string; customer_codes?: string[] | null }[]; lookups: Map<string, CustomerLookup> }): CustomerLinkWarning[] {
  const notFound = new Set<string>();
  const notFoundCodes = new Set<string>();
  const failed = new Set<string>();
  const missing: string[] = [];
  for (const node of input.nodes) {
    if (node.customer_codes == null) continue;
    if (node.customer_codes.length === 0) {
      missing.push(node.local_id);
      continue;
    }
    for (const code of node.customer_codes) {
      const status = input.lookups.get(code)?.status;
      if (status === 'not_found') {
        notFound.add(node.local_id);
        notFoundCodes.add(code);
      } else if (status === 'failed') failed.add(node.local_id);
    }
  }
  const warnings: CustomerLinkWarning[] = [];
  if (notFound.size > 0) {
    warnings.push({
      kind: 'customer_code_not_found',
      severity: 'needs_review',
      nodeIds: [...notFound],
      detail: { codes: [...notFoundCodes] },
      raw: `${countOf(notFound.size, 'requirement names', 'requirements name')} a customer code that no item in Azure DevOps carries: ${[...notFoundCodes].join(', ')}. ${notFound.size === 1 ? 'It is' : 'They are'} created without that link.`,
    });
  }
  if (failed.size > 0) {
    warnings.push({
      kind: 'customer_lookup_failed',
      severity: 'needs_review',
      nodeIds: [...failed],
      detail: {},
      raw: `The customer requirement could not be looked up in Azure DevOps for ${countOf(failed.size, 'requirement', 'requirements')}. ${failed.size === 1 ? 'It is' : 'They are'} created without that link.`,
    });
  }
  if (missing.length > 0) {
    warnings.push({
      kind: 'customer_code_missing',
      severity: 'info',
      nodeIds: missing,
      detail: {},
      raw: `${countOf(missing.length, 'requirement has', 'requirements have')} no customer code and ${missing.length === 1 ? 'is' : 'are'} created without a link.`,
    });
  }
  return warnings;
}

/**
 * A row's text is naturally close to the customer requirement it derives from ("The housing shall be red" sits inside "Triangle properties"), so the
 * duplicate check can match a row to the very item it Affects. That is not a duplicate: the row is created, with the link (owner decision 2026-12-17).
 * Only a skip proposed by similarity or exact text is released, and only when what it matched is that item (or one of the candidates still to choose
 * between); a match by the row's own Customer ID is a different fact and stays.
 */
export function releaseDuplicatesOfOwnTarget<T extends { action: string; existingAdoId: number | null; traceLinks?: TraceLink[]; matchedBy?: string }>(diff: T[]): T[] {
  return diff.map((entry) => {
    if (entry.action !== 'dedup_skip' || entry.existingAdoId === null || entry.matchedBy === 'customer_id') return entry;
    const matched = entry.existingAdoId;
    const isOwnTarget = (entry.traceLinks ?? []).some(
      (link) => link.origin === 'customer_code' && (link.resolvedAdoId === matched || (link.candidates ?? []).some((candidate) => candidate.adoId === matched)),
    );
    if (!isOwnTarget) return entry;
    const { skipApproved: _approved, matchedBy: _by, matchedCandidates: _count, ...rest } = entry as T & { skipApproved?: boolean; matchedCandidates?: number };
    // The Feature-to-existing-item link this entry carried (it was an existing item) goes: it is a new item now, with its own parent.
    const traceLinks = (entry.traceLinks ?? []).filter((link) => link.origin !== 'existing_item');
    return { ...rest, traceLinks, action: 'create', existingAdoId: null, similarity: null, matchedText: null } as unknown as T;
  });
}

/**
 * Case 2: a row that already exists in Azure DevOps keeps the parent it has there (an item has one Parent), so the new Feature above it is joined to it
 * by an Affects link instead. The link is the Feature's, and the existing item carries it: leaving that item out drops the link.
 */
export function existingItemLinks(
  diff: { localId: string; parentLocalId: string | null; action: string; existingAdoId: number | null }[],
  affects: { referenceName: string; displayName: string },
): TraceLink[] {
  const byId = new Map(diff.map((entry) => [entry.localId, entry]));
  const links: TraceLink[] = [];
  for (const entry of diff) {
    if ((entry.action !== 'reuse' && entry.action !== 'dedup_skip') || entry.existingAdoId === null || entry.parentLocalId === null) continue;
    const parent = byId.get(entry.parentLocalId);
    if (!parent || parent.action !== 'create') continue;
    links.push({
      sourceLocalId: parent.localId,
      carrierLocalId: entry.localId,
      referenceName: affects.referenceName,
      displayName: affects.displayName,
      targetKind: 'crossJob',
      resolvedAdoId: entry.existingAdoId,
      resolutionStatus: 'resolved',
      origin: 'existing_item',
    });
  }
  return links;
}

/**
 * The reviewer's choice among the items that carry a customer code: one resolved link per chosen item, or one "skipped" link when none is chosen.
 * The candidates stay on the link, so the choice can be made again. Only a code that had candidates can be chosen.
 */
export function chooseCustomerLink(links: TraceLink[], choice: { code: string; adoIds: number[] }): TraceLink[] {
  const mine = (link: TraceLink) => link.origin === 'customer_code' && link.targetCustomerId === choice.code && (link.candidates?.length ?? 0) > 0;
  const first = links.find(mine);
  if (!first) throw new Error(`customer code ${choice.code} has nothing to choose`);
  const candidates = first.candidates!;
  const known = new Set(candidates.map((candidate) => candidate.adoId));
  for (const adoId of choice.adoIds) if (!known.has(adoId)) throw new Error(`#${adoId} is not one of the candidates for ${choice.code}`);
  const { resolvedAdoId: _was, lookup: _lookup, ...base } = first;
  const chosen: TraceLink[] = choice.adoIds.length === 0
    ? [{ ...base, resolutionStatus: 'skipped' }]
    : [...new Set(choice.adoIds)].map((adoId) => ({ ...base, resolvedAdoId: adoId, resolutionStatus: 'resolved' as const }));
  const out: TraceLink[] = [];
  let placed = false;
  for (const link of links) {
    if (!mine(link)) {
      out.push(link);
    } else if (!placed) {
      out.push(...chosen);
      placed = true;
    }
  }
  return out;
}
