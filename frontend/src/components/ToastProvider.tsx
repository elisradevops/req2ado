import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { Toast as RadixToast } from 'radix-ui';
import { X } from 'lucide-react';
import { cn } from '../lib/cn';
import { SEVERITY_ICON, type Severity } from '../ui/severityIcons';
import { toErrorDetails, type ErrorDetails } from '../lib/errorDetails';
import { ErrorDetailsDialog } from './ErrorDetailsDialog';

export interface ToastAction {
  label: string;
  onAction: () => void;
}

interface ToastItem {
  id: number;
  message: string;
  severity: Severity;
  action?: ToastAction;
}

interface ToastContextValue {
  // `action` adds one button to the toast (e.g. "Undo" after a review
  // mark). Clicking it runs onAction and dismisses the toast. A toast with
  // an action stays up longer, since the user needs time to reach it.
  showToast: (message: string, severity: Severity, action?: ToastAction) => void;
  // An error toast with a "Details" button that opens the full error
  // (message, status, request URL, redacted input/response, stack). `error`
  // is whatever the catch block caught -- an axios error, Error, or a
  // ready-made ErrorDetails (e.g. built from a chat error event).
  showErrorToast: (message: string, error: unknown) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const SEVERITY_ICON_CLASS: Record<Severity, string> = {
  info: 'text-info',
  success: 'text-ok',
  warning: 'text-warning',
  error: 'text-danger',
};

// DESIGN.md §5's geometry table: "Feedback | Alert / Toast: radius md.
// Left accent bar 4px in the severity's fill colour." Previously only the
// icon recolored per severity -- info/success/warning/error toasts were
// otherwise visually identical. Same base severity tokens the icon
// already uses (not the *-soft light tint, which is for a light
// background -- the toast itself stays a dark surface per §13's own rule
// grouping toasts with the rail/NarrationTicker/tooltips).
const SEVERITY_BORDER_CLASS: Record<Severity, string> = {
  info: 'border-l-info',
  success: 'border-l-ok',
  warning: 'border-l-warning',
  error: 'border-l-danger',
};

let nextToastId = 0;

const DEFAULT_TOAST_DURATION_MS = 4400;
const ACTION_TOAST_DURATION_MS = 7000;
const MAX_VISIBLE_TOASTS = 3;

export function ToastProvider({ children }: { children: ReactNode }): React.ReactElement {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const showToast = useCallback((message: string, severity: Severity, action?: ToastAction) => {
    const id = nextToastId++;
    // Capped so a run of quick actions (each leaving an Undo toast) can't
    // pile a tall stack of toasts over the page -- the oldest drops first.
    setToasts((prev) => [...prev, { id, message, severity, action }].slice(-MAX_VISIBLE_TOASTS));
  }, []);

  const [detailsOpenFor, setDetailsOpenFor] = useState<ErrorDetails | null>(null);

  const showErrorToast = useCallback(
    (message: string, error: unknown) => {
      const details = toErrorDetails(error);
      showToast(message, 'error', { label: 'Details', onAction: () => setDetailsOpenFor(details) });
    },
    [showToast],
  );

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  // A fresh { showToast } object literal every render would re-render
  // every consumer in the tree on each toast add/dismiss (any context
  // value change re-renders every subscriber, object identity or not).
  // showToast itself is already a stable useCallback reference, so this
  // only ever produces a new object when it doesn't need to.
  const contextValue = useMemo(() => ({ showToast, showErrorToast }), [showToast, showErrorToast]);

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      <RadixToast.Provider swipeDirection="right" duration={DEFAULT_TOAST_DURATION_MS}>
        {toasts.map((toast) => {
          const Icon = SEVERITY_ICON[toast.severity];
          return (
            <RadixToast.Root
              key={toast.id}
              duration={toast.action ? ACTION_TOAST_DURATION_MS : undefined}
              onOpenChange={(open) => {
                if (!open) dismiss(toast.id);
              }}
              className={cn(
                'flex min-w-[250px] max-w-[360px] items-start gap-2.5 rounded-md border-l-4 bg-ink-1 px-3.5 py-2.5 text-sm text-ink-on-dark shadow-dialog data-[state=open]:animate-[fadeIn_var(--duration-base)_var(--ease-out)] data-[state=closed]:animate-[fadeOut_var(--duration-exit)_var(--ease-in)] data-[swipe=end]:animate-[fadeOut_var(--duration-exit)_var(--ease-in)]',
                SEVERITY_BORDER_CLASS[toast.severity],
              )}
            >
              <Icon className={cn('mt-0.5 h-4 w-4 flex-none', SEVERITY_ICON_CLASS[toast.severity])} />
              <RadixToast.Description className="min-w-0 flex-1 break-words">{toast.message}</RadixToast.Description>
              {toast.action && (
                <RadixToast.Action
                  altText={`${toast.action.label}: ${toast.message}`}
                  onClick={toast.action.onAction}
                  className="flex-none rounded-sm px-1.5 py-0.5 text-sm font-semibold text-accent-on-dark hover:bg-white/10"
                >
                  {toast.action.label}
                </RadixToast.Action>
              )}
              <RadixToast.Close aria-label="Dismiss" className="flex-none text-ink-on-dark-dim hover:text-white">
                <X className="h-3.5 w-3.5" />
              </RadixToast.Close>
            </RadixToast.Root>
          );
        })}
        {/* Above a bar docked to the bottom of the screen (the review's Write bar, the new job's Start bar: `data-dock`), so a toast never covers
            the button it may be reporting on. The bar is about 80 px high on a wide screen and up to 150 px on a phone, where it stacks.
            While a modal dialog is open its footer holds the decision, so toasts go to the top of the screen instead (finding 2026-12-14). */}
        <RadixToast.Viewport className="fixed bottom-4 right-4 z-[100] flex w-[380px] max-w-[calc(100vw-32px)] flex-col gap-2 outline-none [body:has([data-dock])_&]:bottom-[calc(var(--dock-h,7rem)+1rem)] max-md:[body:has([data-dock])_&]:bottom-[calc(var(--dock-h,11rem)+1rem)] [body:has([role=dialog][data-state=open])_&]:!top-4 [body:has([role=dialog][data-state=open])_&]:!bottom-auto" />
      </RadixToast.Provider>
      <ErrorDetailsDialog details={detailsOpenFor} onClose={() => setDetailsOpenFor(null)} />
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast must be used within a ToastProvider');
  return context;
}
