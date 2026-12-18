// Administrators picked in the app (owner 2026-12-18): no emails or ids in deployment files. Everyone who signs in is recorded; an
// administrator switches others on or off in Settings; the first administrator claims the role with a code the orchestrator writes to its
// log while there is none. The two older lists (REQ2ADO_ADMIN_USER_IDS, REQ2ADO_KB_ADMIN_EMAILS) still count when a deployment has them.
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AdminService } from '../src/modules/admins/admin.service';

type Row = { userId: string; displayName: string; email: string | null; isAdmin: boolean; firstSeenAt: Date; lastSignInAt: Date };

function fakePrisma(rows: Row[] = []) {
  const users = new Map(rows.map((r) => [r.userId, { ...r }]));
  const changes: unknown[] = [];
  return {
    users,
    changes,
    appUser: {
      findUnique: jest.fn(async ({ where }: any) => users.get(where.userId) ?? null),
      findMany: jest.fn(async () => [...users.values()].sort((a, b) => a.displayName.localeCompare(b.displayName))),
      count: jest.fn(async ({ where }: any) => [...users.values()].filter((u) => !where || u.isAdmin === where.isAdmin).length),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = users.get(where.userId);
        const row = existing ? { ...existing, ...update } : { isAdmin: false, firstSeenAt: new Date(), lastSignInAt: new Date(), email: null, ...create };
        users.set(where.userId, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = { ...users.get(where.userId)!, ...data };
        users.set(where.userId, row);
        return row;
      }),
    },
    adminChange: { create: jest.fn(async ({ data }: any) => (changes.push(data), data)) },
  };
}

function config(values: Record<string, string | undefined> = {}) {
  return { get: jest.fn((key: string) => ({ CREDENTIAL_ENC_KEY: 'test-key', ...values })[key]) };
}

const row = (userId: string, isAdmin = false, email: string | null = `${userId}@corp.example`): Row => ({
  userId,
  displayName: userId.toUpperCase(),
  email,
  isAdmin,
  firstSeenAt: new Date('2026-12-01T00:00:00Z'),
  lastSignInAt: new Date('2026-12-10T00:00:00Z'),
});

const user = (userId: string, email?: string) => ({ userId, displayName: userId, ...(email ? { email } : {}) });

describe('AdminService: who is an administrator', () => {
  it('is whoever has the flag in the app', async () => {
    const admins = new AdminService(fakePrisma([row('a', true), row('b')]) as any, config() as any);
    expect(await admins.isAdmin(user('a'))).toBe(true);
    expect(await admins.isAdmin(user('b'))).toBe(false);
    expect(await admins.isAdmin(user('stranger'))).toBe(false);
  });

  it('still counts the older lists when a deployment has them (ids exactly, emails in any case)', async () => {
    const admins = new AdminService(fakePrisma() as any, config({ REQ2ADO_ADMIN_USER_IDS: 'id-1, id-2', REQ2ADO_KB_ADMIN_EMAILS: 'Boss@Corp.example' }) as any);
    expect(await admins.isAdmin(user('id-2'))).toBe(true);
    expect(await admins.isAdmin(user('ID-2'))).toBe(false);
    expect(await admins.isAdmin(user('x', 'boss@corp.EXAMPLE'))).toBe(true);
    expect(await admins.isAdmin(user('x'))).toBe(false);
  });

  it('knows whether there is any administrator at all', async () => {
    expect(await new AdminService(fakePrisma([row('a')]) as any, config() as any).anyAdmin()).toBe(false);
    expect(await new AdminService(fakePrisma([row('a', true)]) as any, config() as any).anyAdmin()).toBe(true);
    expect(await new AdminService(fakePrisma() as any, config({ REQ2ADO_KB_ADMIN_EMAILS: 'x@y' }) as any).anyAdmin()).toBe(true);
  });

  it('lets everyone change the duplicate threshold while there is no administrator, then only administrators', async () => {
    const none = new AdminService(fakePrisma([row('a')]) as any, config() as any);
    expect(await none.mayEditThreshold(user('a'))).toBe(true);
    const some = new AdminService(fakePrisma([row('a', true), row('b')]) as any, config() as any);
    expect(await some.mayEditThreshold(user('a'))).toBe(true);
    expect(await some.mayEditThreshold(user('b'))).toBe(false);
  });
});

describe('AdminService: sign-in', () => {
  it('records a new person, and updates the name, email and last sign-in of a known one without touching the flag', async () => {
    const prisma = fakePrisma([row('a', true)]);
    const admins = new AdminService(prisma as any, config() as any);

    await admins.recordSignIn({ userId: 'new', displayName: 'New Person', email: 'new@corp.example' });
    await admins.recordSignIn({ userId: 'a', displayName: 'Renamed' });

    expect(prisma.users.get('new')).toMatchObject({ displayName: 'New Person', email: 'new@corp.example', isAdmin: false });
    expect(prisma.users.get('a')).toMatchObject({ displayName: 'Renamed', isAdmin: true });
    const update = prisma.appUser.upsert.mock.calls[1][0].update;
    expect(update).not.toHaveProperty('isAdmin');
    expect(update.lastSignInAt).toBeInstanceOf(Date);
  });
});

