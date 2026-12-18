import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { ShieldCheck } from 'lucide-react';
import { claimAdmin, getAdminStatus, listAdminUsers, setAdmin, type AdminStatus, type AdminUser } from '../api/admins';
import { SectionCard } from '../ui/SectionCard';
import { TextField } from '../ui/TextField';
import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';
import { Spinner } from '../ui/Spinner';
import { Skeleton } from '../ui/Skeleton';
import { InfoTip } from '../ui/Tooltip';
import { useToast } from './ToastProvider';
import { shortHandle } from '../utils/identity';

const WHAT_ADMINS_DO =
  'Administrators can change the duplicate threshold, read every user’s duplicate decisions and change the organisation knowledge base.';

function refusalMessage(err: unknown, fallback: string): string {
  if (isAxiosError(err)) {
    const message = (err.response?.data as { message?: unknown } | undefined)?.message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}

function signedIn(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : `Last signed in ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

/**
 * Settings > Administrators (owner 2026-12-18): an administrator picks who else is one, from everyone who has signed in. Before there is
 * any administrator, a signed-in person enters the claim code from the orchestrator's log to become the first. Everyone else sees nothing.
 * Nobody's email or id is written into deployment files.
 */
export function AdministratorsSection({
  currentUserId,
  onBecameAdmin,
}: {
  currentUserId: string | null;
  onBecameAdmin: () => void;
}): React.ReactElement | null {
  const { showToast } = useToast();
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ userId: string; message: string } | null>(null);
  const [code, setCode] = useState('');
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const savingRef = useRef(false);

  const loadUsers = useCallback(() => {
    setListError(null);
    listAdminUsers()
      .then(setUsers)
      .catch(() => setListError('The list of people could not be loaded. Reload the page to try again.'));
  }, []);

  useEffect(() => {
    getAdminStatus()
      .then((s) => {
        setStatus(s);
        if (s.isAdmin) loadUsers();
      })
      // An older server has no administrators routes: the section is simply not shown.
      .catch(() => setStatus(null));
  }, [loadUsers]);

  // Two identities can carry one name (an older ADO identity of the same person, or two people): those rows also show a short id.
  const sharedNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const u of users ?? []) counts.set(u.displayName, (counts.get(u.displayName) ?? 0) + 1);
    return new Set([...counts].filter(([, n]) => n > 1).map(([name]) => name));
  }, [users]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!users || !needle) return users ?? [];
    return users.filter((u) => u.displayName.toLowerCase().includes(needle) || (u.email ?? '').toLowerCase().includes(needle));
  }, [users, query]);

  async function toggle(user: AdminUser, next: boolean): Promise<void> {
    if (savingRef.current) return;
    savingRef.current = true;
    setSavingId(user.userId);
    setRowError(null);
    try {
      const updated = await setAdmin(user.userId, next);
      setUsers((current) => (current ?? []).map((u) => (u.userId === updated.userId ? updated : u)));
      showToast(next ? `${user.displayName} is now an administrator.` : `${user.displayName} is no longer an administrator.`, 'success');
    } catch (err) {
      setRowError({ userId: user.userId, message: refusalMessage(err, 'The change was not saved. Try again.') });
    } finally {
      savingRef.current = false;
      setSavingId(null);
    }
  }

  async function claim(): Promise<void> {
    if (claiming) return;
    setClaiming(true);
    setClaimError(null);
    try {
      await claimAdmin(code.trim());
      const next = await getAdminStatus();
      setStatus(next);
      setCode('');
      loadUsers();
      onBecameAdmin();
      showToast('You are now an administrator.', 'success');
    } catch (err) {
      setClaimError(refusalMessage(err, 'The code could not be checked. Try again.'));
    } finally {
      setClaiming(false);
    }
  }

  if (!status || (!status.isAdmin && !status.claimOpen)) return null;

  if (!status.isAdmin) {
    return (
      <SectionCard title="Administrators">
        <div className="flex flex-col gap-3">
          <p className="text-sm text-ink-2">
            req2ado has no administrator yet. Whoever runs this system can find a claim code in the orchestrator’s log, on the line that starts
            with “req2ado has no administrator yet”. Enter it here to become the first administrator; you can then pick others.
          </p>
          <p className="text-xs text-ink-3">{WHAT_ADMINS_DO}</p>
          <div className="flex items-end gap-2">
            <TextField
              label="Claim code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="w-[200px] font-mono"
            />
            <Button size="sm" onClick={claim} disabled={!code.trim() || claiming}>
              {claiming && <Spinner />}
              Become administrator
            </Button>
          </div>
          {claimError && <p className="text-sm text-danger">{claimError}</p>}
        </div>
      </SectionCard>
    );
  }

  return (
    <SectionCard title="Administrators">
      <div className="flex flex-col gap-3">
        <p className="flex items-center gap-1.5 text-xs text-ink-3">
          {WHAT_ADMINS_DO}
          <InfoTip content="Everyone who has signed in to req2ado is listed. Someone who has never signed in appears after their first sign-in. There is always at least one administrator." />
        </p>
        <TextField label="Find a person" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name or email" fullWidth />
        {listError && <p className="text-sm text-danger">{listError}</p>}
        {!users && !listError ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        ) : users && shown.length === 0 ? (
          <p className="text-sm text-ink-3">No one matches.</p>
        ) : (
          <ul className="flex max-h-[360px] flex-col overflow-y-auto">
            {shown.map((u, i) => (
              <li key={u.userId} className={i === 0 ? 'hoverable-row flex flex-col gap-1 py-2' : 'hoverable-row flex flex-col gap-1 border-t border-hairline py-2'}>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 truncate text-sm font-medium text-ink-1">
                      {u.isAdmin && <ShieldCheck className="h-3.5 w-3.5 flex-none text-accent" aria-hidden="true" />}
                      <span className="truncate">{u.displayName}</span>
                      {u.userId === currentUserId && <span className="font-normal text-ink-3">(you)</span>}
                    </p>
                    <p className="flex flex-wrap gap-x-2 text-xs text-ink-3">
                      {sharedNames.has(u.displayName) && (
                        <span className="font-mono text-ink-2" data-testid="admin-user-short-id" title="Technical ID (short form, as on the Profile card)">
                          {shortHandle(u.userId)}
                        </span>
                      )}
                      {u.email && <span className="font-mono text-ink-2">{u.email}</span>}
                      <span>{signedIn(u.lastSignInAt)}</span>
                    </p>
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    {u.setByServer && <span className="text-xs text-ink-3">Set by the server</span>}
                    {savingId === u.userId && <Spinner />}
                    <Switch
                      checked={u.isAdmin}
                      onCheckedChange={(next) => void toggle(u, next)}
                      ariaLabel={`Administrator: ${u.displayName}`}
                      disabled={u.setByServer || savingId !== null}
                    />
                  </div>
                </div>
                {rowError?.userId === u.userId && <p className="text-xs text-danger">{rowError.message}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </SectionCard>
  );
}
