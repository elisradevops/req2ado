import type { AxiosInstance } from 'axios';
import axios from 'axios';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import https from 'https';
import { buildAdoAuthHeader, type AdoCredential } from '../auth/patAuth.js';
import {
  extractWorkItemIdFromUrl,
  relationLabelFromType,
  resolveTreeContextLimits,
  toAncestor,
  toSummary,
  toTarget,
} from './treeContextHelpers.js';
import type {
  AdoBackend,
  AdoFieldDescriptor,
  AdoFieldType,
  AdoProject,
  AreaPathNode,
  CreateWorkItemInput,
  TreeContextOptions,
  WorkItemContextAncestor,
  WorkItemContextLink,
  WorkItemContextSummary,
  WorkItemIcon,
  WorkItemRecord,
  WorkItemTreeContext,
  WorkItemTypeCategoryMap,
  WorkItemTypeDefinition,
  SearchWorkItemsQuery,
} from './types.js';
import type { AdoMcpConfig } from '../config/env.js';
import { retryWithBackoff } from './retryWithBackoff.js';
import { SEED_LINK_TYPES, isWorkItemRelationType, type AdoLinkType } from '../domain/adoLinkTypes.js';

/**
 * Builds the axios client used for all real ADO calls. When `caCertPath` is
 * configured (on-prem ADO behind a self-signed cert), trusts ONLY that
 * specific CA bundle via a dedicated https.Agent — never
 * `rejectUnauthorized: false`, which disables TLS trust entirely and is an
 * explicit anti-pattern per docs/architecture.md. When unset (CA-issued
 * cert, or dev/mock use), the default axios instance's default trust store
 * is correct as-is.
 */
function buildHttpClient(config: AdoMcpConfig): AxiosInstance {
  if (!config.caCertPath) {
    return axios.create();
  }
  const ca = readFileSync(config.caCertPath);
  return axios.create({ httpsAgent: new https.Agent({ ca }) });
}

/**
 * Probes the api-version fallback ladder (docs/architecture.md: "7.1 -> 5.1
 * -> none") against `{project}/_apis/wit/fields` -- the SAME endpoint family
 * (`_apis/wit/*`) every real write call (createWorkItem, linkParentChild,
 * setFields) actually uses -- with each candidate in order, using the first
 * one that responds 200. "none" omits the api-version query param entirely
 * -- some legacy on-prem endpoints predate versioning.
 *
 * Previously probed the org-level `_apis/connectionData` endpoint instead.
 * Found live against a real ADO org: connectionData rejected 7.1/7.0/5.1
 * with 400 (resolving to "none"), but the actual wit/workitems create
 * endpoint accepts 7.1 directly and, unlike connectionData, HARD REQUIRES an
 * explicit api-version -- "none" 400'd there with "No api-version was
 * supplied". connectionData's version gating doesn't represent the wit
 * endpoints' at all on this org; probing the family we actually call avoids
 * that mismatch.
 *
 * Exported standalone (not a RealAdoBackend method) so it can be reused
 * and tested independently of a full backend instance.
 */
export async function resolveApiVersion(
  orgUrl: string,
  apiVersionLadder: string[],
  credential: AdoCredential,
  httpClient: AxiosInstance,
): Promise<string> {
  // wit/fields is valid at the collection level (no project segment) --
  // using a project-scoped URL here required a known project before any call
  // was made, which broke discoverProjects/ping (collection-level calls that
  // run before any project is known). The collection-level endpoint returns
  // the same api-version behaviour and needs no ADO_PROJECT fallback.
  const authHeader = buildAdoAuthHeader(credential);
  let lastFailure: { status: number; url: string } | null = null;
  for (const version of apiVersionLadder) {
    const base = `${orgUrl.replace(/\/$/, '')}/_apis/wit/fields`;
    const url = version === 'none' ? base : `${base}?api-version=${version}`;
    try {
      const response = await retryWithBackoff(() => httpClient.get(url, { headers: { Authorization: authHeader } }));
      if (response.status === 200) {
        return version;
      }
    } catch (error: any) {
      const status = error?.response?.status;
      lastFailure = { status, url };
      // Only a 400 (e.g. VssInvalidPreviewVersionException) means THIS
      // api-version is wrong for this server -- try the next one. Any other
      // status (401 expired/invalid PAT, network error, etc.) is not fixed
      // by trying a different api-version -- fail immediately with the real
      // error rather than exhausting the whole ladder pointlessly. Mirrors
      // orchestrator's AdoPatProvider.validateAndIdentify.
      if (status !== 400) {
        throw new Error(`ADO wit/fields api-version probe failed: ${status ?? error?.message} at ${url}`);
      }
      continue;
    }
  }
  throw new Error(
    `No api-version in the ladder [${apiVersionLadder.join(', ')}] succeeded against ${orgUrl}` +
      (lastFailure ? ` (last failure: ${lastFailure.status} at ${lastFailure.url})` : ''),
  );
}

function versionQueryParam(version: string): string {
  return version === 'none' ? '' : `?api-version=${version}`;
}

