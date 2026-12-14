import type { AdoRequestCredential, McpClient, WorkItemTypeCategoryMap } from './mcp.client';

export type ExternalParentCategory = 'Epic' | 'Feature' | 'Requirement' | 'Other';

export interface ExternalParentAncestor {
  id: number;
  title: string;
  type: string;
}

export interface ExternalParentSummary {
  id: number;
  title: string;
  type: string;
  category: ExternalParentCategory;
  areaPath: string;
  teamProject: string;
  state: string | null;
  inSelectedAreaPath: boolean;
  eligible: boolean;
  ineligibleReason: string | null;
  ancestry: ExternalParentAncestor[];
}

export interface ResolveExternalParentResult {
  item: ExternalParentSummary | null;
  error: string | null;
}

export interface SearchExternalParentResult {
  candidates: ExternalParentSummary[];
  outOfAreaPathCount: number;
  ineligibleInScopeCount: number;
}

const DEFAULT_CATEGORIES: WorkItemTypeCategoryMap = {
  Epic: 'Epic',
  Feature: 'Feature',
  Requirement: 'Requirement',
};

const MAX_ANCESTRY_HOPS = 8;
const MAX_CANDIDATE_IDS = 25;

function teamProjectOf(fields: Record<string, string>): string {
  if (fields['System.TeamProject']) return fields['System.TeamProject'];
  const area = fields['System.AreaPath'] ?? '';
  return area ? area.split('\\')[0] : '';
}

function categoryOf(workItemType: string, categories: WorkItemTypeCategoryMap): ExternalParentCategory {
  const normalized = workItemType.trim().toLowerCase();
  if (normalized === categories.Epic.trim().toLowerCase()) return 'Epic';
  if (normalized === categories.Feature.trim().toLowerCase()) return 'Feature';
  if (normalized === categories.Requirement.trim().toLowerCase()) return 'Requirement';
  return 'Other';
}

function isAreaInScope(recordAreaPath: string, selectedAreaPath?: string): boolean {
  if (!selectedAreaPath) return true;
  const actual = recordAreaPath.trim().toLowerCase();
  const expected = selectedAreaPath.trim().toLowerCase();
  return actual === expected || actual.startsWith(`${expected}\\`);
}

function checkEligibility(
  id: number,
  workItemType: string,
  category: ExternalParentCategory,
  recordProject: string,
  targetProject: string,
  requiredChildType: string,
  categories: WorkItemTypeCategoryMap,
): { eligible: boolean; ineligibleReason: string | null } {
  if (!recordProject || recordProject.toLowerCase() !== targetProject.toLowerCase()) {
    return {
      eligible: false,
      ineligibleReason: `Work item #${id} belongs to project "${recordProject || 'unknown'}", not "${targetProject}".`,
    };
  }
  const normalizedChild = requiredChildType.trim().toLowerCase();
  const childNeedsEpicParent = normalizedChild === 'epic' || normalizedChild === categories.Epic.trim().toLowerCase();
  const childNeedsFeatureOrEpicParent =
    normalizedChild === 'feature' || normalizedChild === categories.Feature.trim().toLowerCase();

  if (childNeedsEpicParent && category !== 'Epic') {
    return {
      eligible: false,
      ineligibleReason: `Work item #${id} is a ${workItemType}, which cannot be the parent of a top-level ${categories.Epic}. Choose an eligible ${categories.Epic} work item.`,
    };
  }
  if (childNeedsFeatureOrEpicParent && category !== 'Epic' && category !== 'Feature') {
    return {
      eligible: false,
      ineligibleReason: `Work item #${id} is a ${workItemType}, which cannot contain a ${categories.Feature}.`,
    };
  }
  if (!childNeedsEpicParent && !childNeedsFeatureOrEpicParent && category !== 'Epic' && category !== 'Feature') {
    return {
      eligible: false,
      ineligibleReason: `Work item #${id} is a ${workItemType}, which cannot be a document-root parent.`,
    };
  }
  return { eligible: true, ineligibleReason: null };
}

async function resolveAncestryMap(
  mcpClient: McpClient,
  roots: { id: number; parentId: number | null }[],
  credential?: AdoRequestCredential,
): Promise<Map<number, ExternalParentAncestor[]>> {
  const byId = new Map<number, { id: number; title: string; type: string; parentId: number | null }>();
  const frontier = new Set<number>();
  for (const r of roots) {
    if (r.parentId !== null) frontier.add(r.parentId);
  }
  for (let hop = 0; hop < MAX_ANCESTRY_HOPS && frontier.size > 0; hop += 1) {
    const toFetch = [...frontier].filter((id) => !byId.has(id));
    frontier.clear();
    if (toFetch.length === 0) break;
    const batch = await mcpClient.getWorkItemsBatch(toFetch, credential);
    for (const item of batch) {
      byId.set(item.id, {
        id: item.id,
        title: item.fields['System.Title'] ?? `#${item.id}`,
        type: item.type,
        parentId: item.parentId,
      });
      if (item.parentId !== null && !byId.has(item.parentId)) {
        frontier.add(item.parentId);
      }
    }
  }
  const out = new Map<number, ExternalParentAncestor[]>();
  for (const root of roots) {
    const chain: ExternalParentAncestor[] = [];
    const seen = new Set<number>([root.id]);
    let current = root.parentId;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const node = byId.get(current);
      if (!node) break;
      chain.unshift({ id: node.id, title: node.title, type: node.type });
      current = node.parentId;
    }
    out.set(root.id, chain);
  }
  return out;
}