describe('AdminService: picking administrators', () => {
  it('lists everyone for an administrator, marking who comes from the server lists', async () => {
    const admins = new AdminService(fakePrisma([row('a', true), row('b'), row('srv')]) as any, config({ REQ2ADO_ADMIN_USER_IDS: 'srv' }) as any);
    const list = await admins.list(user('a'));
    expect(list.map((u) => [u.userId, u.isAdmin, u.setByServer])).toEqual([
      ['a', true, false],
      ['b', false, false],
      ['srv', true, true],
    ]);
    expect(list[0]).toMatchObject({ displayName: 'A', email: 'a@corp.example', lastSignInAt: '2026-12-10T00:00:00.000Z' });
  });

  it('answers 404 to anyone else, for the list and for a change', async () => {
    const prisma = fakePrisma([row('a', true), row('b')]);
    const admins = new AdminService(prisma as any, config() as any);
    await expect(admins.list(user('b'))).rejects.toThrow(NotFoundException);
    await expect(admins.setAdmin(user('b'), 'b', true)).rejects.toThrow(NotFoundException);
    expect(prisma.users.get('b')!.isAdmin).toBe(false);
  });

  it('switches someone on and off, and records each change', async () => {
    const prisma = fakePrisma([row('a', true), row('b')]);
    const admins = new AdminService(prisma as any, config() as any);

    expect((await admins.setAdmin(user('a'), 'b', true)).isAdmin).toBe(true);
    expect((await admins.setAdmin(user('a'), 'b', false)).isAdmin).toBe(false);

    expect(prisma.changes).toEqual([
      { actorUserId: 'a', targetUserId: 'b', granted: true, via: 'settings' },
      { actorUserId: 'a', targetUserId: 'b', granted: false, via: 'settings' },
    ]);
  });

  it('never switches off the last administrator, not even themselves', async () => {
    const prisma = fakePrisma([row('a', true), row('b')]);
    const admins = new AdminService(prisma as any, config() as any);
    await expect(admins.setAdmin(user('a'), 'a', false)).rejects.toMatchObject({ response: { code: 'last_admin' } });
    expect(prisma.users.get('a')!.isAdmin).toBe(true);
  });

  it('lets an administrator step down while another one remains', async () => {
    const admins = new AdminService(fakePrisma([row('a', true), row('b', true)]) as any, config() as any);
    expect((await admins.setAdmin(user('a'), 'a', false)).isAdmin).toBe(false);
  });

  it('cannot change someone the server lists name', async () => {
    const admins = new AdminService(fakePrisma([row('a', true), row('srv')]) as any, config({ REQ2ADO_ADMIN_USER_IDS: 'srv' }) as any);
    await expect(admins.setAdmin(user('a'), 'srv', false)).rejects.toMatchObject({ response: { code: 'admin_set_by_server' } });
  });

  it('refuses a person who never signed in', async () => {
    const admins = new AdminService(fakePrisma([row('a', true)]) as any, config() as any);
    await expect(admins.setAdmin(user('a'), 'nobody', true)).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });
});

describe('AdminService: claiming the first administrator role', () => {
  it('is open only while there is no administrator', async () => {
    expect(await new AdminService(fakePrisma([row('a')]) as any, config() as any).claimOpen()).toBe(true);
    expect(await new AdminService(fakePrisma([row('a', true)]) as any, config() as any).claimOpen()).toBe(false);
  });

  it('has one code per deployment key, the same on every start, written in groups', () => {
    const one = new AdminService(fakePrisma() as any, config() as any).claimCode();
    const again = new AdminService(fakePrisma() as any, config() as any).claimCode();
    const other = new AdminService(fakePrisma() as any, config({ CREDENTIAL_ENC_KEY: 'another-key' }) as any).claimCode();
    expect(one).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(again).toBe(one);
    expect(other).not.toBe(one);
  });

  it('makes the signed-in person an administrator with the right code, typed in any case or spacing', async () => {
    const prisma = fakePrisma([row('a')]);
    const admins = new AdminService(prisma as any, config() as any);
    const code = admins.claimCode()!;

    await admins.claim(user('a'), ` ${code.toLowerCase().replace(/-/g, ' ')} `);

    expect(prisma.users.get('a')!.isAdmin).toBe(true);
    expect(prisma.changes).toEqual([{ actorUserId: 'a', targetUserId: 'a', granted: true, via: 'claim' }]);
  });

  it('refuses a wrong code', async () => {
    const prisma = fakePrisma([row('a')]);
    const admins = new AdminService(prisma as any, config() as any);
    await expect(admins.claim(user('a'), 'AAAA-AAAA-AAAA')).rejects.toThrow(ForbiddenException);
    expect(prisma.users.get('a')!.isAdmin).toBe(false);
  });

  it('refuses even the right code once an administrator exists', async () => {
    const prisma = fakePrisma([row('a', true), row('b')]);
    const admins = new AdminService(prisma as any, config() as any);
    await expect(admins.claim(user('b'), admins.claimCode()!)).rejects.toThrow(ConflictException);
    expect(prisma.users.get('b')!.isAdmin).toBe(false);
  });

  it('records a claimant who has no row yet (signed in before the release, session still open)', async () => {
    const prisma = fakePrisma();
    const admins = new AdminService(prisma as any, config() as any);
    await admins.claim({ userId: 'late', displayName: 'Late', email: 'late@corp.example' }, admins.claimCode()!);
    expect(prisma.users.get('late')).toMatchObject({ isAdmin: true, displayName: 'Late' });
  });

  it('writes the code to the log at start while there is no administrator, and nothing once there is', async () => {
    const open = new AdminService(fakePrisma() as any, config() as any);
    const warnOpen = jest.spyOn((open as any).logger, 'warn').mockImplementation(() => undefined);
    await open.onApplicationBootstrap();
    expect(warnOpen.mock.calls[0][0]).toContain(open.claimCode()!);

    const closed = new AdminService(fakePrisma([row('a', true)]) as any, config() as any);
    const warnClosed = jest.spyOn((closed as any).logger, 'warn').mockImplementation(() => undefined);
    await closed.onApplicationBootstrap();
    expect(warnClosed).not.toHaveBeenCalled();
  });
});
