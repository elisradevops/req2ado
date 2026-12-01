// Which structure engine builds a new job (owner decision 2026-12-01: Candidate C replaces the legacy builders). Ingestion's
// GET /structure/status is the one source of the settings; this decides one submit from them, the same way for the wizard's status line
// and for the server, so what the reviewer is shown is what the job gets.
//
//   STRUCTURE_ENGINE=legacy                 the explicit emergency rollback: every new job is built by the legacy engine
//   STRUCTURE_ENGINE_SCOPE (area prefixes)  initial activation: Candidate C only for these area paths, the legacy engine elsewhere
//   otherwise                               Candidate C, which needs reading storage: without it a job is refused, never switched
export interface StructureStatus {
  engine: 'candidate_c' | 'legacy';
  storageAuthorized: boolean;
  scope: string[];
}

export interface EngineDecision {
  engine: 'candidate_c' | 'legacy';
  reason: 'default' | 'rollback' | 'outside_scope';
  storageAuthorized: boolean;
}

const normalized = (path: string): string => path.trim().replace(/\\+$/, '').toLowerCase();

/** An area path is in scope when it is a scope entry or lies under one (Azure DevOps paths are not case sensitive). */
export function inActivationScope(areaPath: string, scope: string[]): boolean {
  const area = normalized(areaPath);
  return scope.some((entry) => {
    const prefix = normalized(entry);
    return prefix.length > 0 && (area === prefix || area.startsWith(`${prefix}\\`));
  });
}

export function engineFor(status: StructureStatus, areaPath: string): EngineDecision {
  if (status.engine === 'legacy') return { engine: 'legacy', reason: 'rollback', storageAuthorized: status.storageAuthorized };
  if (status.scope.length > 0 && !inActivationScope(areaPath, status.scope)) {
    return { engine: 'legacy', reason: 'outside_scope', storageAuthorized: status.storageAuthorized };
  }
  return { engine: 'candidate_c', reason: 'default', storageAuthorized: status.storageAuthorized };
}
