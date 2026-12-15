import { createHash } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';

/**
 * The organisation knowledge base beside each user's own (owner decisions 2026-12-15).
 *
 * A knowledge base is addressed by a scope key: a user's own is their user id, as it always was; the organisation's is `org:<hash>` of the
 * ADO organisation URL the user signed in with, so two organisations on one deployment never share one. Every req2ado user's jobs read
 * their organisation's (switch ORG_KB_ENABLED); only administrators, listed by email in REQ2ADO_KB_ADMIN_EMAILS, change it. An empty list,
 * or a user whose ADO profile has no email, means nobody may change it (fail-closed).
 *
 * Its files are stored under the organisation's scope, but read from SharePoint with the acting administrator's token and embedded with
 * their model connection: `actorId`. A user's own knowledge base is the same shape with both equal.
 */
export const ORG_SCOPE_PREFIX = 'org:';
export const KB_ORG_SCOPE_HEADER = 'X-Req2Ado-Kb-Org-Scope';

export interface KbOwner {
  /** Where the files, chunks and rubric live: the user id (their own) or `org:<hash>` (the organisation's). */
  scopeKey: string;
  /** Whose SharePoint token and model connection do the work, and who is recorded as having added a file. */
  actorId: string;
}

/** A user id alone is that user's own knowledge base, as every caller before the organisation's existed passes it. */
export function ownerOf(owner: string | KbOwner): KbOwner {
  return typeof owner === 'string' ? { scopeKey: owner, actorId: owner } : owner;
}

export function isOrgScope(scopeKey: string): boolean {
  return scopeKey.startsWith(ORG_SCOPE_PREFIX);
}

/** The organisation's scope for an ADO organisation URL: case, surrounding spaces and trailing slashes do not make a different one. */
export function orgKbScope(orgUrl: string): string {
  const normal = orgUrl.trim().toLowerCase().replace(/\/+$/, '');
  return `${ORG_SCOPE_PREFIX}${createHash('sha256').update(normal).digest('hex').slice(0, 16)}`;
}

/** The administrators' emails from the comma-separated setting, compared without case. */
export function kbAdminEmails(setting: string | undefined): Set<string> {
  return new Set(
    (setting ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email.length > 0),
  );
}

/** Whether this user may change the organisation's knowledge base: their email is on the list. No list, or no email: nobody may. */
export function isKbAdmin(email: string | undefined, admins: Set<string>): boolean {
  return !!email && admins.has(email.trim().toLowerCase());
}

export function orgKbEnabled(setting: unknown): boolean {
  return setting === true || setting === 'true' || setting === '1';
}

export class KbAdminRequiredException extends ForbiddenException {
  constructor() {
    super({
      code: 'kb_admin_required',
      message: "Only an administrator can change the organisation's knowledge base. Ask an administrator.",
    });
  }
}

/** Resolves a user's organisation scope from the ADO organisation they signed in with; null when the feature is off or it is unknown. */
export function orgScopeResolver(
  enabled: boolean,
  credentials: { resolve(userId: string): Promise<{ orgUrl: string } | undefined> },
): (userId: string) => Promise<string | null> {
  return async (userId: string) => {
    if (!enabled || isOrgScope(userId)) return null;
    const credential = await credentials.resolve(userId);
    return credential?.orgUrl ? orgKbScope(credential.orgUrl) : null;
  };
}
