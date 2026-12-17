import { useCallback, useEffect, useState } from 'react';
import { Plus, RotateCcw, X } from 'lucide-react';
import {
  getKbProfile,
  getKbScope,
  getKbScopes,
  getRubric,
  putRubric,
  rebuildProfile,
  type KbProfile,
  type Rubric,
  type RubricCategory,
  type RubricCheck,
  type RubricCondition,
  type RubricInput,
} from '../api/kb';
import { ReadOnlyChecks, RubricChecks, checksAreValid } from './RubricChecks';
import { CategoryConditions, RubricContradictions, RubricCoverage, RubricNotGraded, RubricOutdatedNotice } from './RubricConditions';
import { conflictEntry, conflictOrganisation, conflictYours } from '../utils/kbConflicts';
import { useToast } from './ToastProvider';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { Chip } from '../ui/Chip';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { SectionCard } from '../ui/SectionCard';
import { Skeleton } from '../ui/Skeleton';
import { TextArea, TextField } from '../ui/TextField';
import { formatDate } from '../utils/formatDateTime';

interface Row {
  name: string;
  passCondition: string;
  /** The text the rubric derived (what an unpin hands the category back to). */
  derived: string;
  pinned: boolean;
  custom: boolean;
  mergedFrom: string[];
  index: number;
  /** How it is judged; `checksPinned`: the user set them (sent with the pin), else they are the rubric's. */
  checks: RubricCheck[];
  baseChecks: RubricCheck[];
  checksPinned: boolean;
  drafted: boolean;
  /** What the knowledge base states it requires (none for the user's own or the built-in rubric). */
  conditions: RubricCondition[];
  goodExamples: string[];
  badExamples: string[];
}

const conditionCheck = (condition: string): RubricCheck[] => [{ kind: 'judgment', question: condition }];

const norm = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

function rowsOf(rubric: Rubric): Row[] {
  return rubric.categories.map((c: RubricCategory, index) => ({
    name: c.name,
    passCondition: c.passCondition ?? '',
    derived: c.basePassCondition ?? c.passCondition ?? '',
    pinned: c.pinned || c.origin === 'custom',
    custom: c.origin === 'custom',
    mergedFrom: c.mergedFrom,
    index,
    checks: c.checks ?? conditionCheck(c.passCondition ?? ''),
    baseChecks: c.baseChecks ?? c.checks ?? [],
    checksPinned: c.checksPinned ?? false,
    drafted: c.checksDrafted ?? true,
    conditions: c.conditions ?? [],
    goodExamples: c.goodExamples ?? [],
    badExamples: c.badExamples ?? [],
  }));
}

function payloadOf(rows: Row[], removed: string[]): RubricInput {
  return {
    pinned: rows
      .filter((r) => r.pinned)
      .map((r) => ({
        name: r.name,
        passCondition: r.passCondition,
        ...(r.checksPinned ? { checks: r.checks } : {}),
      })),
    removed,
  };
}

/**
 * The rubric the user's jobs are graded against, as something to review and control: every category with its pass condition and where it
 * comes from (their knowledge base, or the built-in rubric), what was merged into it, and what they pinned, added or removed. Pins are the
 * user's decision: they hold for every job and survive a rebuild of the profile.
 */
