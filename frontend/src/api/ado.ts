import { httpClient } from './httpClient';
import { getFreshAdoAccessToken } from '../lib/adoSdk';

export interface AreaPathNode {
  path: string;
  children: AreaPathNode[];
}

export interface AdoProject {
  id: string;
  name: string;
}

// No credential is passed here -- the orchestrator resolves the caller's
// ADO PAT server-side from the credential vault, keyed by the session
// cookie's userId (see CredentialVaultService/AdoCredentialResolver).
// httpClient already sends the session cookie (withCredentials: true).

export interface AdoStatus {
  // `invalid`: Azure DevOps refused the saved credential (only a new token helps); `unreachable`: no usable answer.
  status: 'not_configured' | 'valid' | 'invalid' | 'unreachable';
}

export async function getAdoStatus(): Promise<AdoStatus> {
  const response = await httpClient.get<AdoStatus>('/ado/status');
  return response.data;
}

/** The project's work-item types as Azure DevOps draws them, and the real names standing for Epic, Feature and Requirement. Best effort: the
 * server answers an empty catalog when it cannot read them, and the badges keep their built-in icons. */
export async function getWorkItemTypes(
  project: string,
): Promise<{ catalog: Record<string, WorkItemTypeCatalogEntry>; labels: Record<'Epic' | 'Feature' | 'Requirement', string> }> {
  const response = await httpClient.get('/ado/work-item-types', { params: { project } });
  return response.data;
}

/** Whether this Azure DevOps has the Affects link type (CMMI-based processes do). `null`: it could not be read, so the page claims neither. */
export async function getAffectsLink(project: string, signal?: AbortSignal): Promise<boolean | null> {
  try {
    const response = await httpClient.get<{ available: boolean | null }>('/ado/affects-link', { params: { project }, ...(signal ? { signal } : {}) });
    return response.data.available;
  } catch {
    return null;
  }
}

export async function getAreaPaths(depth: number, project?: string): Promise<AreaPathNode> {
  const response = await httpClient.get<AreaPathNode>('/ado/area-paths', {
    params: { depth, ...(project ? { project } : {}) },
  });
  return response.data;
}

export async function getProjects(): Promise<AdoProject[]> {
  const response = await httpClient.get<AdoProject[]>('/ado/projects');
  return response.data;
}

export async function getIterationPaths(depth: number, project?: string): Promise<AreaPathNode> {
  const response = await httpClient.get<AreaPathNode>('/ado/iteration-paths', {
    params: { depth, ...(project ? { project } : {}) },
  });
  return response.data;
}

export async function getStates(workItemType: string, project?: string): Promise<string[]> {
  const response = await httpClient.get<string[]>('/ado/states', {
    params: { workItemType, ...(project ? { project } : {}) },
  });
  return response.data;
}

export interface WorkItemTypeCatalogEntry {
  color: string;
  // A ready-to-use `data:image/svg+xml;base64,...` URL, resolved entirely
  // server-side (real ADO type discovery + icon bytes, see orchestrator's
  // WorkItemTypeCatalogService) and embedded directly in GET /jobs/:id's
  // own response (JobDetail.tsx) -- there is no separate frontend request
  // for this at all.
  iconDataUrl: string;
}

export interface ExternalParentAncestor {
  id: number;
  title: string;
  type: string;
}

export interface ExternalParentCandidate {
  id: number;
  title: string;
  type: string;
  category: 'Epic' | 'Feature' | 'Requirement' | 'Other';
  areaPath: string;
  teamProject: string;
  state: string | null;
  inSelectedAreaPath: boolean;
  eligible: boolean;
  ineligibleReason: string | null;
  ancestry: ExternalParentAncestor[];
}

export interface ParentLookupResponse {
  mode: 'id' | 'title';
  item?: ExternalParentCandidate | null;
  error?: string | null;
  candidates?: ExternalParentCandidate[];
  outOfAreaPathCount?: number;
  ineligibleInScopeCount?: number;
}

export async function lookupParentWorkItems(
  params: { project: string; areaPath?: string; id?: number; title?: string; match?: 'exact' | 'words' },
  signal?: AbortSignal,
): Promise<ParentLookupResponse> {
  const response = await httpClient.get<ParentLookupResponse>('/ado/parent-lookup', {
    params: {
      project: params.project,
      ...(params.areaPath ? { areaPath: params.areaPath } : {}),
      ...(params.id !== undefined ? { id: String(params.id) } : {}),
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.match ? { match: params.match } : {}),
    },
    signal,
  });
  return response.data;
}

export interface RequirementFieldDescriptor {
  referenceName: string;
  allowedValues: string[];
}

// What the chosen project offers, read before any work on the document (orchestrator target-profile.ts): where the business impact may go
// on the Requirement type, and the always-required fields req2ado does not fill.
export interface BusinessImpactOption {
  referenceName: string;
  name: string;
  framing: 'justification' | 'impact_assessment';
}

export interface TargetProfile {
  project: string;
  types: Record<'Epic' | 'Feature' | 'Requirement', string>;
  businessImpact: { options: BusinessImpactOption[]; chosen: BusinessImpactOption | null };
  requiredGaps: { category: 'Epic' | 'Feature' | 'Requirement'; type: string; referenceName: string; name: string }[];
}

export async function getTargetProfile(project: string, signal?: AbortSignal): Promise<TargetProfile | null> {
  const response = await httpClient.get('/ado/target-profile', { params: { project }, signal });
  return response.data ?? null;
}

export async function getRequirementFields(
  project: string,
  signal?: AbortSignal,
): Promise<{ requirementType: RequirementFieldDescriptor | null; discipline: RequirementFieldDescriptor | null }> {
  const response = await httpClient.get('/ado/requirement-fields', {
    params: { project },
    signal,
  });
  return response.data;
}

export interface WorkItemContextTarget {
  id: number;
  rev: number;
  title: string;
  workItemType: string;
  state: string;
  areaPath: string;
  iterationPath: string;
  descriptionHtml: string;
  acceptanceCriteriaHtml?: string | null;
  businessImpactHtml?: string | null;
  tags: string[];
  url?: string | null;
}

export interface WorkItemContextAncestor {
  id: number;
  title: string;
  workItemType: string;
  state: string;
  descriptionSnippet?: string | null;
}

export interface WorkItemContextSummary {
  id: number;
  title: string;
  workItemType: string;
  state: string;
}

export interface WorkItemContextLink {
  relationType: string;
  relationLabel: string;
  id: number;
  title: string;
  workItemType: string;
  state: string;
}

export interface WorkItemTreeContext {
  target: WorkItemContextTarget;
  ancestors: WorkItemContextAncestor[];
  siblings: WorkItemContextSummary[];
  totalSiblingCount: number;
  siblingsTruncated: boolean;
  children: WorkItemContextSummary[];
  totalChildCount: number;
  childrenTruncated: boolean;
  links: WorkItemContextLink[];
  totalLinkCount: number;
  linksTruncated: boolean;
  fetchedAt: string;
}

export async function getWorkItemTreeContext(
  id: number,
  options?: { maxDepth?: number; maxSiblings?: number; maxChildren?: number; maxLinks?: number },
  signal?: AbortSignal,
): Promise<WorkItemTreeContext> {
  const freshToken = await getFreshAdoAccessToken();
  const response = await httpClient.get<WorkItemTreeContext>(`/ado/work-items/${id}/context`, {
    params: options,
    ...(freshToken ? { headers: { 'X-Ado-Access-Token': freshToken } } : {}),
    ...(signal ? { signal } : {}),
  });
  return response.data;
}
