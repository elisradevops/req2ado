import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DuplicateMatchCard } from './DuplicateMatchCard';
import * as jobsApi from '../api/jobs';

vi.mock('../api/jobs');

const proposed = { title: 'Fault logging', description: 'The system shall log faults.', customerId: 'X-1', type: 'Requirement', areaPath: 'Proj\\Area', parent: null };

beforeEach(() => {
  vi.mocked(jobsApi.readExistingItems).mockReset();
  vi.mocked(jobsApi.readExistingItems).mockResolvedValue({ items: [], missing: [] });
});

const skipped = { action: 'dedup_skip' as const, existingAdoId: 123, similarity: 0.926 };
const overridden = { action: 'create' as const, existingAdoId: null, similarity: null, duplicateOf: { existingAdoId: 123, similarity: 0.926 }, duplicateOverride: { linkTree: true, relateToExisting: false } };

function renderCard(entry: Parameters<typeof DuplicateMatchCard>[0]['entry'], props: Partial<Parameters<typeof DuplicateMatchCard>[0]> = {}) {
  const handlers = { onOverride: vi.fn().mockResolvedValue(undefined), onUndo: vi.fn().mockResolvedValue(undefined) };
  render(<DuplicateMatchCard entry={entry} jobId="job-1" proposed={proposed} orgUrl="https://dev.azure.com/org" project="Proj" canDecide {...handlers} {...props} />);
  return handlers;
}

