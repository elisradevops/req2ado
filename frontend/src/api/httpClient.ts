import axios from 'axios';
import { loadRuntimeConfig } from './config';
import { useAuthStore } from '../store/authStore';
import { clearSessionBearerToken, getSessionBearerToken, getTransportMode } from './authTransport';

/**
 * Base axios instance for the orchestrator API.
 * - Standalone web (`cookie` transport): sends the httpOnly session cookie (`withCredentials: true`).
 * - ADO extension iframe (`bearer` transport): sends `Authorization: Bearer <sessionToken>`
 *   from in-memory storage and disables cross-site cookies (`withCredentials: false`).
 */
export const httpClient = axios.create({ withCredentials: true });

httpClient.interceptors.request.use(async (config) => {
  if (!config.baseURL) {
    const runtimeConfig = await loadRuntimeConfig();
    config.baseURL = runtimeConfig.apiBaseUrl;
  }
  if (getTransportMode() === 'bearer') {
    config.withCredentials = false;
    const token = getSessionBearerToken();
    if (token) {
      config.headers = config.headers ?? {};
      config.headers.Authorization = `Bearer ${token}`;
    }
  }
  return config;
});

httpClient.interceptors.response.use(
  (response) => response,
  (error) => {
    const url = error.config?.url ?? '';
    const isAuthBootstrapCall = url.includes('/auth/login') || url.includes('/auth/ado-sso');
    if (!error.response) {
      error.message = 'Network error — check your connection.';
    } else if (error.response.status === 401 && !isAuthBootstrapCall) {
      clearSessionBearerToken();
      useAuthStore.getState().logout();
      if (getTransportMode() === 'bearer') {
        // Inside ADO extension iframe (HashRouter): never hard-navigate to `/login`,
        // which would leave `/_apis/public/gallery/.../dist/index.html`.
        window.location.hash = '#/login';
      } else {
        window.location.assign('/login');
      }
    }
    return Promise.reject(error);
  },
);
