/**
 * PAT auth helpers for on-prem ADO/TFS.
 *
 * ADO's REST API accepts a Personal Access Token via HTTP Basic auth with an
 * empty username: `Authorization: Basic base64(":" + pat)`. This mirrors the
 * pattern already used elsewhere in the workspace (see docs/architecture.md
 * "Generic ADO REST conventions reused as knowledge").
 */

/** Builds the `Authorization` header value for a raw PAT. */
export function buildBasicAuthHeader(pat: string): string {
  return `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;
}

export type AdoAuthType = 'pat' | 'bearer';

/**
 * The credential never comes from env/config in this app — it is supplied
 * per-request by the orchestrator. `authType` defaults to `'pat'` (HTTP Basic);
 * `'bearer'` is used when running inside the Azure DevOps Server extension via
 * `SDK.getAccessToken()`.
 */
export interface AdoCredential {
  orgUrl: string;
  pat: string;
  authType?: AdoAuthType;
}

/** Builds the `Authorization` header value for either a PAT (Basic) or ADO SSO token (Bearer). */
export function buildAdoAuthHeader(credential: Pick<AdoCredential, 'pat' | 'authType'>): string {
  if (credential.authType === 'bearer' || credential.pat.startsWith('Bearer ')) {
    const raw = credential.pat.replace(/^Bearer\s+/i, '').trim();
    return `Bearer ${raw}`;
  }
  return buildBasicAuthHeader(credential.pat);
}
