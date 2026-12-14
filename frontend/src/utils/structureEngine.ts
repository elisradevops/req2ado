import type { StructureEngineStatus } from '../api/jobs';

/** Whether the Semantic Structure Engine builds the job: anything but the legacy rollback (an older server names it 'candidate_c'). */
export function isSseEngine(status: Pick<StructureEngineStatus, 'engine'> | null | undefined): boolean {
  return Boolean(status) && status!.engine !== 'legacy';
}
