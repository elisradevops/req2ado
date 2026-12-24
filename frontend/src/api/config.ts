import { isAdoEmbedded } from '../lib/adoSdk';

export interface RuntimeConfig {
  apiBaseUrl: string;
}

let cached: RuntimeConfig | null = null;

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  if (cached) return cached;
  if (typeof window !== 'undefined' && window.APP_CONFIG?.apiBaseUrl) {
    cached = { apiBaseUrl: window.APP_CONFIG.apiBaseUrl };
    return cached;
  }
  const configPath = isAdoEmbedded() ? './config.json' : '/config.json';
  const response = await fetch(configPath);
  cached = (await response.json()) as RuntimeConfig;
  return cached;
}