function toJsonPatch(fields: Record<string, string>): { op: string; path: string; value: string }[] {
  return Object.entries(fields).map(([key, value]) => ({ op: 'add', path: `/fields/${key}`, value }));
}

function parentIdFromRelations(relations: { rel: string; url: string }[] | undefined): number | null {
  const parentRelation = relations?.find((relation) => relation.rel === 'System.LinkTypes.Hierarchy-Reverse');
  if (!parentRelation) return null;
  const match = parentRelation.url.match(/\/workItems\/(\d+)$/);
  return match ? Number(match[1]) : null;
}

function escapeWiqlValue(value: string): string {
  return value.replace(/'/g, "''");
}

const WIQL_KEYSET_PAGE_SIZE = 10_000;

function buildWiqlWhere(fieldMatch: Record<string, string>, containsWords = false): string {
  // System.AreaPath uses UNDER, not = -- callers querying "everything under
  // this area path" (e.g. backfill.service.ts) need the whole subtree, not
  // just an exact-match node; confirmed via Microsoft's WIQL docs that
  // UNDER is fully supported at api-version 7.0 on-prem (this server's own
  // ladder already resolves there for a real Server 2022.1 instance -- see
  // config/env.ts), with no on-prem-vs-cloud quirk for this operator. Every
  // other field keeps exact-match semantics -- unrelated to this bug.
  // A key ending in "~" asks for the words anywhere in the field (WIQL CONTAINS: a substring match, supported on every server, unlike
  // CONTAINS WORDS which needs full-text search): the parent picker's typed title search (2026-12-14). Every other key is exact.
  return Object.entries(fieldMatch)
    .map(([key, value]) => {
      const contains = key.endsWith('~');
      const field = contains ? key.slice(0, -1) : key;
      const op = contains ? (containsWords ? 'CONTAINS WORDS' : 'CONTAINS') : field === 'System.AreaPath' ? 'UNDER' : '=';
      return `[${field}] ${op} '${escapeWiqlValue(value)}'`;
    })
    .join(' AND ');
}

function buildSearchQuery(query: SearchWorkItemsQuery): string {
  const clauses = [`[System.TeamProject] = '${escapeWiqlValue(query.project)}'`];
  if (query.types?.length) clauses.push(`[System.WorkItemType] IN (${query.types.map((t) => `'${escapeWiqlValue(t)}'`).join(', ')})`);
  if (query.areaPath) clauses.push(`[System.AreaPath] UNDER '${escapeWiqlValue(query.areaPath)}'`);
  if (query.titleEquals !== undefined) clauses.push(`[System.Title] = '${escapeWiqlValue(query.titleEquals)}'`);
  for (const word of query.titleWords ?? []) clauses.push(`[System.Title] CONTAINS '${escapeWiqlValue(word)}'`);
  return `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(' AND ')} ORDER BY [System.ChangedDate] DESC`;
}

function buildWiqlQuery(fieldMatch: Record<string, string>, containsWords = false): string {
  const where = buildWiqlWhere(fieldMatch, containsWords);
  return where ? `SELECT [System.Id] FROM WorkItems WHERE ${where}` : 'SELECT [System.Id] FROM WorkItems';
}

function buildWiqlKeysetQuery(fieldMatch: Record<string, string>, lastId: number): string {
  const where = buildWiqlWhere(fieldMatch);
  const keyset = where ? `${where} AND [System.Id] > ${lastId}` : `[System.Id] > ${lastId}`;
  return `SELECT [System.Id] FROM WorkItems WHERE ${keyset} ORDER BY [System.Id] asc`;
}

// A PlainText field takes CONTAINS WORDS and refuses CONTAINS; the answer names the operator (a customer's Customer ID field can be either).
function isContainsRefusal(error: unknown): boolean {
  const res = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (res?.status !== 400) return false;
  const serialized = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? {});
  return /\bcontains\b/i.test(serialized) && /not supported|cannot be used|invalid|field type/i.test(serialized);
}

function isWiqlResultLimitError(error: unknown): boolean {
  const res = (error as { response?: { status?: number; data?: unknown }; message?: string } | null)?.response;
  if (res?.status !== 400) return false;
  const serialized = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? {});
  return serialized.includes('VS402337');
}

/**
 * On-prem ADO REST implementation of AdoBackend (Phase 0's interface,
 * unchanged). createWorkItem/getWorkItem are implemented here via the
 * JSON-Patch work-item API; linkParentChild/queryIds remain stubs for
 * Tasks 3-4.
 */
// index.ts builds a new RealAdoBackend for every request, so each operation used to repeat the api-version probe (GET wit/fields, a collection-wide
// listing) before its real call. The resolved version is remembered for a short time, per (org, PAT): the key holds a hash of the PAT, so a
// version resolved for one caller is never reused for another, requests that start together share one probe, and a failed probe is dropped.
const API_VERSION_CACHE_TTL_MS = 10 * 60 * 1000;
const API_VERSION_CACHE_MAX_ENTRIES = 500;
const apiVersionCache = new Map<string, { version: Promise<string>; expiresAt: number }>();

