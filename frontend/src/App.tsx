import { useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { RouteGuard } from './components/RouteGuard';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ToastProvider } from './components/ToastProvider';
import { Login } from './pages/Login';
import { JobsList } from './pages/JobsList';
import { NewJobWizard } from './pages/NewJobWizard';
import { BatchJobWizard } from './pages/BatchJobWizard';
import { BatchStatus } from './pages/BatchStatus';
import { JobDetail } from './pages/JobDetail';
import { ImproveRequirementPreview } from './pages/ImproveRequirementPreview';
import { NotFound } from './pages/NotFound';
import { Wiki } from './pages/Wiki';
import { KnowledgeBase } from './pages/KnowledgeBase';
import { Settings } from './pages/Settings';
import { initAdoContext, isAdoEmbedded } from './lib/adoSdk';
import { adoSsoLogin } from './api/auth';
import { setSessionBearerToken } from './api/authTransport';
import { useAuthStore } from './store/authStore';
import { useAdoContextStore } from './store/adoContextStore';

function AppRouter({ embedded, children }: { embedded: boolean; children: ReactNode }): React.ReactElement {
  return embedded ? <HashRouter>{children}</HashRouter> : <BrowserRouter>{children}</BrowserRouter>;
}

export function App(): React.ReactElement {
  const embedded = isAdoEmbedded();
  const [adoBootReady, setAdoBootReady] = useState(!embedded);
  const [adoBootError, setAdoBootError] = useState<string | null>(null);

  useEffect(() => {
    if (!embedded) return;
    let mounted = true;
    (async () => {
      try {
        const ctx = await initAdoContext();
        if (!mounted) return;
        if (ctx.isAdo) {
          useAdoContextStore.getState().setAdoContext({
            isAdo: true,
            ready: true,
            collectionUri: ctx.collectionUri ?? null,
            project: ctx.project ?? null,
          });
          if (ctx.collectionUri && ctx.accessToken) {
            const sso = await adoSsoLogin(ctx.collectionUri, ctx.accessToken);
            if (!mounted) return;
            setSessionBearerToken(sso.sessionToken);
            useAuthStore.getState().login(ctx.collectionUri, sso.displayName, sso.userId, {
              email: sso.email ?? null,
              accountName: sso.accountName ?? null,
            });
          }
          try {
            ctx.sdk?.notifyLoadSucceeded?.();
          } catch {
            // ignore notify errors
          }
        } else {
          // Host signals were present (e.g. local visual simulation with ?hostOrigin=...)
          // without a real RequireJS VSS/SDK frame: still enable ADO compact shell mode.
          useAdoContextStore.getState().setAdoContext({ isAdo: true, ready: true });
        }
      } catch (err: unknown) {
        if (!mounted) return;
        const message = err instanceof Error ? err.message : 'Azure DevOps SSO sign-in failed.';
        setAdoBootError(message);
        useAdoContextStore.getState().setAdoContext({ isAdo: true, ready: true, error: message });
      } finally {
        if (mounted) setAdoBootReady(true);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [embedded]);

  if (!adoBootReady) {
    return (
      <div className="flex h-screen items-center justify-center bg-canvas text-sm font-medium text-ink-2">
        Connecting to Azure DevOps…
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <ToastProvider>
        <AppRouter embedded={embedded}>
          {adoBootError && (
            <div className="border-b border-hairline-strong bg-surface-alt px-4 py-2 text-xs text-ink-2">
              Azure DevOps SSO could not complete automatically ({adoBootError}). You can sign in manually below.
            </div>
          )}
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route
              path="/*"
              element={
                <RouteGuard>
                  <AppShell>
                    <Routes>
                      <Route path="/" element={<Navigate to="/jobs" replace />} />
                      <Route path="/jobs" element={<JobsList />} />
                      <Route path="/jobs/new" element={<NewJobWizard />} />
                      <Route path="/jobs/batch/new" element={<BatchJobWizard />} />
                      <Route path="/jobs/batch/:batchId" element={<BatchStatus />} />
                      <Route path="/jobs/:id" element={<JobDetail />} />
                      <Route path="/improve/:workItemId" element={<ImproveRequirementPreview />} />
                      <Route path="/knowledge-base" element={<KnowledgeBase />} />
                      <Route path="/help" element={<Wiki />} />
                      <Route path="/settings" element={<Settings />} />
                      <Route path="*" element={<NotFound />} />
                    </Routes>
                  </AppShell>
                </RouteGuard>
              }
            />
          </Routes>
        </AppRouter>
      </ToastProvider>
    </ErrorBoundary>
  );
}
