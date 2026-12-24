/* eslint-disable */
/**
 * This file was automatically generated from shared/schemas/work-item-tree-context.schema.json.
 * DO NOT EDIT — run `pnpm --filter @req2ado/shared-ts generate` instead.
 */

/**
 * Read-only Azure DevOps work item and its bounded tree neighborhood (ancestors, siblings, children, and trace/related links). Single source of truth for improving existing ADO Requirements; TS types are generated via `pnpm --filter @req2ado/shared-ts generate`.
 */
export interface WorkItemTreeContext {
  target: WorkItemContextTarget;
  /**
   * Ordered from top-most ancestor (e.g. Epic) down to immediate parent (e.g. Feature).
   */
  ancestors: WorkItemContextAncestor[];
  /**
   * Bounded list of sibling work items under the same immediate parent (excluding target).
   */
  siblings: WorkItemContextSummary[];
  totalSiblingCount: number;
  siblingsTruncated: boolean;
  /**
   * Bounded list of direct child work items.
   */
  children: WorkItemContextSummary[];
  totalChildCount: number;
  childrenTruncated: boolean;
  /**
   * Bounded list of non-hierarchy trace/related work-item links (e.g. Affects, Related, Tests).
   */
  links: WorkItemContextLink[];
  totalLinkCount: number;
  linksTruncated: boolean;
  /**
   * ISO-8601 UTC timestamp when this context snapshot was read from ADO.
   */
  fetchedAt: string;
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