function apiVersionCacheKey(credential: AdoCredential): string {
  return `${credential.orgUrl.replace(/\/$/, '')}|${createHash('sha256').update(credential.pat).digest('hex')}`;
}

/** Forgets every remembered api-version (tests; also useful after a server upgrade). */
export function resetApiVersionCache(): void {
  apiVersionCache.clear();
}

export class RealAdoBackend implements AdoBackend {
  private httpClient: AxiosInstance;
  private resolvedApiVersion: string | null = null;

  constructor(
    private readonly config: AdoMcpConfig,
    private readonly credential: AdoCredential,
  ) {
    this.httpClient = buildHttpClient(config);
  }

  private authHeader(): string {
    return buildAdoAuthHeader(this.credential);
  }

  // Resolves the effective project for one call: the per-request override
  // when given, else config.adoProject's fallback (now optional -- see
  // AdoMcpConfig.adoProject's own doc comment: the orchestrator threads a
  // real project through every call, this is defense against a caller that
  // somehow doesn't). Throws rather than letting a missing value silently
  // become the literal string "undefined" inside a URL -- a request with no
  // project anywhere is a caller bug that must fail loudly, not resolve
  // against whatever ADO happens to do with a malformed path segment.
  private resolveProject(project?: string): string {
    const proj = project ?? this.config.adoProject;
    if (!proj) {
      throw new Error('No ADO project resolved for this call -- neither a per-request project nor config.adoProject is set');
    }
    return proj;
  }

  // `project`, when supplied, is the target project this call's URL will
  // actually use -- previously every call site probed the ladder against
  // `this.config.adoProject` (the server-wide default) regardless of which
  // project the call itself was scoped to, so the FIRST call in a request
  // could resolve/cache an api-version against a project the request never
  // even targets. api-version support is a server/collection-level fact,
  // not a per-project one, so caching the resolved value across differing
  // `project` args within one instance is still correct -- one
  // RealAdoBackend instance serves exactly one credential/request
  // (index.ts builds a fresh instance per request); the process-wide cache above
  // is keyed by org and a hash of the PAT, so it never leaks across credentials.
  private async getApiVersion(): Promise<string> {
    if (this.resolvedApiVersion === null) {
      const key = apiVersionCacheKey(this.credential);
      let entry = apiVersionCache.get(key);
      if (!entry || entry.expiresAt <= Date.now()) {
        if (apiVersionCache.size >= API_VERSION_CACHE_MAX_ENTRIES) apiVersionCache.clear();
        const created = {
          version: resolveApiVersion(this.credential.orgUrl, this.config.apiVersionLadder, this.credential, this.httpClient),
          expiresAt: Date.now() + API_VERSION_CACHE_TTL_MS,
        };
        created.version.catch(() => {
          if (apiVersionCache.get(key) === created) apiVersionCache.delete(key);
        });
        apiVersionCache.set(key, created);
        entry = created;
      }
      this.resolvedApiVersion = await entry.version;
    }
    return this.resolvedApiVersion;
  }

  async ping(): Promise<{ ok: true; backend: 'real' }> {
    await this.getApiVersion();
    return { ok: true, backend: 'real' };
  }

