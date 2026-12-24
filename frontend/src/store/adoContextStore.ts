import { create } from 'zustand';
import type { AdoProjectContext } from '../lib/adoSdk';

interface AdoContextState {
  isAdo: boolean;
  ready: boolean;
  collectionUri: string | null;
  project: AdoProjectContext | null;
  error: string | null;
  setAdoContext: (ctx: {
    isAdo: boolean;
    ready: boolean;
    collectionUri?: string | null;
    project?: AdoProjectContext | null;
    error?: string | null;
  }) => void;
}

export const useAdoContextStore = create<AdoContextState>((set) => ({
  isAdo: false,
  ready: false,
  collectionUri: null,
  project: null,
  error: null,
  setAdoContext: (ctx) =>
    set({
      isAdo: ctx.isAdo,
      ready: ctx.ready,
      collectionUri: ctx.collectionUri ?? null,
      project: ctx.project ?? null,
      error: ctx.error ?? null,
    }),
}));

export const useIsAdoMode = (): boolean => useAdoContextStore((state) => state.isAdo);
export const useAdoProject = (): AdoProjectContext | null => useAdoContextStore((state) => state.project);
