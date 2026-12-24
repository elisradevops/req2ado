/**
 * Decides and owns the session transport mode:
 * - Standalone web app: httpOnly session cookie (`withCredentials: true`).
 * - ADO-embedded iframe: in-memory Bearer session token (`Authorization: Bearer <token>`),
 *   because cross-site third-party cookies are blocked or unreliable in modern browsers.
 *
 * Mirrors docgen-frontend/src/utils/authTransport.js: the Bearer handle is held strictly
 * in module memory (never written to localStorage or sessionStorage).
 */
import { isAdoEmbedded } from '../lib/adoSdk';

export type AuthTransportMode = 'bearer' | 'cookie';

let sessionBearerToken: string | null = null;

export function getTransportMode(): AuthTransportMode {
  return isAdoEmbedded() ? 'bearer' : 'cookie';
}

export function setSessionBearerToken(token: string | null): void {
  sessionBearerToken = token || null;
}

export function getSessionBearerToken(): string | null {
  return sessionBearerToken;
}

export function clearSessionBearerToken(): void {
  sessionBearerToken = null;
}