  async createWorkItem(input: CreateWorkItemInput, project?: string): Promise<WorkItemRecord> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/workitems/$${input.type}${versionQueryParam(version)}`;
    // retryOnNoResponse: false -- this create is not idempotent. A lost
    // response after ADO already committed the work item means a blind
    // retry creates ANOTHER one, and since the duplicate never reaches
    // CreatedItemMapping/IdempotencyMapping, req2ado has no way to detect
    // or clean it up afterward. Unlike PATCH-based relation writes, a POST
    // create has no "definitely didn't land" guarantee to retry on.
    const response = await retryWithBackoff(
      () =>
        this.httpClient.post(url, toJsonPatch(input.fields), {
          headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json-patch+json' },
        }),
      { retryOnNoResponse: false },
    );
    return {
      id: response.data.id,
      type: input.type,
      fields: input.fields,
      parentId: null,
    };
  }

  async getWorkItem(id: number): Promise<WorkItemRecord | null> {
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems/${id}?$expand=relations${version === 'none' ? '' : `&api-version=${version}`}`;
    try {
      const response = await retryWithBackoff(() =>
        this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
      );
      const data = response.data;
      return {
        id: data.id,
        type: data.fields['System.WorkItemType'] as string,
        fields: data.fields,
        parentId: parentIdFromRelations(data.relations),
      };
    } catch (error: any) {
      if (error?.response?.status === 404) return null;
      throw error;
    }
  }

  /**
   * Chunks `ids` at `config.batchSize` (ADO's own cap on the workitems-by-id
   * endpoint is 200) and dispatches chunks with bounded concurrency
   * (`config.concurrency`) instead of one getWorkItem call per id -- both
   * config fields were previously declared but never referenced anywhere.
   * Unknown ids are absent from the result via `errorPolicy=Omit`
   * (getWorkItemsChunk) -- ADO's own default for this endpoint is to FAIL
   * the entire request (400 TF401232) if ANY id in the batch doesn't
   * exist, not to omit it; without this param, a batch containing even
   * one stale/deleted id would throw for the whole chunk. This is the
   * exact detection signal DryRunService's stale-match verification
   * (a deleted-in-ADO reuse/dedup_skip match) depends on.
   */
  async getWorkItemsBatch(ids: number[]): Promise<WorkItemRecord[]> {
    if (ids.length === 0) return [];
    const version = await this.getApiVersion();
    const chunks: number[][] = [];
    for (let i = 0; i < ids.length; i += this.config.batchSize) {
      chunks.push(ids.slice(i, i + this.config.batchSize));
    }

    const results: WorkItemRecord[][] = [];
    for (let i = 0; i < chunks.length; i += this.config.concurrency) {
      const window = chunks.slice(i, i + this.config.concurrency);
      const windowResults = await Promise.all(window.map((chunk) => this.getWorkItemsChunk(chunk, version)));
      results.push(...windowResults);
    }
    return results.flat();
  }

  private async getWorkItemsChunk(ids: number[], version: string): Promise<WorkItemRecord[]> {
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems?ids=${ids.join(',')}&$expand=relations&errorPolicy=Omit${
      version === 'none' ? '' : `&api-version=${version}`
    }`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    // errorPolicy=Omit does not always drop a dead/deleted id from the
    // array -- ADO can instead return a `null` entry in its place
    // (confirmed live: a work item deleted directly in ADO produced a
    // null here, not an omission, crashing this whole batch with
    // "Cannot read properties of null (reading 'id')" and silently
    // defeating verifyExistingAdoIdsStillExist's stale-match check for
    // every id in the batch, not just the deleted one).
    return response.data.value
      .filter((data: unknown): data is { id: number; fields: Record<string, string>; relations?: unknown } => data != null)
      .map((data: { id: number; fields: Record<string, string>; relations?: unknown }) => ({
        id: data.id,
        type: data.fields['System.WorkItemType'] as string,
        fields: data.fields,
        parentId: parentIdFromRelations(data.relations as { rel: string; url: string }[] | undefined),
      }));
  }

  async linkParentChild(childId: number, parentId: number): Promise<void> {
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems/${childId}${versionQueryParam(version)}`;
    const parentUrl = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workItems/${parentId}`;
    await retryWithBackoff(() =>
      this.httpClient.patch(
        url,
        [
          {
            op: 'add',
            path: '/relations/-',
            value: { rel: 'System.LinkTypes.Hierarchy-Reverse', url: parentUrl },
          },
        ],
        { headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json-patch+json' } },
      ),
    );
  }

  async linkWorkItems(fromId: number, toId: number, referenceName: string): Promise<void> {
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems/${fromId}${versionQueryParam(version)}`;
    const toUrl = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workItems/${toId}`;
    await retryWithBackoff(() =>
      this.httpClient.patch(
        url,
        [{ op: 'add', path: '/relations/-', value: { rel: referenceName, url: toUrl } }],
        { headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json-patch+json' } },
      ),
    );
  }

  async queryIds(fieldMatch: Record<string, string>, project?: string): Promise<number[]> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/wiql${versionQueryParam(version)}`;
    const headers = { Authorization: this.authHeader(), 'Content-Type': 'application/json' };
    const asksContains = Object.keys(fieldMatch).some((key) => key.endsWith('~'));
    try {
      const response = await retryWithBackoff(() =>
        this.httpClient.post(url, { query: buildWiqlQuery(fieldMatch) }, { headers }),
      ).catch((error: unknown) => {
        if (!asksContains || !isContainsRefusal(error)) throw error;
        return retryWithBackoff(() => this.httpClient.post(url, { query: buildWiqlQuery(fieldMatch, true) }, { headers }));
      });
      return (response.data.workItems as { id: number }[]).map((item) => item.id);
    } catch (error) {
      if (!isWiqlResultLimitError(error)) throw error;
      // ADO WIQL hard-caps unpaged queries at 20,000 items with VS402337:
      // fall back to [System.Id] keyset pagination with $top=10000.
      const pagedUrl = `${url}${version === 'none' ? '?' : '&'}$top=${WIQL_KEYSET_PAGE_SIZE}`;
      const allIds: number[] = [];
      let lastId = 0;
      for (;;) {
        const response = await retryWithBackoff(() =>
          this.httpClient.post(pagedUrl, { query: buildWiqlKeysetQuery(fieldMatch, lastId) }, { headers }),
        );
        const pageIds = (response.data.workItems as { id: number }[]).map((item) => item.id);
        allIds.push(...pageIds);
        if (pageIds.length < WIQL_KEYSET_PAGE_SIZE) break;
        const maxId = pageIds[pageIds.length - 1];
        if (maxId <= lastId) break;
        lastId = maxId;
      }
      return allIds;
    }
  }

  async searchWorkItems(query: SearchWorkItemsQuery): Promise<number[]> {
    const proj = this.resolveProject(query.project);
    const version = await this.getApiVersion();
    const top = Math.max(1, Math.min(Math.floor(query.top), 1000));
    const base = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/wiql${versionQueryParam(version)}`;
    const url = `${base}${version === 'none' ? '?' : '&'}$top=${top}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.post(url, { query: buildSearchQuery({ ...query, project: proj }) }, {
        headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json' },
      }),
    );
    return (response.data.workItems as { id: number }[]).map((item) => item.id).slice(0, top);
  }

  async setFields(id: number, fields: Record<string, string>): Promise<void> {
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems/${id}${versionQueryParam(version)}`;
    await retryWithBackoff(() =>
      this.httpClient.patch(url, toJsonPatch(fields), {
        headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json-patch+json' },
      }),
    );
  }

  async setFieldIfEmpty(id: number, field: string, value: string): Promise<'filled' | 'already_set' | 'conflict'> {
    const version = await this.getApiVersion();
    const base = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems/${id}${versionQueryParam(version)}`;
    const read = async (): Promise<{ rev: number; value: string }> => {
      const response = await retryWithBackoff(() =>
        this.httpClient.get(`${base}${version === 'none' ? '?' : '&'}fields=${encodeURIComponent(field)}`, { headers: { Authorization: this.authHeader() } }),
      );
      const current = response.data?.fields?.[field];
      return { rev: response.data.rev as number, value: typeof current === 'string' ? current : '' };
    };
    let seen = await read();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (seen.value.trim() !== '') return 'already_set';
      try {
        // The test op makes the write conditional on the revision just read: if anyone changed the item since, ADO refuses it.
        await this.httpClient.patch(
          base,
          [
            { op: 'test', path: '/rev', value: seen.rev },
            { op: 'add', path: `/fields/${field}`, value },
          ],
          { headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json-patch+json' } },
        );
        return 'filled';
      } catch (error) {
        // Whatever the refusal was called, read again: filled meanwhile means leave it; changed means try once more; unchanged means it was
        // some other refusal, which is the caller's to hear about.
        const again = await read();
        if (again.value.trim() !== '') return 'already_set';
        if (again.rev === seen.rev) throw error;
        seen = again;
      }
    }
    return 'conflict';
  }

  async discoverFields(workItemType: string, project?: string): Promise<string[]> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/workitemtypes/${workItemType}/fields${versionQueryParam(version)}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    return response.data.value.map((field: { referenceName: string }) => field.referenceName);
  }

  // Same endpoint as discoverFields, with allowed-values expand appended --
  // confirmed against Microsoft's own docs (WorkItemTypeFieldsExpandLevel):
  // $expand=allowedValues returns each field's picklist values in the same
  // response, no separate call needed. Tolerant of a missing/empty
  // allowedValues on the response entry (a non-picklist field, or a legacy
  // on-prem api-version that ignores $expand) -- never throws over it, per
  // this backend's existing fail-open convention (see readAreaPaths et al).
  async discoverFieldsDetailed(workItemType: string, project?: string): Promise<AdoFieldDescriptor[]> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/workitemtypes/${workItemType}/fields${versionQueryParam(version)}${version === 'none' ? '?' : '&'}$expand=allowedValues`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    return response.data.value.map(
      (field: { referenceName: string; name?: string; allowedValues?: string[]; alwaysRequired?: boolean; defaultValue?: unknown }) => ({
        referenceName: field.referenceName,
        allowedValues: field.allowedValues ?? [],
        alwaysRequired: field.alwaysRequired ?? false,
        ...(typeof field.name === 'string' ? { name: field.name } : {}),
        ...(field.defaultValue !== undefined && field.defaultValue !== null && field.defaultValue !== '' ? { hasDefault: true } : {}),
      }),
    );
  }

  // GET {project}/_apis/wit/fields (REST 7.0 "Fields - List"): every field of the collection with its FieldType and readOnly -- the only
  // place the data type comes from (the per-type list above has none). One call for the whole project.
  async discoverFieldTypes(project?: string): Promise<AdoFieldType[]> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/fields${versionQueryParam(version)}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    return (response.data.value as { referenceName: string; name?: string; type?: string; readOnly?: boolean }[]).map((field) => ({
      referenceName: field.referenceName,
      name: field.name ?? field.referenceName,
      type: field.type ?? 'string',
      readOnly: field.readOnly ?? false,
    }));
  }

  async readAreaPaths(depth: number, project?: string): Promise<AreaPathNode> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/classificationnodes/areas${versionQueryParam(version)}${version === 'none' ? '?' : '&'}$depth=${depth}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    return this.toAreaPathNode(response.data, proj);
  }

  async readIterationPaths(depth: number, project?: string): Promise<AreaPathNode> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/classificationnodes/iterations${versionQueryParam(version)}${version === 'none' ? '?' : '&'}$depth=${depth}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    return this.toAreaPathNode(response.data, proj);
  }

  async readStates(workItemType: string, project?: string): Promise<string[]> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/workitemtypes/${workItemType}/states${versionQueryParam(version)}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    return (response.data.value as { name: string }[]).map((s) => s.name);
  }

  async discoverProjects(): Promise<AdoProject[]> {
    // Collection-level endpoint -- no project segment in the URL, unlike
    // every other real call here. Follow x-ms-continuationtoken when the
    // org holds more than one page of projects.
    const version = await this.getApiVersion();
    const baseUrl = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/projects${versionQueryParam(version)}`;
    const sep = version === 'none' ? '?' : '&';
    const projects: AdoProject[] = [];
    const seenTokens = new Set<string>();
    let token: string | undefined;
    for (;;) {
      const url = token ? `${baseUrl}${sep}continuationToken=${encodeURIComponent(token)}` : baseUrl;
      const response = await retryWithBackoff(() =>
        this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
      );
      const page = (response.data.value as { id: string; name: string }[]).map((p) => ({ id: p.id, name: p.name }));
      projects.push(...page);
      const rawNext = response.headers?.['x-ms-continuationtoken'];
      const nextToken = typeof rawNext === 'string' && rawNext.length > 0 ? rawNext : undefined;
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      token = nextToken;
    }
    return projects;
  }

  async discoverWorkItemTypes(project?: string): Promise<WorkItemTypeDefinition[]> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/workitemtypes${versionQueryParam(version)}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    return (response.data.value as { name: string; color: string; icon: { id: string; url: string } }[]).map((t) => ({
      name: t.name,
      color: t.color,
      icon: t.icon,
    }));
  }

  // Confirmed real bug this fixes: createWorkItem/discoverFields/readStates
  // previously received req2ado's internal "Epic"/"Feature"/"Requirement"
  // category label and sent it AS-IS as the real ADO type name -- correct
  // by coincidence only for a CMMI process template (whose Requirement-
  // category type happens to be literally named "Requirement"). An Agile
  // project's Requirement-category type is "User Story", Scrum's is
  // "Product Backlog Item", Basic's is "Issue" -- every one of those would
  // 404 against `_apis/wit/workitems/$Requirement`. `workitemtypecategories`
  // is ADO's own universal category concept (identical across every process
  // template family, including custom ones) -- `defaultWorkItemType.name` on
  // each category is the real type name to use.
  async discoverWorkItemTypeCategories(project?: string): Promise<WorkItemTypeCategoryMap> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/workitemtypecategories${versionQueryParam(version)}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
    );
    const categories = response.data.value as { referenceName: string; defaultWorkItemType: { name: string } }[];
    const byRef = new Map(categories.map((c) => [c.referenceName, c.defaultWorkItemType.name]));
    const epic = byRef.get('Microsoft.EpicCategory');
    const feature = byRef.get('Microsoft.FeatureCategory');
    const requirement = byRef.get('Microsoft.RequirementCategory');
    if (!epic || !feature || !requirement) {
      throw new Error(
        `Project ${proj}'s process template is missing an expected work-item-type category ` +
          `(Epic/Feature/Requirement) -- found: ${[...byRef.keys()].join(', ')}`,
      );
    }
    return { Epic: epic, Feature: feature, Requirement: requirement };
  }

  async getWorkItemIcon(iconId: string, color: string): Promise<WorkItemIcon> {
    const version = await this.getApiVersion();
    const base = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitemicons/${iconId}`;
    const url = version === 'none' ? `${base}?color=${color}` : `${base}?color=${color}&api-version=${version}`;
    const response = await retryWithBackoff(() =>
      this.httpClient.get(url, {
        headers: {
          Authorization: this.authHeader(),
          // A bare `Accept: image/svg+xml` still 200s with the JSON
          // icon-reference object, not SVG bytes -- confirmed live twice
          // (once against a broken <img>, once by refetching this exact
          // endpoint with that header set and finding content-type still
          // application/json). The real azure-devops-node-api SDK's own
          // getWorkItemIconSvg (ClientApiBase.createAcceptHeader) reveals
          // why: ADO's REST content negotiation for this endpoint keys off
          // the api-version encoded INSIDE the Accept header's media-type
          // parameters (`image/svg+xml;api-version=X`), not a bare MIME
          // type -- the version query param alone isn't enough to select
          // the SVG variant. version==='none' has no api-version to embed
          // and falls back to the bare type, matching every other
          // version==='none' code path in this file (no api-version query
          // param either, in that case).
          Accept: version === 'none' ? 'image/svg+xml' : `image/svg+xml;api-version=${version}`,
        },
        responseType: 'arraybuffer',
      }),
    );
    const contentType = (response.headers['content-type'] as string | undefined) ?? 'image/svg+xml';
    return { contentType, dataBase64: Buffer.from(response.data as ArrayBuffer).toString('base64') };
  }

  /**
   * Two real ADO calls: (1) POST the raw bytes to attachments --
   * ADO's own two-step attachment flow, distinct from every other call in
   * this file since the body is raw binary, not JSON -- getting back a
   * GUID/URL reference; (2) the SAME JSON-Patch relations/- add pattern
   * linkParentChild/linkWorkItems already use, with rel: 'AttachedFile'
   * instead of a hierarchy/generic reference. `attributes.comment` uses
   * fileName so the attachment is identifiable in ADO's UI without opening
   * it.
   */
  async uploadAttachment(workItemId: number, fileName: string, dataBase64: string, mimeType: string, project?: string): Promise<void> {
    const proj = this.resolveProject(project);
    const version = await this.getApiVersion();
    const uploadBase = `${this.credential.orgUrl.replace(/\/$/, '')}/${proj}/_apis/wit/attachments?fileName=${encodeURIComponent(fileName)}`;
    const uploadUrl = version === 'none' ? uploadBase : `${uploadBase}&api-version=${version}`;
    // ADO's attachments-create endpoint only accepts application/octet-stream
    // -- confirmed both via the official REST reference (Media Types:
    // "application/octet-stream") and live: sending the figure's real
    // mimeType (e.g. image/png) as Content-Type here 400s with "The request
    // indicated a Content-Type of ... which is not supported." `mimeType` is
    // still needed on the SECOND call below (the AttachedFile relation ADO
    // stores against the work item), just never as this upload's own header.
    // retryOnNoResponse: false -- same non-idempotency reasoning as
    // createWorkItem above: a lost response after ADO already stored the
    // attachment bytes would otherwise upload it again on retry, with no
    // local record of the duplicate to clean up. The second call (linking
    // the relation via PATCH) keeps the default -- it inherits the
    // module-level 409 "definitely didn't land" reasoning.
    const uploadResponse = await retryWithBackoff(
      () =>
        this.httpClient.post(uploadUrl, Buffer.from(dataBase64, 'base64'), {
          headers: { Authorization: this.authHeader(), 'Content-Type': 'application/octet-stream' },
        }),
      { retryOnNoResponse: false },
    );
    const attachmentUrl = uploadResponse.data.url as string;
    const workItemUrl = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems/${workItemId}${versionQueryParam(version)}`;
    await retryWithBackoff(() =>
      this.httpClient.patch(
        workItemUrl,
        [{ op: 'add', path: '/relations/-', value: { rel: 'AttachedFile', url: attachmentUrl, attributes: { comment: fileName } } }],
        { headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json-patch+json' } },
      ),
    );
  }

  private toAreaPathNode(raw: { name: string; children?: unknown[] }, pathPrefix: string): AreaPathNode {
    const path = pathPrefix;
    const children = (raw.children ?? []).map((child: any) => this.toAreaPathNode(child, `${path}\\${child.name}`));
    return { path, children };
  }

  // `project` accepted for interface parity with the other discover*
  // operations, but genuinely unused in the URL below: workitemrelationtypes
  // is a collection-level endpoint (no {project}/ segment), confirmed
  // against the URL every caller of this method already built before this
  // param existed. Link types are defined at the process/org level in real
  // ADO, not per-project -- unlike discoverFields/discoverWorkItemTypes,
  // there is no wrong-project bug here to fix.
  async discoverLinkTypes(project?: string): Promise<AdoLinkType[]> {
    const version = await this.getApiVersion();
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitemrelationtypes${versionQueryParam(version)}`;
    try {
      const response = await retryWithBackoff(() =>
        this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
      );
      const raw = response.data.value as { referenceName: string; name: string }[];
      return raw
        .filter((t) => isWorkItemRelationType(t.referenceName))
        .map((t) => {
          const seedMatch = SEED_LINK_TYPES.find((s) => s.referenceName === t.referenceName);
          return { referenceName: t.referenceName, name: t.name, semanticHint: seedMatch?.semanticHint };
        });
    } catch {
      // Live discovery failed (network, auth, or an ADO version that doesn't
      // expose this endpoint) — fall back to the seed catalog rather than
      // failing the whole job over a discovery call that isn't the write
      // itself. Matches resolveCustomerIdField's discover-then-fallback shape.
      return SEED_LINK_TYPES;
    }
  }

  private async fetchRawWorkItemWithRelations(
    id: number,
    version: string,
  ): Promise<{ id: number; rev?: number; fields: Record<string, unknown>; relations?: { rel: string; url?: string }[]; _links?: { html?: { href?: string } } } | null> {
    const url = `${this.credential.orgUrl.replace(/\/$/, '')}/_apis/wit/workitems/${id}?$expand=relations${version === 'none' ? '' : `&api-version=${version}`}`;
    try {
      const response = await retryWithBackoff(() =>
        this.httpClient.get(url, { headers: { Authorization: this.authHeader() } }),
      );
      return response.data;
    } catch (error: any) {
      if (error?.response?.status === 404) return null;
      throw error;
    }
  }

  async getWorkItemTreeContext(id: number, options?: TreeContextOptions): Promise<WorkItemTreeContext | null> {
    const limits = resolveTreeContextLimits(options);
    const version = await this.getApiVersion();
    const targetRaw = await this.fetchRawWorkItemWithRelations(id, version);
    if (!targetRaw) return null;

    const targetRelations = targetRaw.relations ?? [];
    const targetChildIds: number[] = [];
    const targetLinks: { rel: string; id: number }[] = [];
    let immediateParentId: number | null = null;

    for (const rel of targetRelations) {
      const linkedId = extractWorkItemIdFromUrl(rel.url);
      if (!linkedId) continue;
      if (rel.rel === 'System.LinkTypes.Hierarchy-Reverse') {
        if (immediateParentId === null) immediateParentId = linkedId;
      } else if (rel.rel === 'System.LinkTypes.Hierarchy-Forward') {
        targetChildIds.push(linkedId);
      } else if (isWorkItemRelationType(rel.rel)) {
        targetLinks.push({ rel: rel.rel, id: linkedId });
      }
    }

    // Walk ancestors upward from immediate parent up to maxDepth, guarding against cycles.
    const ancestorRawList: { id: number; fields: Record<string, unknown> }[] = [];
    const visited = new Set<number>([id]);
    let siblingAllIds: number[] = [];
    let cursorParentId = immediateParentId;

    while (cursorParentId !== null && ancestorRawList.length < limits.maxDepth && !visited.has(cursorParentId)) {
      visited.add(cursorParentId);
      const parentRaw = await this.fetchRawWorkItemWithRelations(cursorParentId, version);
      if (!parentRaw) break;
      ancestorRawList.push({ id: parentRaw.id, fields: parentRaw.fields });

      // Siblings come from the immediate parent's Hierarchy-Forward relations.
      if (cursorParentId === immediateParentId) {
        for (const rel of parentRaw.relations ?? []) {
          if (rel.rel !== 'System.LinkTypes.Hierarchy-Forward') continue;
          const sibId = extractWorkItemIdFromUrl(rel.url);
          if (sibId && sibId !== id) siblingAllIds.push(sibId);
        }
      }

      let nextParentId: number | null = null;
      for (const rel of parentRaw.relations ?? []) {
        if (rel.rel === 'System.LinkTypes.Hierarchy-Reverse') {
          nextParentId = extractWorkItemIdFromUrl(rel.url);
          if (nextParentId !== null) break;
        }
      }
      cursorParentId = nextParentId;
    }

    const boundedSiblingIds = siblingAllIds.slice(0, limits.maxSiblings);
    const boundedChildIds = targetChildIds.slice(0, limits.maxChildren);
    const boundedLinks = targetLinks.slice(0, limits.maxLinks);

    // Fetch all neighbor summaries in one batched call.
    const neighborIds = Array.from(new Set([...boundedSiblingIds, ...boundedChildIds, ...boundedLinks.map((l) => l.id)]));
    const neighborRecords = neighborIds.length > 0 ? await this.getWorkItemsBatch(neighborIds) : [];
    const neighborById = new Map(neighborRecords.map((r) => [r.id, r]));

    // Reverse ancestors so they are ordered root (Epic) -> immediate parent (Feature).
    const ancestors: WorkItemContextAncestor[] = ancestorRawList
      .reverse()
      .map((a) => toAncestor(a.id, String(a.fields['System.WorkItemType'] ?? ''), a.fields));

    const siblings: WorkItemContextSummary[] = boundedSiblingIds
      .map((sid) => neighborById.get(sid))
      .filter((r): r is WorkItemRecord => r !== undefined)
      .map((r) => toSummary(r.id, r.type, r.fields));

    const children: WorkItemContextSummary[] = boundedChildIds
      .map((cid) => neighborById.get(cid))
      .filter((r): r is WorkItemRecord => r !== undefined)
      .map((r) => toSummary(r.id, r.type, r.fields));

    const links: WorkItemContextLink[] = boundedLinks
      .map((l) => {
        const rec = neighborById.get(l.id);
        if (!rec) return null;
        return {
          relationType: l.rel,
          relationLabel: relationLabelFromType(l.rel),
          ...toSummary(rec.id, rec.type, rec.fields),
        };
      })
      .filter((x): x is WorkItemContextLink => x !== null);

    return {
      target: toTarget(
        targetRaw.id,
        typeof targetRaw.rev === 'number' ? targetRaw.rev : 1,
        String(targetRaw.fields['System.WorkItemType'] ?? ''),
        targetRaw.fields,
        targetRaw._links?.html?.href ?? null,
      ),
      ancestors,
      siblings,
      totalSiblingCount: siblingAllIds.length,
      siblingsTruncated: siblingAllIds.length > boundedSiblingIds.length,
      children,
      totalChildCount: targetChildIds.length,
      childrenTruncated: targetChildIds.length > boundedChildIds.length,
      links,
      totalLinkCount: targetLinks.length,
      linksTruncated: targetLinks.length > boundedLinks.length,
      fetchedAt: new Date().toISOString(),
    };
  }
}
