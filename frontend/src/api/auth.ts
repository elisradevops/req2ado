import { httpClient } from './httpClient';

export interface AdoSsoResponse {
  sessionToken: string;
  displayName: string;
  userId: string;
  email?: string;
  accountName?: string;
}

/**
 * Authenticates the ADO Server extension iframe via `SDK.getAccessToken()`.
 * Returns an opaque server `sessionToken` for in-memory Bearer transport.
 */
export async function adoSsoLogin(adoOrgUrl: string, accessToken: string): Promise<AdoSsoResponse> {
  const response = await httpClient.post<AdoSsoResponse>('/auth/ado-sso', { adoOrgUrl, accessToken });
  return response.data;
}

/** Requests a single-use 30s WebSocket handshake ticket (used in ADO Bearer mode). */
export async function requestWsTicket(): Promise<string> {
  const response = await httpClient.post<{ ticket: string }>('/auth/ws-ticket');
  return response.data.ticket;
}

/**
 * Revokes the real server session (auth.controller.ts's session.service.ts
 * -- a DELETE against the Session table, not a JWT that stays valid until
 * expiry regardless). Must be called before/alongside clearing local auth
 * state (authStore.logout()) -- clearing local state alone leaves the
 * httpOnly cookie's session alive server-side until its 7-day TTL.
 */
export async function logoutSession(): Promise<void> {
  await httpClient.post('/auth/logout');
}