describe('DuplicateMatchCard for an item that changed since it was written', () => {
  const changed = { action: 'reuse' as const, existingAdoId: 41, similarity: null, changedSinceWritten: true };

  it('says the match says something else now, links to it, and offers to create the item as a new one', async () => {
    const handlers = renderCard(changed);
    expect(screen.getByText(/already in azure devops, with different text/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /work item 41/i })).toHaveAttribute('href', 'https://dev.azure.com/org/Proj/_workitems/edit/41');
    expect(screen.getByText(/if this is a different requirement/i)).toBeInTheDocument();
    expect(screen.getByText(/existing item is not changed/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /create as new item/i }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Create as new item' }));
    expect(handlers.onOverride).toHaveBeenCalledWith({ linkTree: true, relateToExisting: false });
  });

  it('says nothing for an exact reuse that did not change', () => {
    const { container } = render(
      <DuplicateMatchCard entry={{ action: 'reuse', existingAdoId: 41, similarity: null }} orgUrl="https://dev.azure.com/org" project="Proj" canDecide onOverride={vi.fn()} onUndo={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('DuplicateMatchCard', () => {
  describe('an item skipped because it already exists', () => {
    it('says it already exists, links to the existing item, and says how alike they are', () => {
      renderCard(skipped);

      expect(screen.getByText(/already exists in azure devops/i)).toBeInTheDocument();
      const link = screen.getByRole('link', { name: /work item 123/i });
      expect(link).toHaveAttribute('href', 'https://dev.azure.com/org/Proj/_workitems/edit/123');
      expect(screen.getByText(/93% similar/i)).toBeInTheDocument();
    });

    it('says what will happen: not created, and the existing item is not changed', () => {
      renderCard(skipped);

      expect(screen.getByText(/will not be created/i)).toBeInTheDocument();
      expect(screen.getByText(/existing item is not changed/i)).toBeInTheDocument();
    });

    it('does not claim a similarity it does not have', () => {
      renderCard({ ...skipped, similarity: null });

      expect(screen.queryByText(/% similar/i)).toBeNull();
    });

    it('offers to create it as a new item, only while the review can still change', () => {
      renderCard(skipped, { canDecide: false });

      expect(screen.queryByRole('button', { name: /create as new item/i })).toBeNull();
    });
  });

  describe('creating it anyway', () => {
    async function open() {
      const handlers = renderCard(skipped);
      await userEvent.click(screen.getByRole('button', { name: /create as new item/i }));
      return { handlers, dialog: await screen.findByRole('dialog', { name: /create as a new item/i }) };
    }

    it('explains what it does before doing anything', async () => {
      const { handlers, dialog } = await open();

      expect(within(dialog).getByText(/new work item is created with this content/i)).toBeInTheDocument();
      expect(within(dialog).getByText(/links and attachments stay as they are/i)).toBeInTheDocument();
      expect(handlers.onOverride).not.toHaveBeenCalled();
    });

    it('offers the two optional links: into this job\'s tree (on by default) and Related to the existing item (off)', async () => {
      const { dialog } = await open();

      expect(within(dialog).getByRole('checkbox', { name: /link it into this job's tree/i })).toBeChecked();
      expect(within(dialog).getByRole('checkbox', { name: /also link it to work item 123 as related/i })).not.toBeChecked();
    });

    it('sends the defaults when confirmed as it is', async () => {
      const { handlers, dialog } = await open();

      await userEvent.click(within(dialog).getByRole('button', { name: /^create as new item$/i }));

      expect(handlers.onOverride).toHaveBeenCalledWith({ linkTree: true, relateToExisting: false });
    });

    it('sends the choices the reviewer made', async () => {
      const { handlers, dialog } = await open();
      await userEvent.click(within(dialog).getByRole('checkbox', { name: /link it into this job's tree/i }));
      await userEvent.click(within(dialog).getByRole('checkbox', { name: /also link it to work item 123 as related/i }));

      await userEvent.click(within(dialog).getByRole('button', { name: /^create as new item$/i }));

      expect(handlers.onOverride).toHaveBeenCalledWith({ linkTree: false, relateToExisting: true });
    });

    it('does nothing when cancelled', async () => {
      const { handlers, dialog } = await open();

      await userEvent.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

      expect(handlers.onOverride).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('stays open and says so when the server refuses, so the reviewer can try again', async () => {
      const handlers = renderCard(skipped);
      handlers.onOverride.mockRejectedValue(new Error('nope'));
      await userEvent.click(screen.getByRole('button', { name: /create as new item/i }));
      const dialog = await screen.findByRole('dialog');

      await userEvent.click(within(dialog).getByRole('button', { name: /^create as new item$/i }));

      expect(await within(dialog).findByText(/could not create it as a new item/i)).toBeInTheDocument();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });

  describe('an item created although it matched', () => {
    it('says it will be created as a new item, what it matched, and that the match is not changed', () => {
      renderCard(overridden);

      expect(screen.getByText(/will be created as a new item/i)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /work item 123/i })).toBeInTheDocument();
      expect(screen.getByText(/93% similar/i)).toBeInTheDocument();
      expect(screen.getByText(/existing item is not changed/i)).toBeInTheDocument();
    });

    it('says which links were chosen, in words', () => {
      renderCard({ ...overridden, duplicateOverride: { linkTree: false, relateToExisting: true } });

      expect(screen.getByText(/not linked into this job's tree/i)).toBeInTheDocument();
      expect(screen.getByText(/related to work item 123/i)).toBeInTheDocument();
    });

    it('can be undone, which puts the skip back', async () => {
      const { onUndo } = renderCard(overridden);

      await userEvent.click(screen.getByRole('button', { name: /undo/i }));

      expect(onUndo).toHaveBeenCalled();
    });

    it('cannot be undone once the review is closed', () => {
      renderCard(overridden, { canDecide: false });

      expect(screen.queryByRole('button', { name: /undo/i })).toBeNull();
    });
  });

  it('shows nothing for an item that has no match', () => {
    const { container } = render(<DuplicateMatchCard entry={{ action: 'create', existingAdoId: null, similarity: null }} orgUrl={null} canDecide onOverride={vi.fn()} onUndo={vi.fn()} />);

    expect(container).toBeEmptyDOMElement();
  });
});


describe('DuplicateMatchCard: a proposed skip needs the reviewer\'s approval', () => {
  it('says the skip is only proposed, and that Write waits for a decision', () => {
    renderCard(skipped, { onApproveSkip: vi.fn() });
    expect(screen.getByText(/proposed skip/i)).toBeInTheDocument();
    expect(screen.getByText(/until you decide, write is blocked/i)).toBeInTheDocument();
  });

  it('approves the skip, and once approved offers to take the approval back', async () => {
    const onApproveSkip = vi.fn().mockResolvedValue(undefined);
    renderCard(skipped, { onApproveSkip });
    await userEvent.click(screen.getByRole('button', { name: 'Approve skip' }));
    expect(onApproveSkip).toHaveBeenCalledWith(true);
  });

  it('takes an approval back', async () => {
    const onApproveSkip = vi.fn().mockResolvedValue(undefined);
    renderCard({ ...skipped, skipApproved: true }, { onApproveSkip });
    expect(screen.getByText(/skip approved/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Take back approval' }));
    expect(onApproveSkip).toHaveBeenCalledWith(false);
  });

  it('offers no approval once the review is closed', () => {
    renderCard(skipped, { onApproveSkip: vi.fn(), canDecide: false });
    expect(screen.queryByRole('button', { name: 'Approve skip' })).toBeNull();
  });

  it('compares the item field by field with the existing one, read from Azure DevOps once (decision 12)', async () => {
    vi.mocked(jobsApi.readExistingItems).mockResolvedValue({
      items: [{ id: 123, title: 'Fault logging', description: 'The system shall log every fault.', customerId: 'X-1', type: 'Requirement', areaPath: 'Proj\\Area', parentId: null, parentTitle: null }],
      missing: [],
    });
    renderCard({ ...skipped, matchedText: 'stored text is no longer what is compared' });
    const table = await screen.findByRole('table', { name: 'Field by field: this file vs WI-123' });
    expect(await within(table).findByRole('row', { name: 'Title: same' })).toBeInTheDocument();
    expect(within(table).getByRole('row', { name: 'Description: differs' })).toBeInTheDocument();
    expect(screen.getByText(/Meaning similarity 93%/)).toBeInTheDocument();
    expect(jobsApi.readExistingItems).toHaveBeenCalledTimes(1);
    expect(jobsApi.readExistingItems).toHaveBeenCalledWith('job-1', [123]);
  });

  it('says "not read" for every field when the existing item could not be read, never a guess', async () => {
    vi.mocked(jobsApi.readExistingItems).mockRejectedValue(new Error('network'));
    renderCard({ ...skipped, matchedText: null });
    const table = await screen.findByRole('table', { name: 'Field by field: this file vs WI-123' });
    expect(within(table).getByRole('row', { name: 'Title: not read' })).toBeInTheDocument();
    expect(screen.queryByText(/was not stored with the match/i)).toBeNull();
  });

  it('says the percentage is about meaning, not identical words, once "How this was matched" is opened', async () => {
    renderCard(skipped);
    expect(screen.getByText(/93% similar in meaning/i)).toBeInTheDocument();
    expect(screen.queryByText(/not the share of identical words/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /how this was matched/i }));
    expect(screen.getByText(/not the share of identical words/i)).toBeInTheDocument();
  });
});

describe('DuplicateMatchCard: a changed identity match needs approval too', () => {
  const changedReuse = { action: 'reuse' as const, existingAdoId: 41, similarity: null, changedSinceWritten: true, statement: 'The unit shall do a.' };

  it('on the legacy path (no statement) only offers to create it as new, as before: no approval, Write not blocked', () => {
    renderCard({ ...changedReuse, statement: undefined }, { onApproveSkip: vi.fn() });
    expect(screen.queryByText(/until you decide, write is blocked/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve skip' })).toBeNull();
  });

  it('offers to approve keeping the existing item, and says Write waits until then', async () => {
    const onApproveSkip = vi.fn().mockResolvedValue(undefined);
    renderCard(changedReuse, { onApproveSkip });
    expect(screen.getByText(/until you decide, write is blocked/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve skip' }));
    expect(onApproveSkip).toHaveBeenCalledWith(true);
  });

  it('says the approval was given', () => {
    renderCard({ ...changedReuse, skipApproved: true }, { onApproveSkip: vi.fn() });
    expect(screen.getByText(/you approved keeping the existing item/i)).toBeInTheDocument();
  });
});

describe('DuplicateMatchCard: an item held because its Customer ID is already in Azure DevOps (re-upload safety)', () => {
  it('says it was matched by its Customer ID, and needs the same approval', async () => {
    const onApproveSkip = vi.fn().mockResolvedValue(undefined);
    renderCard({ ...skipped, similarity: null, matchedBy: 'customer_id', matchedCandidates: 2 }, { onApproveSkip });
    await userEvent.click(screen.getByRole('button', { name: /how this was matched/i }));
    expect(screen.getByTestId('matched-by-customer-id')).toHaveTextContent('Matched by its Customer ID: 2 items in Azure DevOps carry it.');
    await userEvent.click(screen.getByRole('button', { name: 'Approve skip' }));
    expect(onApproveSkip).toHaveBeenCalledWith(true);
  });
});

describe('DuplicateMatchCard: an item held because its exact text is already in Azure DevOps (re-upload by another engine or model)', () => {
  it.each([
    ['same', 'the existing item says exactly this'],
    ['contained', 'may have been written as part of a larger item'],
    ['contains', 'this item may combine it with others'],
  ] as const)('says how the text matched (%s), and needs the same approval', async (relation, text) => {
    const onApproveSkip = vi.fn().mockResolvedValue(undefined);
    renderCard({ ...skipped, matchedBy: 'content', contentRelation: relation }, { onApproveSkip });
    await userEvent.click(screen.getByRole('button', { name: /how this was matched/i }));
    expect(screen.getByTestId('matched-by-content')).toHaveTextContent(new RegExp(text, 'i'));
    await userEvent.click(screen.getByRole('button', { name: 'Approve skip' }));
    expect(onApproveSkip).toHaveBeenCalledWith(true);
  });
});
