// The Administrators routes (owner 2026-12-18): thin, every rule lives in AdminService. Each passes the signed-in person on.
import { BadRequestException } from '@nestjs/common';
import { AdminsController } from '../src/modules/admins/admins.controller';

const ME = { userId: 'me', displayName: 'Me', email: 'me@corp.example' } as never;

function build() {
  const admins = {
    status: jest.fn().mockResolvedValue({ isAdmin: true, claimOpen: false }),
    list: jest.fn().mockResolvedValue([]),
    setAdmin: jest.fn().mockResolvedValue({ userId: 'b', isAdmin: true }),
    claim: jest.fn().mockResolvedValue(undefined),
  };
  return { admins, controller: new AdminsController(admins as never) };
}

describe('/admins', () => {
  it('GET status answers for the signed-in person', async () => {
    const { admins, controller } = build();
    await expect(controller.status(ME)).resolves.toEqual({ isAdmin: true, claimOpen: false });
    expect(admins.status).toHaveBeenCalledWith(ME);
  });

  it('GET users lists for the signed-in person (the service refuses anyone else)', async () => {
    const { admins, controller } = build();
    await expect(controller.users(ME)).resolves.toEqual({ users: [] });
    expect(admins.list).toHaveBeenCalledWith(ME);
  });

  it('PUT users switches one person on or off', async () => {
    const { admins, controller } = build();
    await controller.setAdmin(ME, { userId: 'Microsoft.IdentityModel;x\\b@corp', isAdmin: true });
    expect(admins.setAdmin).toHaveBeenCalledWith(ME, 'Microsoft.IdentityModel;x\\b@corp', true);
  });

  it.each([[{}], [{ userId: '', isAdmin: true }], [{ userId: 'b' }], [{ userId: 'b', isAdmin: 'yes' }]])('PUT users refuses %j', async (body) => {
    const { admins, controller } = build();
    await expect(controller.setAdmin(ME, body)).rejects.toThrow(BadRequestException);
    expect(admins.setAdmin).not.toHaveBeenCalled();
  });

  it('POST claim passes the code on', async () => {
    const { admins, controller } = build();
    await expect(controller.claim(ME, { code: 'ABCD-EFGH-IJKL' })).resolves.toEqual({ isAdmin: true });
    expect(admins.claim).toHaveBeenCalledWith(ME, 'ABCD-EFGH-IJKL');
  });

  it('POST claim refuses a body without a code', async () => {
    const { admins, controller } = build();
    await expect(controller.claim(ME, {})).rejects.toThrow(BadRequestException);
    expect(admins.claim).not.toHaveBeenCalled();
  });
});
