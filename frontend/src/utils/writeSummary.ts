import type { WritePreview } from '../api/jobs';
import type { ApprovalBreakdown } from './approvalBreakdown';
import { warningGroup, type WarningGroup } from './warningKinds';
import type { WarningRecord } from './warnings';

// The words of the final write summary (P17d). The numbers come from the server's preview; this file only phrases them, so it holds no
// write rules. A line's tone is 'notice' when the reviewer should look twice before writing.
export interface SummaryLine {
  id: 'create' | 'excluded' | 'parent-links' | 'figures' | 'figures-advisory' | 'figures-unavailable' | 'existing' | 'trace-links' | 'review';
  text: string;
  tone: 'plain' | 'notice';
}

const TYPE_ORDER = ['Epic', 'Feature', 'Requirement'];

// An Affects link, whichever process template names it (System.LinkTypes.Affects-Forward, Microsoft.VSTS.Common.Affects-Forward).
export function isAffects(referenceName: string): boolean {
  return referenceName.endsWith('Affects-Forward');
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

// "1 Epic, 2 Features, 5 Requirements": the created items by type, in tree order (said by the create line and the created tile).
function createdBreakdown(preview: WritePreview): string {
  const types = Object.keys(preview.createdByType).sort((a, b) => {
    const rank = (type: string) => (TYPE_ORDER.includes(type) ? TYPE_ORDER.indexOf(type) : TYPE_ORDER.length);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return types.map((type) => plural(preview.createdByType[type], type)).join(', ');
}

// The numbers a reviewer reads first, one tile each: what is created, how many links are added, how many existing items change.
// A figures tile joins them only when figures are to be attached. The numbers are the server's; this only groups and words them.
export interface SummaryTile {
  id: 'created' | 'links' | 'changed' | 'figures';
  value: number;
  label: string;
  caption: string;
  // 'notice' when an existing item is touched: the reviewer should look twice (the same tone as the "existing" line).
  tone: 'plain' | 'notice';
}

export function writeTiles(preview: WritePreview): SummaryTile[] {
  const links = preview.parentLinks + preview.traceLinks.planned;
  const existing = preview.existingChanges;
  // Customer links are Affects links, said apart from the other trace links.
  const affects = existing.flatMap((change) => change.links).filter((link) => isAffects(link.referenceName)).length;
  const otherTrace = Math.max(0, preview.traceLinks.planned - affects);
  const linkParts = [
    preview.parentLinks > 0 ? plural(preview.parentLinks, 'parent link') : null,
    affects > 0 ? plural(affects, 'Affects link') : null,
    otherTrace > 0 ? plural(otherTrace, 'trace link') : null,
  ].filter((part): part is string => part !== null);
  const created = preview.createdTotal > 0 ? createdBreakdown(preview) : preview.alreadyWritten > 0 ? `${plural(preview.alreadyWritten, 'item')} already written` : '';
  const changed = preview.existingItemsChanged;
  const tiles: SummaryTile[] = [
    { id: 'created', value: preview.createdTotal, label: 'created', caption: created, tone: 'plain' },
    { id: 'links', value: links, label: 'links added', caption: linkParts.join(', '), tone: 'plain' },
    { id: 'changed', value: changed, label: 'changed', caption: existing.length > 0 ? existing.map((change) => `#${change.adoId}`).join(', ') : changed > 0 ? 'Existing items' : 'No existing item touched', tone: changed > 0 ? 'notice' : 'plain' },
  ];
  if (preview.figuresToAttach > 0) {
    tiles.push({ id: 'figures', value: preview.figuresToAttach, label: preview.figuresToAttach === 1 ? 'figure' : 'figures', caption: 'Attached to their items', tone: 'plain' });
  }
  return tiles;
}

// Whether the write has anything left to do (the server decides; a retry after a failed write can have only links or figures left).
export function writeHasWork(preview: WritePreview): boolean {
  return preview.hasWork;
}

// Only figures are left (the server decides): nothing is created and no link is added, but figures are still attached.
export function isFiguresOnlyWrite(preview: WritePreview): boolean {
  return preview.figuresOnly;
}

// "2 parent links and 1 trace link remain" (without the full stop), or null when no link remains.
export function remainingLinksPhrase(preview: WritePreview): string | null {
  const parts = [
    preview.parentLinks > 0 ? plural(preview.parentLinks, 'parent link') : null,
    preview.traceLinks.planned > 0 ? plural(preview.traceLinks.planned, 'trace link') : null,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  const count = preview.parentLinks + preview.traceLinks.planned;
  return `${parts.join(' and ')} ${parts.length === 1 && count === 1 ? 'remains' : 'remain'}`;
}

// `noticeCount`: how many of the directly excluded items were left out by default as a document notice, not by the reviewer.
// `listedApart`: the write dialog lists exclusions, skipped trace links and unreviewed items once, in its own short list beside their
// actions (finding 2026-12-14), so these lines leave them out instead of saying them twice.
export function writeSummaryLines(preview: WritePreview, review: ApprovalBreakdown, noticeCount = 0, listedApart = false): SummaryLine[] {
  const lines: SummaryLine[] = [];
  const figuresOnly = isFiguresOnlyWrite(preview);
  const remaining = preview.createdTotal === 0 ? remainingLinksPhrase(preview) : null;
  if (remaining) {
    const written = preview.alreadyWritten > 0 ? ` ${plural(preview.alreadyWritten, 'item')} ${preview.alreadyWritten === 1 ? 'is' : 'are'} already written.` : '';
    lines.push({ id: 'create', text: `Nothing new to create; ${remaining}.${written}`, tone: 'plain' });
  } else if (figuresOnly) {
    lines.push({ id: 'create', text: 'No new items will be created.', tone: 'plain' });
  } else if (preview.createdTotal === 0) {
    lines.push({ id: 'create', text: 'Nothing will be created.', tone: 'notice' });
  } else {
    lines.push({ id: 'create', text: `${plural(preview.createdTotal, 'new work item')}: ${createdBreakdown(preview)}.`, tone: 'plain' });
  }

  const excludedTotal = preview.excluded.direct + preview.excluded.viaAncestor;
  if (excludedTotal > 0 && !listedApart) {
    const notices = Math.min(noticeCount, preview.excluded.direct);
    const byYou = preview.excluded.direct - notices;
    const why = [
      notices > 0 ? `${notices.toLocaleString()} left out as a notice` : null,
      byYou > 0 ? `${byYou.toLocaleString()} excluded by you` : null,
      preview.excluded.viaAncestor > 0 ? `${preview.excluded.viaAncestor.toLocaleString()} under an excluded parent` : null,
    ].filter((part): part is string => part !== null);
    lines.push({ id: 'excluded', text: `${plural(excludedTotal, 'item')} left out: ${why.join(', ')}.`, tone: 'plain' });
  }

  if (preview.parentLinks > 0) {
    lines.push({
      id: 'parent-links',
      text: `${plural(preview.parentLinks, 'parent link')} will be added.`,
      tone: 'plain',
    });
  }

  if (preview.figuresToAttach > 0) {
    const text = figuresOnly
      ? `${plural(preview.figuresToAttach, 'figure')} ${preview.figuresToAttach === 1 ? 'will be attached to its item' : 'will be attached to their items'} in Azure DevOps.`
      : `${plural(preview.figuresToAttach, 'figure')} will be attached.`;
    lines.push({ id: 'figures', text, tone: 'plain' });
    lines.push({
      id: 'figures-advisory',
      text: 'Figures are attached by position. Check each one next to its item before you write.',
      tone: 'plain',
    });
  }

  if (preview.figuresUnavailable > 0) {
    lines.push({
      id: 'figures-unavailable',
      text: `${plural(preview.figuresUnavailable, 'figure')} could not be loaded and will not be attached.`,
      tone: 'notice',
    });
  }

  if (preview.existingGettingChildren > 0 || preview.existingWithoutNewParentLink > 0) {
    const sentences: string[] = [];
    if (preview.existingGettingChildren > 0) {
      sentences.push(`${plural(preview.existingGettingChildren, 'existing item')} will get new children.`);
    }
    if (preview.existingWithoutNewParentLink > 0) {
      sentences.push(
        `${plural(preview.existingWithoutNewParentLink, 'existing item')} keep${preview.existingWithoutNewParentLink === 1 ? 's' : ''} ` +
          `their current parent: no parent link is added to ${preview.existingWithoutNewParentLink === 1 ? 'it' : 'them'}.`,
      );
    }
    lines.push({ id: 'existing', text: sentences.join(' '), tone: 'notice' });
  }

  if (preview.traceLinks.planned > 0 || preview.traceLinks.skipped > 0) {
    const sentences: string[] = [];
    if (preview.traceLinks.planned > 0) sentences.push(`${plural(preview.traceLinks.planned, 'trace link')} will be added.`);
    if (preview.traceLinks.skipped > 0 && !listedApart) {
      sentences.push(
        `${plural(preview.traceLinks.skipped, 'trace link')} will not be added because the linked item is excluded, not written or not resolved.`,
      );
    }
    if (sentences.length > 0) lines.push({ id: 'trace-links', text: sentences.join(' '), tone: preview.traceLinks.skipped > 0 && !listedApart ? 'notice' : 'plain' });
  }

  if (preview.createdTotal > 0) {
    const parts = [
      review.edited > 0 ? `${review.edited.toLocaleString()} edited` : null,
      review.single > 0 ? `${review.single.toLocaleString()} approved one by one` : null,
      review.group > 0 ? `${review.group.toLocaleString()} marked reviewed from a warning list` : null,
      review.bulkSpotChecked > 0 ? `${review.bulkSpotChecked.toLocaleString()} approved in bulk after you looked at them` : null,
      review.bulk > 0 ? `${review.bulk.toLocaleString()} approved in bulk without being looked at` : null,
      review.earlier > 0 ? `${review.earlier.toLocaleString()} reviewed earlier` : null,
      review.notReviewed > 0 && !listedApart ? `${review.notReviewed.toLocaleString()} not reviewed` : null,
    ].filter((part): part is string => part !== null);
    // Only a summary of review that has happened, or an unreviewed gap, is worth a line.
    if (parts.length > 0) {
      lines.push({ id: 'review', text: `Review: ${parts.join(', ')}.`, tone: (review.notReviewed > 0 && !listedApart) || review.bulk > 0 ? 'notice' : 'plain' });
    }
  }
  return lines;
}

export interface WarningCounts {
  open: Record<WarningGroup, number>;
  handled: number;
}

// Warnings the reviewer has not marked handled, by group, and how many they marked handled. Advisory: the write never reads them.
export function countWarningsForWrite(warnings: WarningRecord[]): WarningCounts {
  const result: WarningCounts = { open: { fix: 0, review: 0, info: 0 }, handled: 0 };
  for (const warning of warnings) {
    if (warning.acknowledged) result.handled += 1;
    else result.open[warningGroup(warning)] += 1;
  }
  return result;
}
