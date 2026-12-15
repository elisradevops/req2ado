import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { KbFileDetailPane } from './KbFileDetailPane';
import type { FolderTreeEntry } from '../api/kb';

const ENTRY: FolderTreeEntry = {
  id: 'std', name: 'std.pdf', mimeType: null, sizeBytes: 1024, isFolder: false, driveId: null, alreadyIngested: false, ingestedDocumentId: null, downloadUrl: 'https://dl/std',
};

function renderPane(entry: FolderTreeEntry): void {
  render(
    <KbFileDetailPane
      entry={entry} ingested={false} chunkCount={null} isIngesting={false} alwaysInclude={false} isUpdatingMode={false}
      onToggleAlwaysInclude={vi.fn()} onIngest={vi.fn()} onRequestRemove={vi.fn()}
    />,
  );
}

describe('KbFileDetailPane beside the organisation knowledge base', () => {
  it("says jobs already use a file the organisation's holds, and offers no add", () => {
    renderPane({ ...ENTRY, inOrganisation: true });
    const chip = screen.getByTitle("In the organisation's knowledge base");
    expect(chip).toHaveTextContent("Organisation's knowledge base");
    expect(chip).toHaveClass('whitespace-nowrap');
    expect(screen.getByText(/every With AI review job already uses it/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add to knowledge base/i })).toBeNull();
  });

  it('offers to add any other file, as before', () => {
    renderPane(ENTRY);
    expect(screen.getByRole('button', { name: /add to knowledge base/i })).toBeInTheDocument();
  });
});
