// How the items that will be written were reviewed, for the final write summary (P17d). UI session only: nothing here is stored or
// sent, so a reload starts every approved item as "reviewed earlier". Which items will be written comes from the server's preview.
// 'group' is an approval made in the review wizard (decision 7): many items in one decision.
export type ApprovalMethod = 'single' | 'group';

export interface ApprovalBreakdown {
  edited: number;
  single: number;
  // Approved in the review wizard.
  group: number;
  // Reviewed, but not in this page session.
  earlier: number;
  notReviewed: number;
}

export function approvalBreakdown({
  createdLocalIds,
  reviewedIds,
  methods,
  editedIds,
}: {
  createdLocalIds: string[];
  reviewedIds: Set<string>;
  methods: Map<string, ApprovalMethod>;
  editedIds: Set<string>;
}): ApprovalBreakdown {
  const result: ApprovalBreakdown = { edited: 0, single: 0, group: 0, earlier: 0, notReviewed: 0 };
  for (const localId of createdLocalIds) {
    if (!reviewedIds.has(localId)) {
      result.notReviewed += 1;
      continue;
    }
    // An edit changes the text the reviewer approved, so it is counted as an edit however it was then approved.
    if (editedIds.has(localId)) result.edited += 1;
    else if (methods.get(localId) === 'single') result.single += 1;
    else if (methods.get(localId) === 'group') result.group += 1;
    else result.earlier += 1;
  }
  return result;
}
