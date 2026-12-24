/**
 * Azure DevOps Server extension SDK bridge, modeled on docgen-frontend/src/adoSdk.js.
 *
 * Uses RequireJS (`./lib/require.js`) to load the bundled `VSS/SDK` (`./lib/SDK.js`)
 * only when ADO host signals are detected, so standalone web mode has zero SDK overhead.
 */

export interface AdoProjectContext {
  id?: string;
  name: string;
}

export interface AdoSdkInstance {
  init?: (options?: { loaded?: boolean; applyTheme?: boolean }) => Promise<void> | void;
  ready?: () => Promise<void>;
  notifyLoadSucceeded?: () => void;
  getHost?: () => { host?: { uri?: string; url?: string }; webContext?: AdoWebContext } | null;
  getWebContext?: () => AdoWebContext | null;
  getPageContext?: () => { project?: AdoProjectContext } | null;
  getAccessToken?: () => Promise<string>;
}

export interface AdoWebContext {
  project?: AdoProjectContext;
  collection?: { id?: string; name?: string; uri?: string; url?: string };
  account?: { uri?: string };
  host?: { uri?: string };
}

export interface AdoContextResult {
  isAdo: boolean;
  sdk?: AdoSdkInstance;
  webContext?: AdoWebContext | null;
  project?: AdoProjectContext | null;
  collectionUri?: string;
  accessToken?: string;
}

type RequireJsFn = {
  (deps: string[], onLoad: (sdk: AdoSdkInstance | null) => void, onError?: (err: unknown) => void): void;
  config?: (cfg: { baseUrl: string; paths: Record<string, string> }) => void;
};

declare global {
  interface Window {
    requirejs?: RequireJsFn;
    require?: RequireJsFn;
    APP_CONFIG?: { apiBaseUrl?: string };
  }
}

let sdkPromise: Promise<AdoSdkInstance | null> | null = null;
let initPromise: Promise<AdoContextResult> | null = null;
let cachedSdk: AdoSdkInstance | null = null;

function hasAnySearchParam(params: URLSearchParams, names: string[]): boolean {
  return names.some((name) => params.has(name));
}

function isAzureDevOpsHost(value: string): boolean {
  try {
    const url = new URL(String(value || ''));
    const host = (url.hostname || '').toLowerCase();
    return host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
  } catch {
    return false;
  }
}

function hasAdoHostSignals(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;

  const params = new URLSearchParams(window.location.search || '');
  if (
    hasAnySearchParam(params, [
      'hostorigin',
      'hostOrigin',
      'extensionId',
      'instanceId',
      'ms.vss-web.extension-data',
    ])
  ) {
    return true;
  }

  const href = String(window.location.href || '').toLowerCase();
  if (href.includes('/_apps/hub/') || href.includes('/_apis/public/gallery/')) {
    return true;
  }

  // Azure DevOps extensions run in an iframe and referrer is usually the host page.
  if (window.self !== window.top && isAzureDevOpsHost(document.referrer || '')) {
    return true;
  }

  return false;
}

export function deriveNamesFromUrl(rawUrl: string): { collectionName: string; projectName: string } {
  try {
    const url = new URL(rawUrl);
    const segments = url.pathname
      .split('/')
      .filter(Boolean)
      .filter((s) => !s.startsWith('_'));
    if (segments.length >= 2) {
      // On-prem TFS often looks like /tfs/<Collection>/<Project>/_apps/...
      if (segments[0].toLowerCase() === 'tfs' && segments.length >= 3) {
        return { collectionName: decodeURIComponent(segments[1]), projectName: decodeURIComponent(segments[2]) };
      }
      return { collectionName: decodeURIComponent(segments[0]), projectName: decodeURIComponent(segments[1]) };
    }
    if (segments.length === 1) {
      return { collectionName: decodeURIComponent(segments[0]), projectName: '' };
    }
  } catch {
    // ignore malformed URL
  }
  return { collectionName: '', projectName: '' };
}

export function normalizeCollectionUri(rawUri: string, collectionName?: string, projectName?: string): string {
  if (!rawUri) return '';
  let uri = rawUri.trim().replace(/\/+$/, '');
  if (projectName) {
    const suffix = `/${projectName}`;
    if (uri.toLowerCase().endsWith(suffix.toLowerCase())) {
      uri = uri.slice(0, -suffix.length);
    }
  }
  if (collectionName && !uri.toLowerCase().endsWith(`/${collectionName.toLowerCase()}`)) {
    // Only append collectionName if the URI looks like a bare host or /tfs root.
    try {
      const parsed = new URL(uri);
      const path = parsed.pathname.replace(/\/+$/, '');
      if (path === '' || path.toLowerCase() === '/tfs') {
        uri = `${uri}/${collectionName}`;
      }
    } catch {
      // leave as-is
    }
  }
  return uri;
}

