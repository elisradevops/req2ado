import { test, expect } from '@playwright/test';
import { fixtureFor } from '../fixtures/documents';
import { openRunningJob } from '../fixtures/harness';

// BE-016: a job page holds at most one event stream, none while its tab stays hidden, and after a dropped stream it waits, checks the job
// over HTTP and only then opens one new stream. The page clock is under test control, so the waits below are exact.
test.describe('job event stream connection', () => {
  test('a tab hidden for longer than 15 s lets go of its stream, and opens one again when shown', async ({ page }) => {
    const h = await openRunningJob(page, fixtureFor('docx'));
    await h.setHidden(true);
    await h.tick(14_000);
    expect(await h.streams()).toEqual({ opened: 1, open: 1 });
    await h.tick(2_000);
    expect(await h.streams()).toEqual({ opened: 1, open: 0 });
    await h.tick(10 * 60_000);
    expect(await h.streams()).toEqual({ opened: 1, open: 0 });
    await h.setHidden(false);
    await expect.poll(() => h.streams()).toEqual({ opened: 2, open: 1 });
    expect(h.pageErrors).toEqual([]);
  });

  test('a short switch away from the tab keeps the same stream', async ({ page }) => {
    const h = await openRunningJob(page, fixtureFor('docx'));
    await h.setHidden(true);
    await h.tick(5_000);
    await h.setHidden(false);
    await h.tick(60_000);
    expect(await h.streams()).toEqual({ opened: 1, open: 1 });
  });

  test('a dropped stream is closed at once and replaced by exactly one, after a wait', async ({ page }) => {
    const h = await openRunningJob(page, fixtureFor('docx'));
    await h.streamError();
    expect(await h.streams()).toEqual({ opened: 1, open: 0 });
    await h.tick(1_000);
    await expect.poll(() => h.streams()).toEqual({ opened: 2, open: 1 });
    // A second drop right away waits longer (up to 2 s), never a tight loop.
    await h.streamError();
    await h.tick(400);
    expect(await h.streams()).toEqual({ opened: 2, open: 0 });
    await h.tick(1_600);
    await expect.poll(() => h.streams()).toEqual({ opened: 3, open: 1 });
    await h.tick(60_000);
    expect(await h.streams()).toEqual({ opened: 3, open: 1 });
  });

  test('a stream dropped after the job finished is not reopened, and the page shows the end state', async ({ page }) => {
    const h = await openRunningJob(page, fixtureFor('docx'));
    h.setJobStatus('failed');
    await h.streamError();
    await h.tick(1_000);
    await expect(page.getByTestId('live-run-panel')).toHaveCount(0);
    await h.tick(5 * 60_000);
    expect(await h.streams()).toEqual({ opened: 1, open: 0 });
    expect(h.pageErrors).toEqual([]);
  });
});
