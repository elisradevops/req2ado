import { Injectable } from '@nestjs/common';
import { CredentialVaultService, userOwnerKey } from './credential-vault.service';

export interface StoredAdoCredential {
  orgUrl: string;
  pat: string;
  authType?: 'pat' | 'bearer';
}

/**
 * Resolves a user's stored ADO credential (vaulted at login/reconnect/SSO time,
 * see auth.controller.ts). Returns undefined (not an error) when the user
 * has no stored credential -- callers already treat "no credential" as
 * "fall back to mock backend / can't write to real ADO".
 */
@Injectable()
export class AdoCredentialResolver {
  constructor(private readonly vault: CredentialVaultService) {}

  async resolve(userId: string): Promise<StoredAdoCredential | undefined> {
    const raw = await this.vault.get(userOwnerKey(userId), 'ado_pat');
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as StoredAdoCredential;
    } catch {
      return undefined;
    }
  }

  /**
   * Refreshes an already-vaulted ADO Bearer token (from the extension's
   * `X-Ado-Access-Token` header on Confirm/writeback or read calls) without
   * altering `orgUrl` or overwriting a PAT-based credential.
   */
  async refreshBearerToken(userId: string, freshAccessToken: string): Promise<void> {
    const cleaned = freshAccessToken.replace(/^Bearer\s+/i, '').trim();
    if (!cleaned) return;
    const existing = await this.resolve(userId);
    if (!existing || existing.authType !== 'bearer' || existing.pat === cleaned) return;
    await this.vault.set(
      userOwnerKey(userId),
      'ado_pat',
      JSON.stringify({ orgUrl: existing.orgUrl, pat: cleaned, authType: 'bearer' }),
    );
  }
}