export function RubricPanel(): React.ReactElement {
  const { showToast, showErrorToast } = useToast();
  const [rubric, setRubric] = useState<Rubric | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [removedRows, setRemovedRows] = useState<Row[]>([]); // removed in this session: can come back with their text
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCondition, setNewCondition] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  // What the profile says about the knowledge base (outdated, contradictions, sentences not graded); null while unread or unreadable: the
  // rubric is shown without it.
  const [profile, setProfile] = useState<KbProfile | null>(null);
  const [canRebuild, setCanRebuild] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildRequested, setRebuildRequested] = useState(false);

  const adopt = useCallback((next: Rubric) => {
    setRubric(next);
    setRows(rowsOf(next));
    setRemoved(next.removed);
    setRemovedRows([]);
  }, []);

  const load = useCallback(() => {
    setLoadFailed(false);
    setRubric(null);
    void (async () => {
      const next = await getRubric();
      if (!next || !Array.isArray(next.categories)) throw new Error('unexpected answer');
      adopt(next);
    })().catch(() => setLoadFailed(true));
  }, [adopt]);

  useEffect(load, [load]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const next = await getKbProfile();
      if (live && next && Array.isArray(next.conflicts)) setProfile(next);
    })().catch(() => undefined); // best-effort: the rubric stands without it
    // The user's own rubric is theirs to rebuild; the organisation's only an administrator's (the server refuses anyone else).
    void (async () => {
      const allowed = getKbScope() === 'organisation' ? (await getKbScopes()).isAdmin === true : true;
      if (live) setCanRebuild(allowed);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  async function rebuild(): Promise<void> {
    setRebuilding(true);
    try {
      await rebuildProfile();
      setRebuildRequested(true);
    } catch (err) {
      showErrorToast('Could not start rebuilding the rubric.', err);
    } finally {
      setRebuilding(false);
    }
  }

  const initial = rubric ? JSON.stringify(payloadOf(rowsOf(rubric), rubric.removed)) : '';
  const dirty = rubric !== null && JSON.stringify(payloadOf(rows, removed)) !== initial;
  const valid = rows.every((r) => !r.checksPinned || checksAreValid(r.checks));
  // A name is taken when a category, or a wording merged into one, already has it: a pin by that name would take that category over.
  const taken = new Set([
    ...rows.flatMap((r) => [r.name, ...r.mergedFrom].map(norm)),
    ...removedRows.flatMap((r) => [r.name, ...r.mergedFrom].map(norm)),
    ...removed.map(norm),
  ]);
  const duplicate = newName.trim() !== '' && taken.has(norm(newName));
  const canAdd = newName.trim() !== '' && newCondition.trim() !== '' && !duplicate;

  const edit = (name: string, passCondition: string) => setRows((prev) => prev.map((r) => (r.name === name ? { ...r, passCondition, pinned: true } : r))); // editing pins
  // Editing the checks pins the category too.
  const editChecks = (name: string, checks: RubricCheck[]) =>
    setRows((prev) => prev.map((r) => (r.name === name ? { ...r, checks, checksPinned: true, drafted: true, pinned: true } : r)));
  const setPinned = (name: string, pinned: boolean) =>
    setRows((prev) =>
      prev.map((r) =>
        r.name !== name
          ? r
          : pinned
            ? { ...r, pinned }
            : // unpinning hands it back: the derived pass condition and checks
              {
                ...r,
                pinned,
                passCondition: r.derived,
                checks: r.baseChecks.length > 0 ? r.baseChecks : r.checks,
                checksPinned: false,
              },
      ),
    );

  function remove(row: Row): void {
    setRows((prev) => prev.filter((r) => r.name !== row.name));
    if (!row.custom) {
      setRemoved((prev) => [...prev, row.name]);
      setRemovedRows((prev) => [...prev, row]);
    }
  }

  function restore(name: string): void {
    const row = removedRows.find((r) => r.name === name);
    setRemoved((prev) => prev.filter((n) => n !== name));
    if (row) {
      setRemovedRows((prev) => prev.filter((r) => r.name !== name));
      setRows((prev) => [...prev, row].sort((a, b) => a.index - b.index));
    }
  }

  function add(): void {
    if (!canAdd) return;
    const condition = newCondition.trim();
    setRows((prev) => [
      ...prev,
      {
        name: newName.trim().replace(/\s+/g, ' '),
        passCondition: condition,
        derived: '',
        pinned: true,
        custom: true,
        mergedFrom: [],
        index: prev.length + 1000,
        checks: conditionCheck(condition),
        baseChecks: [],
        checksPinned: false,
        drafted: false,
        conditions: [],
        goodExamples: [],
        badExamples: [],
      },
    ]);
    setNewName('');
    setNewCondition('');
  }

  async function save(input: RubricInput, done: string): Promise<void> {
    setSaving(true);
    try {
      adopt(await putRubric(input));
      showToast(done, 'success');
    } catch (err) {
      showErrorToast('Could not save the rubric.', err);
    } finally {
      setSaving(false);
    }
  }

  // With the organisation knowledge base (owner decisions 2026-12-15): its categories grade every job first and are read-only here; the user's
  // own follow, and each of theirs that the organisation's overrides is marked and compared. The dialog's own description says what the
  // rubric is, so the panel does not repeat it.
  const organisation = rubric?.organisation;
  const conflicts = rubric?.conflicts ?? [];
  const overridden = new Set(conflicts.filter((c) => c.kind === 'category').map((c) => norm(c.name)));

  // Coverage counts the categories this knowledge base grades (the organisation's are shown with its own page).
  const conditionCount = rows.reduce((n, r) => n + r.conditions.length, 0);
  const conditionCategories = rows.filter((r) => r.conditions.length > 0).length;
  const ungraded = profile?.ungraded ?? [];

  const header = (
    <>
      {rubric && (conditionCount > 0 || organisation?.categories.some((c) => (c.conditions?.length ?? 0) > 0)) && (
        <p className="text-xs text-ink-2">
          Each category is graded in percent: conditions met ÷ conditions judged, so all met = 100%. An item’s overall grade, shown in the review
          tree, is the plain average of its graded categories. The AI model answers one question per condition, reading each item with its
          parents and children.
        </p>
      )}
      {profile && (conditionCount > 0 || ungraded.length > 0) && (
        <RubricCoverage conditions={conditionCount} categories={conditionCategories} ungraded={ungraded.length} />
      )}
      {rubric && (
        <p className="text-xs text-ink-3">
          {rubric.source === 'kb' ? 'From your knowledge base' : 'Built-in rubric'}
          {rubric.builtAt ? ` · built ${formatDate(rubric.builtAt)}` : ''}
          {rubric.source === 'default' && ' · Add documents to your knowledge base to grade against your own standard. You can still pin, edit, add and remove categories here.'}
        </p>
      )}
    </>
  );

  return (
    <SectionCard title="Quality rubric">
      <div className="flex flex-col gap-3">
        {profile?.outdated && (
          <RubricOutdatedNotice canRebuild={canRebuild} rebuilding={rebuilding} requested={rebuildRequested} onRebuild={() => void rebuild()} />
        )}
        {organisation && conflicts.length > 0 && (
          <section aria-labelledby="rubric-differences" className="flex flex-col gap-2">
            <h3 id="rubric-differences" className="text-sm font-semibold text-ink-1">
              Where yours differs
            </h3>
            <p className="text-xs text-ink-3">The organisation's is used in every job. Change your own documents or categories to end a difference.</p>
            <div className="overflow-x-auto rounded-sm border border-hairline">
              <table className="w-full text-xs">
                <thead className="bg-surface-sunken text-left text-ink-2">
                  <tr>
                    <th scope="col" className="px-2.5 py-1.5 font-semibold">
                      What
                    </th>
                    <th scope="col" className="px-2.5 py-1.5 font-semibold">
                      Yours
                    </th>
                    <th scope="col" className="px-2.5 py-1.5 font-semibold">
                      Organisation's (used)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {conflicts.map((conflict, index) => (
                    <tr key={`${conflict.kind}-${conflict.name}-${index}`} className="border-t border-hairline align-top">
                      <th scope="row" dir="auto" className="px-2.5 py-1.5 text-left font-medium text-ink-1">
                        {conflictEntry(conflict)}
                      </th>
                      <td dir="auto" className="px-2.5 py-1.5 text-ink-3 [overflow-wrap:anywhere]">
                        {conflictYours(conflict)}
                      </td>
                      <td dir="auto" className="px-2.5 py-1.5 text-ink-1 [overflow-wrap:anywhere]">
                        {conflictOrganisation(conflict)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
        {organisation && (
          <section aria-labelledby="rubric-organisation" className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <h3 id="rubric-organisation" className="text-sm font-semibold text-ink-1">
                From your organisation's knowledge base
              </h3>
              <Chip bg="var(--color-info-soft)" color="var(--color-info-ink)">
                Read only
              </Chip>
            </div>
            <p className="text-xs text-ink-3">Every job is graded against these. Only an administrator can change them.</p>
            <ul aria-label="The organisation's categories" className="flex flex-col divide-y divide-hairline rounded-sm border border-hairline">
              {organisation.categories.map((category) => (
                <li key={category.name} className="flex flex-col gap-0.5 px-2.5 py-2">
                  <span dir="auto" className="text-sm font-semibold text-ink-1">
                    {category.name}
                  </span>
                  {category.passCondition && (
                    <span dir="auto" className="text-xs text-ink-2">
                      {category.passCondition}
                    </span>
                  )}
                  {category.conditions && category.conditions.length > 0 ? (
                    <CategoryConditions name={category.name} conditions={category.conditions} checks={category.checks ?? []} />
                  ) : (
                    category.checks &&
                    category.checks.length > 0 && <ReadOnlyChecks name={category.name} checks={category.checks} drafted={category.checksDrafted ?? true} />
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
        {organisation && (
          <h3 className="text-sm font-semibold text-ink-1">Your own categories</h3>
        )}
        {header}
        {loadFailed ? (
          <Alert severity="error">
            <div className="flex items-center justify-between gap-2">
              <span>Could not load the rubric.</span>
              <Button size="sm" variant="outline" onClick={load}>
                Try again
              </Button>
            </div>
          </Alert>
        ) : !rubric ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : (
          <>
            {organisation && rows.length === 0 && (
              <p className="text-xs text-ink-2">You have no categories of your own. Add one below, or add documents to your knowledge base.</p>
            )}
            <ul className="flex flex-col gap-2">
              {rows.map((row) => (
                <li key={row.name} className="flex flex-col gap-1 rounded-sm border border-hairline bg-surface-alt p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm font-semibold text-ink-1">
                      {row.name}
                      {row.custom ? <Chip className="bg-accent-soft text-accent-ink">Your own</Chip> : row.pinned ? <Chip className="bg-accent-soft text-accent-ink">Pinned</Chip> : null}
                    </span>
                    <span className="flex items-center gap-2">
                      <label className="flex items-center gap-1.5 text-xs text-ink-2">
                        <Checkbox checked={row.pinned} onCheckedChange={(v) => setPinned(row.name, v)} disabled={row.custom} ariaLabel={`Pin ${row.name}`} />
                        Pinned
                      </label>
                      <Button size="sm" variant="ghost" onClick={() => remove(row)} aria-label={`Remove ${row.name}`}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </span>
                  </div>
                  <TextArea aria-label={`Pass condition of ${row.name}`} value={row.passCondition} onChange={(e) => edit(row.name, e.target.value)} rows={2} fullWidth />
                  {row.mergedFrom.length > 1 && <p className="text-micro text-ink-3">Also written as: {row.mergedFrom.join(', ')}</p>}
                  {row.conditions.length > 0 && <CategoryConditions name={row.name} conditions={row.conditions} checks={row.checks} />}
                  <RubricChecks
                    name={row.name}
                    checks={row.checks}
                    // With conditions, each undrafted one is judged by its own words, not by the pass condition.
                    drafted={row.drafted || row.conditions.length > 0}
                    goodExamples={row.goodExamples}
                    badExamples={row.badExamples}
                    onChecksChange={(checks) => editChecks(row.name, checks)}
                    // With conditions listed above, the questions are said there already: the editor opens on Edit questions.
                    folded={row.conditions.length > 0}
                  />
                  {organisation && [row.name, ...row.mergedFrom].some((name) => overridden.has(norm(name))) && (
                    <p className="text-xs font-medium text-warning-ink">Overridden by the organisation's: not used in jobs.</p>
                  )}
                </li>
              ))}
            </ul>

            {profile && <RubricContradictions conflicts={profile.conflicts} />}
            {profile && <RubricNotGraded ungraded={ungraded} />}

            {removed.length > 0 && (
              <p className="text-xs text-ink-2">
                Removed: {removed.join(', ')}{' '}
                {removed.map((name) => (
                  <Button key={name} size="sm" variant="ghost" onClick={() => restore(name)} aria-label={`Restore ${name}`}>
                    Restore {name}
                  </Button>
                ))}
              </p>
            )}

            <div className="flex flex-col gap-1.5 rounded-sm border border-dashed border-hairline-strong p-2.5">
              <p className="text-xs font-semibold text-ink-2">Add a category of your own</p>
              <TextField aria-label="New category name" placeholder="Name" value={newName} onChange={(e) => setNewName(e.target.value)} fullWidth />
              <TextArea aria-label="New category pass condition" placeholder="What an item must show to pass" value={newCondition} onChange={(e) => setNewCondition(e.target.value)} rows={2} fullWidth />
              {duplicate && <p className="text-xs text-danger-ink">That name is already in the rubric.</p>}
              <div>
                <Button size="sm" variant="outline" onClick={add} disabled={!canAdd}>
                  <Plus className="h-3 w-3" />
                  Add category
                </Button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <Button size="sm" variant="ghost" onClick={() => setConfirmReset(true)} disabled={saving}>
                <RotateCcw className="h-3 w-3" />
                Reset to the derived rubric
              </Button>
              <Button onClick={() => void save(payloadOf(rows, removed), 'Rubric saved.')} disabled={!dirty || !valid} loading={saving}>
                Save rubric
              </Button>
            </div>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Reset the rubric?"
        description="Every pin, edit, addition and removal is dropped, and your jobs are graded against the derived rubric again."
        confirmLabel="Reset"
        onConfirm={() => {
          setConfirmReset(false);
          void save({ pinned: [], removed: [] }, 'Rubric reset.');
        }}
      />
    </SectionCard>
  );
}
