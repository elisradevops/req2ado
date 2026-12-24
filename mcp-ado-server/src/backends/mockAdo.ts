import Database from 'better-sqlite3';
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
import { SEED_LINK_TYPES, type AdoLinkType } from '../domain/adoLinkTypes.js';
import {
  relationLabelFromType,
  resolveTreeContextLimits,
  toAncestor,
  toSummary,
  toTarget,
} from './treeContextHelpers.js';

/**
 * SQLite-backed ADO stand-in for off-network development and tests.
 * Schema is intentionally flat: one row per work item, fields as a JSON blob,
 * parent_id nullable for the hierarchy link. Good enough to exercise the same
 * MCP tool contract the real ADO REST backend will fulfill in Phase 7.
 */
export class MockAdoBackend implements AdoBackend {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        fields TEXT NOT NULL,
        parent_id INTEGER
      );
      CREATE TABLE IF NOT EXISTS work_item_links (
        from_id INTEGER NOT NULL,
        to_id INTEGER NOT NULL,
        relation_type TEXT NOT NULL
      );
    `);
  }

  async ping(): Promise<{ ok: true; backend: 'mock' }> {
    return { ok: true, backend: 'mock' };
  }

  async createWorkItem(input: CreateWorkItemInput, _project?: string): Promise<WorkItemRecord> {
    const stmt = this.db.prepare(
      'INSERT INTO work_items (type, fields, parent_id) VALUES (?, ?, NULL)',
    );
    const result = stmt.run(input.type, JSON.stringify(input.fields));
    return { id: Number(result.lastInsertRowid), type: input.type, fields: input.fields, parentId: null };
  }

  async getWorkItem(id: number): Promise<WorkItemRecord | null> {
    const row = this.db
      .prepare('SELECT id, type, fields, parent_id as parentId FROM work_items WHERE id = ?')
      .get(id) as { id: number; type: string; fields: string; parentId: number | null } | undefined;
    if (!row) return null;
    return { id: row.id, type: row.type, fields: JSON.parse(row.fields), parentId: row.parentId };
  }

  async getWorkItemsBatch(ids: number[]): Promise<WorkItemRecord[]> {
    const results = await Promise.all(ids.map((id) => this.getWorkItem(id)));
    return results.filter((item): item is WorkItemRecord => item !== null);
  }

  async linkParentChild(childId: number, parentId: number): Promise<void> {
    this.db.prepare('UPDATE work_items SET parent_id = ? WHERE id = ?').run(parentId, childId);
  }

  async linkWorkItems(fromId: number, toId: number, referenceName: string): Promise<void> {
    this.db
      .prepare('INSERT INTO work_item_links (from_id, to_id, relation_type) VALUES (?, ?, ?)')
      .run(fromId, toId, referenceName);
  }

  async uploadAttachment(
    _workItemId: number,
    _fileName: string,
    _dataBase64: string,
    _mimeType: string,
    _project?: string,
  ): Promise<void> {
    // No-op, same reasoning as linkWorkItems above -- the mock's flat schema
    // has nowhere to record an attachment relation.
  }

  async queryIds(fieldMatch: Record<string, string>, project?: string): Promise<number[]> {
    // System.AreaPath mirrors realAdo.ts's buildWiqlQuery: UNDER (subtree
    // match), not exact equality; System.Title matches case-insensitively like
    // ADO WIQL `=`; and when `project` is supplied, results are scoped to that
    // project via System.TeamProject or the leading segment of System.AreaPath.
    const rows = this.db.prepare('SELECT id, fields FROM work_items').all() as { id: number; fields: string }[];
    return rows
      .filter((row) => {
        const fields = JSON.parse(row.fields) as Record<string, string>;
        if (project) {
          const itemProject =
            fields['System.TeamProject'] ?? (fields['System.AreaPath'] ? fields['System.AreaPath'].split('\\')[0] : undefined);
          if (itemProject && itemProject.toLowerCase() !== project.toLowerCase()) {
            return false;
          }
        }
        return Object.entries(fieldMatch).every(([key, value]) => {
          if (key === 'System.AreaPath') {
            const actual = fields[key];
            return actual === value || (actual?.startsWith(`${value}\\`) ?? false);
          }
          if (key === 'System.Title~') {
            return (fields['System.Title'] ?? '').toLowerCase().includes(value.toLowerCase());
          }
          if (key === 'System.Title') {
            return (fields[key] ?? '').toLowerCase() === value.toLowerCase();
          }
          return fields[key] === value;
        });
      })
      .map((row) => row.id);
  }

  async searchWorkItems(query: SearchWorkItemsQuery): Promise<number[]> {
    // Mirrors realAdo.ts buildSearchQuery: project, types (any of), area subtree, every title word (case-insensitive), or the exact
    // title; the newest item first (the mock has no change date: the highest id stands in for it), at most `top`.
    const lower = (v: string | undefined) => (v ?? '').toLowerCase();
    const types = new Set((query.types ?? []).map(lower));
    const area = lower(query.areaPath);
    const rows = this.db.prepare('SELECT id, type, fields FROM work_items ORDER BY id DESC').all() as { id: number; type: string; fields: string }[];
    return rows
      .filter((row) => {
        const fields = JSON.parse(row.fields) as Record<string, string>;
        const itemProject = fields['System.TeamProject'] ?? (fields['System.AreaPath'] ?? '').split('\\')[0];
        if (lower(itemProject) !== lower(query.project)) return false;
        if (types.size && !types.has(lower(row.type))) return false;
        const itemArea = lower(fields['System.AreaPath']);
        if (area && itemArea !== area && !itemArea.startsWith(`${area}\\`)) return false;
        const title = lower(fields['System.Title']);
        if (query.titleEquals !== undefined && title !== lower(query.titleEquals)) return false;
        return (query.titleWords ?? []).every((word) => title.includes(lower(word)));
      })
      .slice(0, query.top)
      .map((row) => row.id);
  }

  async setFields(id: number, fields: Record<string, string>): Promise<void> {
    const existing = this.db.prepare('SELECT fields FROM work_items WHERE id = ?').get(id) as
      | { fields: string }
      | undefined;
    if (!existing) return;
    const merged = { ...JSON.parse(existing.fields), ...fields };
    this.db.prepare('UPDATE work_items SET fields = ? WHERE id = ?').run(JSON.stringify(merged), id);
  }

  async setFieldIfEmpty(id: number, field: string, value: string): Promise<'filled' | 'already_set' | 'conflict'> {
    const existing = this.db.prepare('SELECT fields FROM work_items WHERE id = ?').get(id) as { fields: string } | undefined;
    if (!existing) throw new Error(`work item ${id} not found`);
    const fields = JSON.parse(existing.fields) as Record<string, string>;
    if ((fields[field] ?? '').trim() !== '') return 'already_set';
    this.db.prepare('UPDATE work_items SET fields = ? WHERE id = ?').run(JSON.stringify({ ...fields, [field]: value }), id);
    return 'filled';
  }

  async discoverFields(_workItemType: string, _project?: string): Promise<string[]> {
    // Hardcoded, realistic field set for off-network dev/tests — good enough
    // to exercise the Customer ID candidate-matching logic without a real
    // ADO server. Includes one of the three real candidate names so callers
    // can test the "found" path against the mock.
    return [
      'System.Title',
      'System.Description',
      'System.State',
      'System.AreaPath',
      'Microsoft.VSTS.CMMI.RequirementType',
      'Custom.CustomerId',
    ];
  }

  async discoverFieldsDetailed(workItemType: string, _project?: string): Promise<AdoFieldDescriptor[]> {
    // Same field set as discoverFields, plus realistic picklist metadata for
    // the one field that actually has any (Microsoft.VSTS.CMMI.
    // RequirementType) -- the real 9-value CMMI taxonomy, confirmed against
    // Microsoft's own docs, good enough to exercise the mapping/priority
    // logic without a real ADO server.
    const names = await this.discoverFields(workItemType);
    return names.map((referenceName) => {
      if (referenceName === 'Microsoft.VSTS.CMMI.RequirementType') {
        return {
          referenceName,
          allowedValues: [
            'Business Objective',
            'Feature',
            'Functional',
            'Interface',
            'Operational',
            'Quality of Service',
            'Safety',
            'Scenario',
            'Security',
          ],
          alwaysRequired: true,
        };
      }
      return { referenceName, allowedValues: [], alwaysRequired: false };
    });
  }

  async discoverFieldTypes(_project?: string): Promise<AdoFieldType[]> {
    // The data types of the mock's own field set (see discoverFields), as the real collection reports them.
    const types: Record<string, string> = {
      'System.Title': 'string',
      'System.Description': 'html',
      'System.State': 'string',
      'System.AreaPath': 'treePath',
      'Microsoft.VSTS.CMMI.RequirementType': 'string',
      'Custom.CustomerId': 'string',
    };
    return Object.entries(types).map(([referenceName, type]) => ({ referenceName, name: referenceName.split('.').pop()!, type, readOnly: false }));
  }

  async readAreaPaths(_depth: number, _project?: string): Promise<AreaPathNode> {
    return {
      path: 'Project',
      children: [
        { path: 'Project\\Frontend', children: [] },
        { path: 'Project\\Backend', children: [] },
      ],
    };
  }

  async readIterationPaths(_depth: number, _project?: string): Promise<AreaPathNode> {
    return {
      path: 'Project',
      children: [
        { path: 'Project\\Sprint 1', children: [] },
        { path: 'Project\\Sprint 2', children: [] },
      ],
    };
  }

  async readStates(_workItemType: string, _project?: string): Promise<string[]> {
    return ['Proposed', 'Active', 'Resolved', 'Closed'];
  }

  async discoverWorkItemTypeCategories(_project?: string): Promise<WorkItemTypeCategoryMap> {
    // CMMI-shaped mock (matches discoverWorkItemTypes' own mock types
    // above) -- good enough to exercise the tool contract off-network;
    // Agile/Scrum-shaped resolution only matters against a real ADO
    // process template, which only the real backend can actually reflect.
    return { Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' };
  }

  async discoverProjects(): Promise<AdoProject[]> {
    return [
      { id: '1', name: 'Project' },
      { id: '2', name: 'OtherProject' },
    ];
  }

  async discoverWorkItemTypes(_project?: string): Promise<WorkItemTypeDefinition[]> {
    // Matches the frontend's pre-existing hardcoded fallback colors so a
    // dev/mock run and the eventual real-ADO run render identically for
    // these three types.
    return [
      { name: 'Epic', color: 'FF7B00', icon: { id: 'icon_crown', url: '' } },
      { name: 'Feature', color: '773B93', icon: { id: 'icon_trophy_award', url: '' } },
      { name: 'Requirement', color: '009CCC', icon: { id: 'icon_book', url: '' } },
    ];
  }

  async getWorkItemIcon(_iconId: string, color: string): Promise<WorkItemIcon> {
    // Deterministic tiny colored square SVG -- good enough to exercise the
    // real proxy/decode/render path (content-type, base64 round trip, <img>
    // display) without a real ADO server's icon set.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" rx="3" fill="#${color}"/></svg>`;
    return { contentType: 'image/svg+xml', dataBase64: Buffer.from(svg, 'utf-8').toString('base64') };
  }

  async discoverLinkTypes(_project?: string): Promise<AdoLinkType[]> {
    return SEED_LINK_TYPES;
  }

  async getWorkItemTreeContext(id: number, options?: TreeContextOptions): Promise<WorkItemTreeContext | null> {
    const limits = resolveTreeContextLimits(options);
    const targetRecord = await this.getWorkItem(id);
    if (!targetRecord) return null;

    // Walk ancestors upward, guarding against cycles.
    const ancestorRecords: WorkItemRecord[] = [];
    const visited = new Set<number>([id]);
    let cursorParentId = targetRecord.parentId;
    while (cursorParentId !== null && ancestorRecords.length < limits.maxDepth && !visited.has(cursorParentId)) {
      visited.add(cursorParentId);
      const parentRec = await this.getWorkItem(cursorParentId);
      if (!parentRec) break;
      ancestorRecords.push(parentRec);
      cursorParentId = parentRec.parentId;
    }

    const ancestors: WorkItemContextAncestor[] = ancestorRecords
      .reverse()
      .map((r) => toAncestor(r.id, r.type, r.fields));

    // Siblings under immediate parent.
    let siblingRows: { id: number; type: string; fields: string }[] = [];
    if (targetRecord.parentId !== null) {
      siblingRows = this.db
        .prepare('SELECT id, type, fields FROM work_items WHERE parent_id = ? AND id != ? ORDER BY id ASC')
        .all(targetRecord.parentId, id) as { id: number; type: string; fields: string }[];
    }
    const siblings: WorkItemContextSummary[] = siblingRows
      .slice(0, limits.maxSiblings)
      .map((r) => toSummary(r.id, r.type, JSON.parse(r.fields)));

    // Direct children.
    const childRows = this.db
      .prepare('SELECT id, type, fields FROM work_items WHERE parent_id = ? ORDER BY id ASC')
      .all(id) as { id: number; type: string; fields: string }[];
    const children: WorkItemContextSummary[] = childRows
      .slice(0, limits.maxChildren)
      .map((r) => toSummary(r.id, r.type, JSON.parse(r.fields)));

    // Non-hierarchy trace/related links.
    const linkRows = this.db
      .prepare('SELECT to_id as toId, relation_type as relationType FROM work_item_links WHERE from_id = ?')
      .all(id) as { toId: number; relationType: string }[];
    const boundedLinkRows = linkRows.slice(0, limits.maxLinks);
    const links: WorkItemContextLink[] = [];
    for (const row of boundedLinkRows) {
      const rec = await this.getWorkItem(row.toId);
      if (!rec) continue;
      links.push({
        relationType: row.relationType,
        relationLabel: relationLabelFromType(row.relationType),
        ...toSummary(rec.id, rec.type, rec.fields),
      });
    }

    return {
      target: toTarget(targetRecord.id, 1, targetRecord.type, targetRecord.fields, null),
      ancestors,
      siblings,
      totalSiblingCount: siblingRows.length,
      siblingsTruncated: siblingRows.length > siblings.length,
      children,
      totalChildCount: childRows.length,
      childrenTruncated: childRows.length > children.length,
      links,
      totalLinkCount: linkRows.length,
      linksTruncated: linkRows.length > boundedLinkRows.length,
      fetchedAt: new Date().toISOString(),
    };
  }
}
