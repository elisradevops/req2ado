import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders } from 'axios';
import { AdministratorsSection } from './AdministratorsSection';
import { ToastProvider } from './ToastProvider';
import * as adminsApi from '../api/admins';
import type { AdminUser } from '../api/admins';

vi.mock('../api/admins');

const person = (userId: string, displayName: string, extra: Partial<AdminUser> = {}): AdminUser => ({
  userId,
  displayName,
  email: `${userId}@corp.example`,
  isAdmin: false,
  setByServer: false,
  lastSignInAt: '2026-12-10T09:00:00.000Z',
  ...extra,
});

const USERS = [
  person('me', 'Eden Admin', { isAdmin: true }),
  person('dana', 'Dana Cohen'),
  person('srv', 'Server Person', { isAdmin: true, setByServer: true }),
];

function refusal(status: number, code: string, message: string): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError(message, String(status), undefined, undefined, {
    status,
    statusText: '',
    headers,
    config: { headers },
    data: { code, message },
  });
}

function renderSection(onBecameAdmin = vi.fn()) {
  render(
    <ToastProvider>
      <AdministratorsSection currentUserId="me" onBecameAdmin={onBecameAdmin} />
    </ToastProvider>,
  );
  return onBecameAdmin;
}

describe('AdministratorsSection for an administrator', () => {
  beforeEach(() => {
    vi.mocked(adminsApi.getAdminStatus).mockResolvedValue({ isAdmin: true, claimOpen: false });
    vi.mocked(adminsApi.listAdminUsers).mockResolvedValue(USERS);
    vi.mocked(adminsApi.setAdmin).mockReset();
  });

  it('lists everyone who has signed in, with a switch for each', async () => {
    renderSection();
    expect(await screen.findByText('Dana Cohen')).toBeInTheDocument();
    expect(screen.getByText('dana@corp.example')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Administrator: Dana Cohen' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'Administrator: Eden Admin' })).toBeChecked();
    expect(screen.getByText('(you)')).toBeInTheDocument();
  });

  it('tells apart two people with the same name by their short technical id', async () => {
    vi.mocked(adminsApi.listAdminUsers).mockResolvedValue([
      person('Microsoft.TeamFoundation.Identity;S-1-5-21-111', 'Sam Lee', { email: null }),
      person('Microsoft.IdentityModel.Claims.ClaimsIdentity;tenant\\sam@corp.example', 'Sam Lee'),
      person('dana', 'Dana Cohen'),
    ]);
    renderSection();
    await screen.findByText('Dana Cohen');
    expect(screen.getAllByTestId('admin-user-short-id')).toHaveLength(2);
  });

  it('makes someone an administrator', async () => {
    vi.mocked(adminsApi.setAdmin).mockResolvedValue(person('dana', 'Dana Cohen', { isAdmin: true }));
    renderSection();
    await userEvent.click(await screen.findByRole('switch', { name: 'Administrator: Dana Cohen' }));
    expect(adminsApi.setAdmin).toHaveBeenCalledWith('dana', true);
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Administrator: Dana Cohen' })).toBeChecked());
  });

  it('shows why a change was refused and keeps the switch as it was', async () => {
    vi.mocked(adminsApi.setAdmin).mockRejectedValue(refusal(409, 'last_admin', 'There must always be at least one administrator. Make someone else one first.'));
    renderSection();
    await userEvent.click(await screen.findByRole('switch', { name: 'Administrator: Eden Admin' }));
    expect(await screen.findByText('There must always be at least one administrator. Make someone else one first.')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Administrator: Eden Admin' })).toBeChecked();
  });

  it("shows a server-set administrator as such, and does not let it be switched", async () => {
    renderSection();
    const row = (await screen.findByText('Server Person')).closest('li') as HTMLElement;
    expect(within(row).getByText('Set by the server')).toBeInTheDocument();
    expect(within(row).getByRole('switch')).toBeDisabled();
  });

  it('finds a person by name or email', async () => {
    renderSection();
    await screen.findByText('Dana Cohen');
    await userEvent.type(screen.getByLabelText('Find a person'), 'DANA@');
    expect(screen.getByText('Dana Cohen')).toBeInTheDocument();
    expect(screen.queryByText('Eden Admin')).not.toBeInTheDocument();
  });

  it('says when nobody matches', async () => {
    renderSection();
    await screen.findByText('Dana Cohen');
    await userEvent.type(screen.getByLabelText('Find a person'), 'zzz');
    expect(screen.getByText('No one matches.')).toBeInTheDocument();
  });
});

describe('AdministratorsSection before there is any administrator', () => {
  beforeEach(() => {
    vi.mocked(adminsApi.getAdminStatus).mockResolvedValue({ isAdmin: false, claimOpen: true });
    vi.mocked(adminsApi.listAdminUsers).mockResolvedValue(USERS);
    vi.mocked(adminsApi.claimAdmin).mockReset();
  });

  it('asks for the code from the log, and on success shows the list and tells the page', async () => {
    vi.mocked(adminsApi.claimAdmin).mockImplementation(async () => {
      vi.mocked(adminsApi.getAdminStatus).mockResolvedValue({ isAdmin: true, claimOpen: false });
    });
    const onBecameAdmin = renderSection();
    await userEvent.type(await screen.findByLabelText('Claim code'), 'ABCD-EFGH-IJKL');
    await userEvent.click(screen.getByRole('button', { name: 'Become administrator' }));
    expect(adminsApi.claimAdmin).toHaveBeenCalledWith('ABCD-EFGH-IJKL');
    expect(await screen.findByText('Dana Cohen')).toBeInTheDocument();
    expect(onBecameAdmin).toHaveBeenCalled();
  });

  it('says a wrong code is wrong', async () => {
    vi.mocked(adminsApi.claimAdmin).mockRejectedValue(refusal(403, 'claim_code_wrong', 'That code is not the one in the orchestrator log.'));
    renderSection();
    await userEvent.type(await screen.findByLabelText('Claim code'), 'WRONG');
    await userEvent.click(screen.getByRole('button', { name: 'Become administrator' }));
    expect(await screen.findByText('That code is not the one in the orchestrator log.')).toBeInTheDocument();
  });

  it('keeps the button off until a code is typed', async () => {
    renderSection();
    expect(await screen.findByRole('button', { name: 'Become administrator' })).toBeDisabled();
  });
});

describe('AdministratorsSection for everyone else', () => {
  it('shows nothing when the person is not an administrator and one exists', async () => {
    vi.mocked(adminsApi.getAdminStatus).mockResolvedValue({ isAdmin: false, claimOpen: false });
    renderSection();
    await waitFor(() => expect(adminsApi.getAdminStatus).toHaveBeenCalled());
    expect(screen.queryByText('Administrators')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('shows nothing against an older server that has no administrators routes', async () => {
    vi.mocked(adminsApi.getAdminStatus).mockRejectedValue(refusal(404, 'not_found', 'Not Found'));
    renderSection();
    await waitFor(() => expect(adminsApi.getAdminStatus).toHaveBeenCalled());
    expect(screen.queryByText('Administrators')).not.toBeInTheDocument();
  });
});
