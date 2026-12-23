import { pairOrphans, type OrphanCandidate } from '../src/modules/pipeline/write-orphans';

// BE-016 follow-up: an item ADO created for an interrupted Write, but that was never recorded (the Write stopped between ADO's answer and
// the mapping row), must be recognised and kept on the retry, not created a second time.
describe('pairOrphans', () => {
  const windowStart = new Date('2026-12-22T06:39:00Z');
  const opts = { areaPath: 'Project\\Area1', windowStart, mappedAdoIds: new Set<number>() };
  const cand = (id: number, extra: Partial<OrphanCandidate> = {}): OrphanCandidate => ({
    id, type: 'Requirement', title: 'Power input', areaPath: 'Project\\Area1', createdAt: new Date('2026-12-22T06:39:13Z'), ...extra,
  });
  const entry = (localId: string, extra: Record<string, string> = {}) => ({ localId, type: 'Requirement', title: 'Power input', ...extra });

  it('pairs an entry with an unrecorded item of the same type, title and area created during the write', () => {
    expect(pairOrphans([entry('n1')], [cand(4576)], opts)).toEqual(new Map([['n1', 4576]]));
  });

  it('ignores an item that another (or this) job already recorded', () => {
    expect(pairOrphans([entry('n1')], [cand(4576)], { ...opts, mappedAdoIds: new Set([4576]) }).size).toBe(0);
  });

  it('ignores an item created before the write started, however well it matches', () => {
    expect(pairOrphans([entry('n1')], [cand(4576, { createdAt: new Date('2026-12-20T10:00:00Z') })], opts).size).toBe(0);
  });

  it('allows a little clock difference between Azure DevOps and this server at the start of the window', () => {
    expect(pairOrphans([entry('n1')], [cand(4576, { createdAt: new Date('2026-12-22T06:38:30Z') })], opts).size).toBe(1);
  });

  it('ignores an item with no creation time', () => {
    expect(pairOrphans([entry('n1')], [cand(4576, { createdAt: null })], opts).size).toBe(0);
  });

  it('needs the same type, the exact title and the same area path', () => {
    expect(pairOrphans([entry('n1')], [cand(1, { type: 'Feature' })], opts).size).toBe(0);
    expect(pairOrphans([entry('n1')], [cand(2, { title: 'Power input 2' })], opts).size).toBe(0);
    expect(pairOrphans([entry('n1')], [cand(3, { areaPath: 'Project\\Other' })], opts).size).toBe(0);
  });

  it('compares the area path and the type without regard to case', () => {
    expect(pairOrphans([entry('n1')], [cand(4, { areaPath: 'project\\area1', type: 'requirement' })], opts).size).toBe(1);
  });

  it('pairs each item with one entry only: two entries with the same title take two items, in order', () => {
    const paired = pairOrphans([entry('n1'), entry('n2'), entry('n3')], [cand(4577), cand(4576)], opts);
    expect(paired).toEqual(new Map([['n1', 4576], ['n2', 4577]]));
  });

  it('pairs nothing when there is nothing to pair', () => {
    expect(pairOrphans([], [cand(1)], opts).size).toBe(0);
    expect(pairOrphans([entry('n1')], [], opts).size).toBe(0);
  });
});
