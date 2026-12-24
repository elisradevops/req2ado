import type {
  TreeContextOptions,
  WorkItemContextAncestor,
  WorkItemContextSummary,
  WorkItemContextTarget,
} from './types.js';

export const DEFAULT_TREE_CONTEXT_LIMITS = {
  maxDepth: 5,
  maxSiblings: 20,
  maxChildren: 20,
  maxLinks: 30,
} as const;

export function resolveTreeContextLimits(options?: TreeContextOptions): {
  maxDepth: number;
  maxSiblings: number;
  maxChildren: number;
  maxLinks: number;
} {
  return {
    maxDepth: options?.maxDepth ?? DEFAULT_TREE_CONTEXT_LIMITS.maxDepth,
    maxSiblings: options?.maxSiblings ?? DEFAULT_TREE_CONTEXT_LIMITS.maxSiblings,
    maxChildren: options?.maxChildren ?? DEFAULT_TREE_CONTEXT_LIMITS.maxChildren,
    maxLinks: options?.maxLinks ?? DEFAULT_TREE_CONTEXT_LIMITS.maxLinks,
  };
}

export function stripHtmlToSnippet(html: unknown, maxLength = 300): string | null {
  if (typeof html !== 'string' || !html.trim()) return null;
  const text = html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

export function parseAdoTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(';')
    .map((t) => t.trim())
    .filter(Boolean);
}

const RELATION_LABELS: Record<string, string> = {
  'System.LinkTypes.Related': 'Related',
  'System.LinkTypes.Dependency-Forward': 'Successor',
  'System.LinkTypes.Dependency-Reverse': 'Predecessor',
  'Microsoft.VSTS.Common.Affects-Forward': 'Affects',
  'Microsoft.VSTS.Common.Affects-Reverse': 'Affected By',
  'Microsoft.VSTS.Common.TestedBy-Forward': 'Tested By',
  'Microsoft.VSTS.Common.TestedBy-Reverse': 'Tests',
  'System.LinkTypes.Duplicate-Forward': 'Duplicate',
  'System.LinkTypes.Duplicate-Reverse': 'Duplicate Of',
};

export function relationLabelFromType(relationType: string): string {
  if (RELATION_LABELS[relationType]) return RELATION_LABELS[relationType];
  const lastSegment = relationType.split('.').pop() ?? relationType;
  return lastSegment.replace(/-Forward$/i, '').replace(/-Reverse$/i, ' (Reverse)');
}

export function extractWorkItemIdFromUrl(url: string | undefined): number | null {
  if (!url) return null;
  const match = /\/workItems\/(\d+)(?:[/?#]|$)/i.exec(url);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function toTarget(
  id: number,
  rev: number,
  type: string,
  fields: Record<string, unknown>,
  url?: string | null,
): WorkItemContextTarget {
  const str = (key: string): string => (typeof fields[key] === 'string' ? (fields[key] as string) : '');
  const optStr = (key: string): string | null =>
    typeof fields[key] === 'string' && (fields[key] as string).trim() ? (fields[key] as string) : null;
  return {
    id,
    rev,
    title: str('System.Title'),
    workItemType: str('System.WorkItemType') || type,
    state: str('System.State'),
    areaPath: str('System.AreaPath'),
    iterationPath: str('System.IterationPath'),
    descriptionHtml: str('System.Description'),
    acceptanceCriteriaHtml: optStr('Microsoft.VSTS.Common.AcceptanceCriteria'),
    businessImpactHtml:
      optStr('Microsoft.VSTS.CMMI.Justification') ??
      optStr('Microsoft.VSTS.CMMI.ImpactAssessmentHtml') ??
      optStr('Microsoft.VSTS.Common.ValueArea'),
    tags: parseAdoTags(fields['System.Tags']),
    url: url ?? null,
  };
}

export function toAncestor(id: number, type: string, fields: Record<string, unknown>): WorkItemContextAncestor {
  return {
    id,
    title: typeof fields['System.Title'] === 'string' ? (fields['System.Title'] as string) : '',
    workItemType: typeof fields['System.WorkItemType'] === 'string' ? (fields['System.WorkItemType'] as string) : type,
    state: typeof fields['System.State'] === 'string' ? (fields['System.State'] as string) : '',
    descriptionSnippet: stripHtmlToSnippet(fields['System.Description']),
  };
}

export function toSummary(id: number, type: string, fields: Record<string, unknown>): WorkItemContextSummary {
  return {
    id,
    title: typeof fields['System.Title'] === 'string' ? (fields['System.Title'] as string) : '',
    workItemType: typeof fields['System.WorkItemType'] === 'string' ? (fields['System.WorkItemType'] as string) : type,
    state: typeof fields['System.State'] === 'string' ? (fields['System.State'] as string) : '',
  };
}