function getRequireJs(): RequireJsFn | null {
  if (typeof window === 'undefined') return null;
  return window.requirejs || window.require || null;
}

function configureRequireJs(): RequireJsFn | null {
  const req = getRequireJs();
  if (!req) return null;
  try {
    const baseUrl = new URL('.', window.location.href).toString();
    req.config?.({
      baseUrl,
      paths: {
        VSS: 'lib',
        XDM: 'lib/XDM',
        tslib: 'lib/tslib',
      },
    });
  } catch {
    // ignore config errors
  }
  return req;
}

/**
 * Synchronous check for ADO iframe embedding. Needed before any HTTP/SSE/WS
 * request fires so authTransport selects Bearer vs cookie transport immediately.
 */
export function isAdoEmbedded(): boolean {
  return hasAdoHostSignals();
}

export async function loadAdoSdk(): Promise<AdoSdkInstance | null> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve) => {
    const req = configureRequireJs();
    if (!req) {
      resolve(null);
      return;
    }
    req(['VSS/SDK'], (SDK) => resolve(SDK || null), () => resolve(null));
  });
  return sdkPromise;
}

export async function initAdoContext(): Promise<AdoContextResult> {
  if (initPromise) return initPromise;
  initPromise = (async (): Promise<AdoContextResult> => {
    if (!hasAdoHostSignals()) {
      return { isAdo: false };
    }

    const SDK = await loadAdoSdk();
    if (!SDK || typeof SDK.init !== 'function') {
      return { isAdo: false };
    }

    let initialized = true;
    try {
      const initResult = SDK.init({ loaded: false, applyTheme: false });
      if (initResult && typeof initResult.then === 'function') {
        initialized = await Promise.race([
          initResult.then(() => true).catch(() => false),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
        ]);
      }
    } catch {
      initialized = false;
    }
    if (!initialized) return { isAdo: false };

    let ready = true;
    if (typeof SDK.ready === 'function') {
      ready = await Promise.race([
        SDK.ready().then(() => true).catch(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
      ]);
    }
    if (!ready) return { isAdo: false };

    cachedSdk = SDK;

    const hostInfo = typeof SDK.getHost === 'function' ? SDK.getHost() : null;
    const webContext =
      (typeof SDK.getWebContext === 'function' && SDK.getWebContext()) ||
      hostInfo?.webContext ||
      null;

    let project: AdoProjectContext | null = webContext?.project ?? null;
    try {
      if ((!project || !project.id) && typeof SDK.getPageContext === 'function') {
        const pageContext = SDK.getPageContext();
        if (pageContext?.project?.name) {
          project = { ...project, ...pageContext.project };
        }
      }
    } catch {
      // ignore pageContext errors
    }

    let collectionUri =
      webContext?.collection?.uri ||
      webContext?.collection?.url ||
      hostInfo?.host?.uri ||
      hostInfo?.host?.url ||
      webContext?.account?.uri ||
      webContext?.host?.uri ||
      '';

    if (!collectionUri && typeof document !== 'undefined' && document.referrer) {
      try {
        const ref = new URL(document.referrer);
        let refBase = ref.origin + ref.pathname;
        if (refBase.includes('/_apps/')) refBase = refBase.split('/_apps/')[0];
        if (project?.name && refBase.toLowerCase().endsWith(`/${project.name.toLowerCase()}`)) {
          refBase = refBase.slice(0, -project.name.length - 1);
        }
        if (refBase && !refBase.includes('/_apis/public/gallery/')) {
          collectionUri = refBase;
        }
      } catch {
        // ignore referrer parse errors
      }
    }

    let collectionName = webContext?.collection?.name || '';
    if ((!collectionName || !project?.name) && typeof document !== 'undefined' && document.referrer) {
      const fromRef = deriveNamesFromUrl(document.referrer);
      if (!collectionName) collectionName = fromRef.collectionName || collectionName;
      if (!project?.name && fromRef.projectName) project = { name: fromRef.projectName };
    }

    let accessToken = '';
    try {
      if (typeof SDK.getAccessToken === 'function') {
        accessToken = await SDK.getAccessToken();
      }
    } catch {
      // ignore token errors
    }

    return {
      isAdo: true,
      sdk: SDK,
      webContext,
      project,
      collectionUri: normalizeCollectionUri(collectionUri, collectionName, project?.name),
      accessToken,
    };
  })();
  return initPromise;
}

/** Requests a fresh short-lived ADO access token from the host SDK (used before Confirm/writeback). */
export async function getFreshAdoAccessToken(): Promise<string | null> {
  if (!cachedSdk || typeof cachedSdk.getAccessToken !== 'function') return null;
  try {
    const token = await cachedSdk.getAccessToken();
    return token || null;
  } catch {
    return null;
  }
}

/** Test-only reset helper. */
export function _resetAdoSdkForTests(): void {
  sdkPromise = null;
  initPromise = null;
  cachedSdk = null;
}
