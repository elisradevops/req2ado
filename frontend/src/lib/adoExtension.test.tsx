import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { deriveNamesFromUrl, normalizeCollectionUri } from './adoSdk';
import { clearSessionBearerToken, getSessionBearerToken, setSessionBearerToken } from '../api/authTransport';
import { useAdoContextStore } from '../store/adoContextStore';
import { AppShell } from '../components/AppShell';
import { ImproveRequirementPreview } from '../pages/ImproveRequirementPreview';
import * as adoApi from '../api/ado';

vi.mock('../store/connectionStatusStore', async () => {
  const actual = await vi.importActual<typeof import('../store/connectionStatusStore')>('../store/connectionStatusStore');
  return {
    ...actual,
    startConnectionStatusPolling: () => () => {},
  };
});

describe('ADO extension SDK helpers & transport', () => {
  afterEach(() => {
    clearSessionBearerToken();
    useAdoContextStore.setState({ isAdo: false, ready: false, collectionUri: null, project: null, error: null });
    vi.restoreAllMocks();
  });

  it('derives collection and project names from on-prem TFS and cloud ADO URLs', () => {
    expect(deriveNamesFromUrl('https://tfs.corp.local/tfs/DefaultCollection/Avionics/_apps/hub/elisradeveops.req2ado')).toEqual({
      collectionName: 'DefaultCollection',
      projectName: 'Avionics',
    });
    expect(deriveNamesFromUrl('https://dev.azure.com/MyOrg/MyProject/_apps/hub/x')).toEqual({
      collectionName: 'MyOrg',
      projectName: 'MyProject',
    });
  });

  it('normalizes collection URI by stripping trailing project segment', () => {
    expect(normalizeCollectionUri('https://tfs.corp.local/tfs/DefaultCollection/Avionics/', 'DefaultCollection', 'Avionics')).toBe(
      'https://tfs.corp.local/tfs/DefaultCollection',
    );
  });

  it('stores and clears in-memory session bearer token', () => {
    expect(getSessionBearerToken()).toBeNull();
    setSessionBearerToken('sess-token-1');
    expect(getSessionBearerToken()).toBe('sess-token-1');
    clearSessionBearerToken();
    expect(getSessionBearerToken()).toBeNull();
  });

  it('renders Option A compact top-bar shell in ADO mode without the 220px left rail', () => {
    useAdoContextStore.setState({
      isAdo: true,
      ready: true,
      collectionUri: 'https://tfs.corp.local/DefaultCollection',
      project: { id: 'p1', name: 'Avionics-SysEng' },
      error: null,
    });
    render(
      <MemoryRouter initialEntries={['/jobs']}>
        <AppShell>
          <div>Body Content</div>
        </AppShell>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('ado-compact-shell')).toBeInTheDocument();
    expect(screen.queryByTestId('app-rail')).not.toBeInTheDocument();
    expect(screen.getByText('Avionics-SysEng')).toBeInTheDocument();
    expect(screen.getByText('Body Content')).toBeInTheDocument();
  });

  it('renders ImproveRequirementPreview with ancestors, target details, siblings, and trace links', async () => {
    vi.spyOn(adoApi, 'getWorkItemTreeContext').mockResolvedValue({
      target: {
        id: 3023,
        rev: 4,
        title: 'Bus Latency Bound',
        workItemType: 'Requirement',
        state: 'Proposed',
        areaPath: 'Avionics\\Bus',
        iterationPath: 'Avionics\\Sprint 1',
        descriptionHtml: '<p>Shall transmit within 15 ms.</p>',
        acceptanceCriteriaHtml: '<p>99th percentile &lt; 15 ms</p>',
        businessImpactHtml: null,
        tags: ['safety', 'timing'],
        url: 'https://tfs.corp.local/Avionics/_workitems/edit/3023',
      },
      ancestors: [
        { id: 100, title: 'Telemetry Epic', workItemType: 'Epic', state: 'Active', descriptionSnippet: 'Top epic' },
        { id: 200, title: 'Frame Timing', workItemType: 'Feature', state: 'Active', descriptionSnippet: 'Timing constraints' },
      ],
      siblings: [{ id: 3024, title: 'CRC Recovery', workItemType: 'Requirement', state: 'Active' }],
      totalSiblingCount: 3,
      siblingsTruncated: true,
      children: [],
      totalChildCount: 0,
      childrenTruncated: false,
      links: [
        {
          relationType: 'Microsoft.VSTS.Common.Affects-Forward',
          relationLabel: 'Affects',
          id: 4001,
          title: 'Downstream Logger',
          workItemType: 'Requirement',
          state: 'Active',
        },
      ],
      totalLinkCount: 1,
      linksTruncated: false,
      fetchedAt: '2026-12-24T15:00:00.000Z',
    });

    render(
      <MemoryRouter initialEntries={['/improve/3023']}>
        <Routes>
          <Route path="/improve/:workItemId" element={<ImproveRequirementPreview />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('improve-requirement-preview')).toBeInTheDocument());
    expect(screen.getByText('Bus Latency Bound')).toBeInTheDocument();
    expect(screen.getByText('Shall transmit within 15 ms.')).toBeInTheDocument();
    expect(screen.getAllByText('Telemetry Epic').length).toBeGreaterThan(0);
    expect(screen.getByText('CRC Recovery')).toBeInTheDocument();
    expect(screen.getByText('showing 1')).toBeInTheDocument();
    expect(screen.getByText('Downstream Logger')).toBeInTheDocument();
  });
});
