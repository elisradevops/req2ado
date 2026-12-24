import { describe, expect, it } from 'vitest';
import { buildAdoAuthHeader, buildBasicAuthHeader } from '../src/auth/patAuth.js';
import { MockAdoBackend } from '../src/backends/mockAdo.js';

describe('buildAdoAuthHeader', () => {
  it('defaults to HTTP Basic auth for PATs', () => {
    expect(buildAdoAuthHeader({ pat: 'my-pat' })).toBe(buildBasicAuthHeader('my-pat'));
    expect(buildAdoAuthHeader({ pat: 'my-pat', authType: 'pat' })).toBe(buildBasicAuthHeader('my-pat'));
  });

  it('emits Bearer auth when authType is bearer or token is prefixed', () => {
    expect(buildAdoAuthHeader({ pat: 'jwt-token', authType: 'bearer' })).toBe('Bearer jwt-token');
    expect(buildAdoAuthHeader({ pat: 'Bearer jwt-token', authType: 'bearer' })).toBe('Bearer jwt-token');
    expect(buildAdoAuthHeader({ pat: 'Bearer jwt-token' })).toBe('Bearer jwt-token');
  });
});

describe('MockAdoBackend.getWorkItemTreeContext', () => {
  it('returns null for an unknown work item id', async () => {
    const backend = new MockAdoBackend(':memory:');
    expect(await backend.getWorkItemTreeContext(9999)).toBeNull();
  });

  it('assembles ancestors (root -> parent), siblings, children, trace links, and truncation flags', async () => {
    const backend = new MockAdoBackend(':memory:');
    const epic = await backend.createWorkItem({
      type: 'Epic',
      fields: { 'System.Title': 'Telemetry Epic', 'System.State': 'Active', 'System.Description': '<p>Top level <b>epic</b></p>' },
    });
    const feature = await backend.createWorkItem({
      type: 'Feature',
      fields: { 'System.Title': 'Frame Timing Feature', 'System.State': 'Active', 'System.Description': '<div>Timing constraints</div>' },
    });
    await backend.linkParentChild(feature.id, epic.id);

    const target = await backend.createWorkItem({
      type: 'Requirement',
      fields: {
        'System.Title': 'Bus Latency Bound',
        'System.State': 'Proposed',
        'System.AreaPath': 'Avionics\\Bus',
        'System.IterationPath': 'Avionics\\Sprint 1',
        'System.Description': '<p>Shall transmit within 15 ms.</p>',
        'Microsoft.VSTS.Common.AcceptanceCriteria': '<p>99th percentile &lt; 15 ms</p>',
        'System.Tags': 'safety; timing',
      },
    });
    await backend.linkParentChild(target.id, feature.id);

    const sibling1 = await backend.createWorkItem({
      type: 'Requirement',
      fields: { 'System.Title': 'CRC Recovery', 'System.State': 'Active' },
    });
    const sibling2 = await backend.createWorkItem({
      type: 'Requirement',
      fields: { 'System.Title': 'Watchdog Reset', 'System.State': 'Proposed' },
    });
    await backend.linkParentChild(sibling1.id, feature.id);
    await backend.linkParentChild(sibling2.id, feature.id);

    const child = await backend.createWorkItem({
      type: 'Requirement',
      fields: { 'System.Title': 'Sub-requirement A', 'System.State': 'Proposed' },
    });
    await backend.linkParentChild(child.id, target.id);

    const affected = await backend.createWorkItem({
      type: 'Requirement',
      fields: { 'System.Title': 'Downstream Logger', 'System.State': 'Active' },
    });
    await backend.linkWorkItems(target.id, affected.id, 'Microsoft.VSTS.Common.Affects-Forward');

    const ctx = await backend.getWorkItemTreeContext(target.id, { maxSiblings: 1 });
    expect(ctx).not.toBeNull();
    expect(ctx!.target.id).toBe(target.id);
    expect(ctx!.target.tags).toEqual(['safety', 'timing']);
    expect(ctx!.target.acceptanceCriteriaHtml).toBe('<p>99th percentile &lt; 15 ms</p>');

    // Ancestors ordered Epic -> Feature
    expect(ctx!.ancestors.map((a) => a.title)).toEqual(['Telemetry Epic', 'Frame Timing Feature']);
    expect(ctx!.ancestors[0].descriptionSnippet).toBe('Top level epic');

    // Siblings bounded by maxSiblings: 1
    expect(ctx!.totalSiblingCount).toBe(2);
    expect(ctx!.siblingsTruncated).toBe(true);
    expect(ctx!.siblings).toHaveLength(1);
    expect(ctx!.siblings[0].title).toBe('CRC Recovery');

    // Children
    expect(ctx!.children.map((c) => c.title)).toEqual(['Sub-requirement A']);
    expect(ctx!.childrenTruncated).toBe(false);

    // Links
    expect(ctx!.links).toHaveLength(1);
    expect(ctx!.links[0]).toMatchObject({
      relationType: 'Microsoft.VSTS.Common.Affects-Forward',
      relationLabel: 'Affects',
      id: affected.id,
      title: 'Downstream Logger',
    });
  });
});
