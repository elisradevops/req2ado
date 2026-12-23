import { confirmedMessage, confirmFailedMessage, lastWriteFrom, linkedInsteadMessage, startStateNote } from '../src/modules/pipeline/write-outcome';

describe('lastWriteFrom', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 21, 10, 0, s));

  it('is null for a job never written', () => {
    expect(lastWriteFrom([{ message: 'Job created', createdAt: at(0) }])).toBeNull();
  });

  it('reads the created count, the items linked instead and the start-state notes of the last Write', () => {
    const note = startStateNote('Proposed', 'Epic', ['New', 'Active']);
    expect(
      lastWriteFrom([
        { message: confirmedMessage(5), createdAt: at(1) },
        { message: linkedInsteadMessage(2), createdAt: at(1) },
        { message: note, createdAt: at(2) },
      ]),
    ).toEqual({ outcome: 'succeeded', at: at(1).toISOString(), createdCount: 5, linkedInsteadCount: 2, startStateNotes: [note] });
  });

  it('a single linked item reads too', () => {
    expect(lastWriteFrom([{ message: confirmedMessage(0), createdAt: at(1) }, { message: linkedInsteadMessage(1), createdAt: at(2) }])?.linkedInsteadCount).toBe(1);
  });

  it('takes the latest Write: a failure after a success, or a success after a failure', () => {
    expect(lastWriteFrom([{ message: confirmedMessage(3), createdAt: at(1) }, { message: confirmFailedMessage('ADO down'), createdAt: at(5) }])).toEqual({
      outcome: 'failed', at: at(5).toISOString(), reason: 'ADO down',
    });
    expect(lastWriteFrom([{ message: confirmFailedMessage('ADO down'), createdAt: at(5) }, { message: confirmedMessage(3), createdAt: at(9) }])?.outcome).toBe('succeeded');
  });
});
