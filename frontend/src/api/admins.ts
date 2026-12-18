import { httpClient } from './httpClient';

/**
 * Administrators picked in the app (orchestrator modules/admins). An administrator may change the duplicate threshold, read every user's
 * duplicate decisions and change the organisation knowledge base. Nobody's email or id is listed in deployment files.
 */
export interface AdminStatus {
  isAdmin: boolean;
  /** No administrator exists yet: the claim code in the orchestrator's log makes the signed-in person the first one. */
  claimOpen: boolean;
}

export interface AdminUser {
  userId: string;
  displayName: string;
  email: string | null;
  isAdmin: boolean;
  /** Named in the server's settings: shown, never changed here. */
  setByServer: boolean;
  lastSignInAt: string;
}

export async function getAdminStatus(): Promise<AdminStatus> {
  const response = await httpClient.get<AdminStatus>('/admins/status');
  return response.data;
}

export async function listAdminUsers(): Promise<AdminUser[]> {
  const response = await httpClient.get<{ users: AdminUser[] }>('/admins/users');
  return response.data.users;
}

export async function setAdmin(userId: string, isAdmin: boolean): Promise<AdminUser> {
  const response = await httpClient.put<AdminUser>('/admins/users', { userId, isAdmin });
  return response.data;
}

export async function claimAdmin(code: string): Promise<void> {
  await httpClient.post('/admins/claim', { code });
}