function toSummary(
  record: { id: number; type: string; fields: Record<string, string>; parentId: number | null },
  project: string,
  areaPath: string | undefined,
  requiredChildType: string,
  categories: WorkItemTypeCategoryMap,
  ancestry: ExternalParentAncestor[],
): ExternalParentSummary {
  const teamProject = teamProjectOf(record.fields);
  const recordArea = record.fields['System.AreaPath'] ?? '';
  const category = categoryOf(record.type, categories);
  const { eligible, ineligibleReason } = checkEligibility(
    record.id,
    record.type,
    category,
    teamProject,
    project,
    requiredChildType,
    categories,
  );
  return {
    id: record.id,
    title: record.fields['System.Title'] ?? `#${record.id}`,
    type: record.type,
    category,
    areaPath: recordArea,
    teamProject,
    state: record.fields['System.State'] ?? null,
    inSelectedAreaPath: isAreaInScope(recordArea, areaPath),
    eligible,
    ineligibleReason,
    ancestry,
  };
}

export async function resolveExternalParentById(
  mcpClient: McpClient,
  id: number,
  project: string,
  areaPath: string | undefined,
  credential?: AdoRequestCredential,
  requiredChildType: string = 'Epic',
  categoriesOverride?: WorkItemTypeCategoryMap,
): Promise<ResolveExternalParentResult> {
  const items = await mcpClient.getWorkItemsBatch([id], credential);
  const record = items.find((item) => item.id === id);
  if (!record) {
    return { item: null, error: `Work item #${id} was not found in Azure DevOps.` };
  }
  let categories = categoriesOverride;
  if (!categories) {
    try {
      categories = await mcpClient.discoverWorkItemTypeCategories(project, credential);
    } catch {
      categories = { ...DEFAULT_CATEGORIES };
    }
  }
  const ancestryMap = await resolveAncestryMap(mcpClient, [record], credential).catch(() => new Map<number, ExternalParentAncestor[]>());
  return {
    item: toSummary(record, project, areaPath, requiredChildType, categories, ancestryMap.get(record.id) ?? []),
    error: null,
  };
}

export async function searchExternalParentCandidates(
  mcpClient: McpClient,
  titleQuery: string,
  project: string,
  areaPath: string | undefined,
  credential?: AdoRequestCredential,
  requiredChildType: string = 'Epic',
  categoriesOverride?: WorkItemTypeCategoryMap,
  match: 'exact' | 'words' = 'exact',
): Promise<SearchExternalParentResult> {
  const trimmed = titleQuery.trim();
  if (!trimmed) {
    return { candidates: [], outOfAreaPathCount: 0, ineligibleInScopeCount: 0 };
  }
  // 'exact': the whole title (the file-name suggestion). 'words': the typed words anywhere in the title (the picker's search).
  const ids = await mcpClient.queryIds(match === 'words' ? { 'System.Title~': trimmed } : { 'System.Title': trimmed }, project, credential);
  if (ids.length === 0) {
    return { candidates: [], outOfAreaPathCount: 0, ineligibleInScopeCount: 0 };
  }
  let categories = categoriesOverride;
  if (!categories) {
    try {
      categories = await mcpClient.discoverWorkItemTypeCategories(project, credential);
    } catch {
      categories = { ...DEFAULT_CATEGORIES };
    }
  }
  const records = await mcpClient.getWorkItemsBatch(ids.slice(0, MAX_CANDIDATE_IDS), credential);
  const inProject = records.filter((r) => teamProjectOf(r.fields).toLowerCase() === project.toLowerCase());
  const ancestryMap = await resolveAncestryMap(mcpClient, inProject, credential).catch(() => new Map<number, ExternalParentAncestor[]>());

  const candidates: ExternalParentSummary[] = [];
  let outOfAreaPathCount = 0;
  let ineligibleInScopeCount = 0;
  for (const record of inProject) {
    const summary = toSummary(record, project, areaPath, requiredChildType, categories, ancestryMap.get(record.id) ?? []);
    if (!summary.inSelectedAreaPath) {
      if (summary.eligible) outOfAreaPathCount += 1;
      continue;
    }
    if (!summary.eligible) {
      ineligibleInScopeCount += 1;
      continue;
    }
    candidates.push(summary);
  }
  // Exact title matches first, then exact Area Path matches before sub-area paths, then lowest id.
  candidates.sort((a, b) => {
    const aExactTitle = a.title.trim() === trimmed ? 0 : 1;
    const bExactTitle = b.title.trim() === trimmed ? 0 : 1;
    if (aExactTitle !== bExactTitle) return aExactTitle - bExactTitle;
    if (areaPath) {
      const aExactArea = a.areaPath.trim().toLowerCase() === areaPath.trim().toLowerCase() ? 0 : 1;
      const bExactArea = b.areaPath.trim().toLowerCase() === areaPath.trim().toLowerCase() ? 0 : 1;
      if (aExactArea !== bExactArea) return aExactArea - bExactArea;
    }
    return a.id - b.id;
  });
  return { candidates, outOfAreaPathCount, ineligibleInScopeCount };
}
