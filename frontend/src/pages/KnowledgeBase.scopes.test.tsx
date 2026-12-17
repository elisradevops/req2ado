import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { KnowledgeBase } from './KnowledgeBase';
import { ToastProvider } from '../components/ToastProvider';
import * as kbApi from '../api/kb';
import { useAuthStore } from '../store/authStore';
import { useConnectionStatusStore } from '../store/connectionStatusStore';

// The organisation knowledge base beside the user's own (owner decisions 2026-12-15): a tab for it when it is on; everyone sees what is in
// it, only administrators change it; the user's own tab lists what of theirs the organisation's overrides.

vi.mock('../api/kb');

const DOC = { id: 'o1', userId: 'admin', driveItemId: 'i1', name: 'Org standard.pdf', sizeBytes: 1, mimeType: null, docType: null, retrievalMode: 'retrieve', ingestedAt: '2026-12-15T08:00:00Z', chunkCount: 4 };

function renderPage(): void {
  useAuthStore.getState().login('https://ado.example', 'Jane', 'user-1');
  render(
    <ToastProvider>
      <KnowledgeBase />
    </ToastProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useConnectionStatusStore.getState().reset();
  vi.mocked(kbApi.listIngestedDocuments).mockResolvedValue([]);
  vi.mocked(kbApi.getSharePointStatus).mockResolvedValue({ status: 'valid', expiresInSeconds: 2820 });
  vi.mocked(kbApi.getKbProfile).mockResolvedValue({
    state: 'ready', builtAt: null, version: 'v1', builtWith: 'm', docsInKb: 0, docsContributing: 0, truncated: false, docs: [], conflicts: [],
  });
  vi.mocked(kbApi.getRubric).mockResolvedValue({ version: 'v', source: 'kb', builtAt: null, removed: [], categories: [], conflicts: [] });
});

describe('KnowledgeBase with the organisation knowledge base', () => {
  it('shows no tabs when it is off: the page is the user’s own, as before', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: false, isAdmin: false });
    renderPage();
    await screen.findByRole('heading', { name: /in your knowledge base/i });
    await vi.waitFor(() => expect(kbApi.getKbScopes).toHaveBeenCalled());
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(kbApi.setKbScope).not.toHaveBeenCalledWith('organisation');
  });

  it('offers a tab for each knowledge base, the user’s own first', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: false });
    renderPage();
    const tabs = within(await screen.findByRole('tablist', { name: /knowledge bases/i })).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['My knowledge base', 'Organisation knowledge base']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'kb-scope-tab-own');
  });

  it('shows a non-administrator what is in the organisation’s, with no way to change it', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: false });
    renderPage();
    vi.mocked(kbApi.listIngestedDocuments).mockResolvedValue([DOC]);
    await userEvent.click(await screen.findByRole('tab', { name: 'Organisation knowledge base' }));

    expect(kbApi.setKbScope).toHaveBeenCalledWith('organisation');
    const list = await screen.findByRole('list', { name: /in the organisation's knowledge base/i });
    expect(within(list).getByText('Org standard.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /check for unlisted content/i })).toBeNull();
    expect(screen.getByText('Only an administrator can add or remove these documents: ask an administrator.')).toBeInTheDocument();
    // Never the SharePoint folder browser, which only administrators may use for the organisation's.
    expect(kbApi.browseSharedFolder).not.toHaveBeenCalled();
  });

  it('gives an administrator the whole page for the organisation’s, saying everyone uses what they add', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: true });
    renderPage();
    vi.mocked(kbApi.listIngestedDocuments).mockResolvedValue([DOC]);
    await userEvent.click(await screen.findByRole('tab', { name: 'Organisation knowledge base' }));

    expect(
      await screen.findByText(
        "Your organisation's reference documents. Every With AI review job in your organisation uses them, including for people who cannot open them in SharePoint.",
      ),
    ).toBeInTheDocument();
    // Said once: no second banner repeating it under the tabs.
    expect(screen.queryByText(/everyone in your organisation uses the files you add here/i)).toBeNull();
    const list = await screen.findByRole('list', { name: /in the organisation's knowledge base/i });
    expect(within(list).getByRole('button', { name: /remove org standard\.pdf from the organisation's knowledge base/i })).toBeInTheDocument();
  });

  it('moves between the tabs with the arrow keys, and back to the user’s own', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: false });
    renderPage();
    const own = await screen.findByRole('tab', { name: 'My knowledge base' });
    own.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Organisation knowledge base' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Organisation knowledge base' })).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(own).toHaveAttribute('aria-selected', 'true');
    expect(kbApi.setKbScope).toHaveBeenLastCalledWith('own');
  });

  it('says in one line how many of the user’s entries the organisation’s overrides, with one way to review them', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: false });
    vi.mocked(kbApi.getRubric).mockResolvedValue({
      version: 'v', source: 'kb', builtAt: null, removed: [], categories: [],
      organisation: { version: 'o', categories: [{ name: 'Testable', passCondition: 'Has a measurable pass criterion' }] },
      conflicts: [
        { kind: 'category', name: 'Testable', personal: 'Has a test case', organisation: 'Has a measurable pass criterion' },
        { kind: 'obligation_form', name: 'must', personal: 'must', organisation: 'shall' },
      ],
    });
    renderPage();
    const notice = await screen.findByTestId('kb-conflicts-notice');
    expect(notice).toHaveTextContent("2 of your entries are overridden by the organisation's knowledge base. Jobs use the organisation's.");
    expect(within(notice).queryByRole('list')).toBeNull();
    await userEvent.click(within(notice).getByRole('button', { name: 'Review differences' }));
    const dialog = await screen.findByRole('dialog');
    const table = within(dialog).getByRole('table');
    expect(within(table).getByRole('rowheader', { name: 'Category “Testable”' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'Obligation wording' })).toBeInTheDocument();
  });

  it('marks a file of the user’s that the organisation’s holds too, on its own row', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: false });
    vi.mocked(kbApi.listIngestedDocuments).mockResolvedValue([{ ...DOC, id: 'p1', userId: 'user-1', name: 'Org standard.pdf' }] as never);
    vi.mocked(kbApi.getRubric).mockResolvedValue({
      version: 'v', source: 'kb', builtAt: null, removed: [], categories: [],
      conflicts: [{ kind: 'document', name: 'Org standard.pdf', personal: 'your copy', organisation: "the organisation's copy" }],
    });
    renderPage();
    const row = await screen.findByText("Also in the organisation's · yours is not used");
    expect(row.closest('li')).toHaveTextContent('Org standard.pdf');
    expect(screen.getByTestId('kb-conflicts-notice')).toHaveTextContent('1 of your entries is overridden');
  });

  it('shows a placeholder instead of a description until it knows which knowledge bases there are', async () => {
    let answer: (value: kbApi.KbScopes) => void = () => {};
    vi.mocked(kbApi.getKbScopes).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderPage();
    expect(screen.getByTestId('kb-description-loading')).toBeInTheDocument();
    expect(screen.queryByText(/reference documents/)).toBeNull();
    answer({ organisationEnabled: true, isAdmin: false });
    expect(await screen.findByText(/Your own reference documents/)).toBeInTheDocument();
    expect(screen.queryByTestId('kb-description-loading')).toBeNull();
  });

  it('shows no conflicts notice when nothing conflicts', async () => {
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: false });
    renderPage();
    await screen.findByRole('tablist');
    await vi.waitFor(() => expect(kbApi.getRubric).toHaveBeenCalled());
    expect(screen.queryByTestId('kb-conflicts-notice')).toBeNull();
  });
});
