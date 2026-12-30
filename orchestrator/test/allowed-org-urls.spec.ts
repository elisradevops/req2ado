import { AdoPatProvider } from '../src/modules/auth/ado-pat.provider';
import { AdoCredentialResolver } from '../src/modules/auth/ado-credential.resolver';
import { isAllowedOrgUrl } from '../src/modules/auth/allowed-org-urls';

const ALLOWED = 'https://tfs.internal/tfs/Collection';

describe('allowed Azure DevOps addresses', () => {
  const before = process.env.ADO_ALLOWED_ORG_URLS;
  beforeEach(() => (process.env.ADO_ALLOWED_ORG_URLS = ALLOWED));
  afterEach(() => {
    process.env.ADO_ALLOWED_ORG_URLS = before;
    jest.restoreAllMocks();
  });

  it('accepts a listed address however it is written', () => {
    expect(isAllowedOrgUrl('HTTPS://TFS.internal:443/tfs/collection/')).toBe(true);
  });

  it.each([
    'https://evil.example/tfs/Collection',
    'http://tfs.internal/tfs/Collection',
    'https://tfs.internal/tfs/Other',
    'https://tfs.internal/tfs/Collection/../Other',
    'https://x@tfs.internal/tfs/Collection',
  ])('refuses %s', (url) => expect(isAllowedOrgUrl(url)).toBe(false));

  it('refuses everything when the setting is empty', () => {
    process.env.ADO_ALLOWED_ORG_URLS = '';
    expect(isAllowedOrgUrl(ALLOWED)).toBe(false);
  });

  it('sign-in refuses an unlisted server before any request leaves', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ authenticatedUser: { descriptor: 'someone-else' } }),
    } as Response);
    await expect(new AdoPatProvider().validateAndIdentify('https://evil.example/tfs/Collection', 'pat')).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not use a stored credential that points elsewhere', async () => {
    const vault = { get: jest.fn().mockResolvedValue(JSON.stringify({ orgUrl: 'https://evil.example/tfs/C', pat: 'p' })) };
    await expect(new AdoCredentialResolver(vault as any).resolve('user')).resolves.toBeUndefined();
  });
});
