import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import type { BinaryConstraint, UnaryConstraint, Student, ConflictGroup, ValidationResult, RowEditor } from '../lib/types';
import { useToast } from '../components/Toast';
import { TrashIcon } from '../components/Icons';
import { validationKey } from '../lib/queryKeys';
import { shortNames } from '../lib/roster';
import { useT } from '../i18n';
import HelpTip from '../components/HelpTip';
import TypeChip from '../components/TypeChip';
import ErrorState from '../components/ErrorState';
import { errorCode, errorDetail, httpStatus, loadErrorMessage } from '../lib/errors';
import { acceptTheirs, changedFields, editorName, mergeServer, rebase, readConflict, savePayload, type ConflictResponse, type Synced } from '../lib/concurrency';
import ConflictNotice, { type ConflictItem } from '../components/ConflictNotice';
import CommentBubble from '../components/comments/CommentBubble';
import { useLive, type Person } from '../hooks/useCohortChannel';

/*
 * Constraint editor (design features 04 + 05).
 *
 * Autosave: every field change is debounced (~500ms) and saved; writes for one row are
 * serialised so they land in order. A save sends only the fields that differ from the last
 * state the server confirmed, with that row's version and the values we last saw (lib/concurrency).
 * If someone else changed one of those fields meanwhile, the row shows a conflict to settle.
 * New rows live only in the client until complete (both students chosen), then POST once and
 * PUT afterwards. Validation re-runs only after all pending saves settle, so the contradiction
 * banner doesn't strobe mid-drag.
 */

const SAVE_DEBOUNCE_MS = 500;
const MAX_CHIPS = 5;
/** How long the "New · added by" chip and a just-created rule are given special treatment. */
const NOTICE_MS = 8_000;
const CREATE_GRACE_MS = 5_000;

interface LiveNotice { id: number; text: string; onUndo?: () => void }

/** Drafts of new rows have no id, version or editor yet. */
type BinaryDraft = Omit<BinaryConstraint, 'id' | 'version' | 'updated_by'> & Partial<Pick<BinaryConstraint, 'id' | 'version' | 'updated_by'>>;
type UnaryDraft = Omit<UnaryConstraint, 'id' | 'version' | 'updated_by'> & Partial<Pick<UnaryConstraint, 'id' | 'version' | 'updated_by'>>;
/** A row as the server returned it from a write. */
type Saved<T> = T & { id: string; version: number };
type TFn = ReturnType<typeof useT>;
interface Draft<T> { key: string; value: T }


// ---------------------------------------------------------------------------
// Save tracking: page-level "Saving… / Saved" + revalidate when everything settles
// ---------------------------------------------------------------------------

type SaveState = 'idle' | 'saving' | 'saved' | 'error';
interface SaveTracker { begin: () => void; end: (ok: boolean) => void }
const SaveTrackerContext = createContext<SaveTracker>({ begin: () => {}, end: () => {} });

function useSaveTracker(onSettled: () => void): [SaveState, SaveTracker] {
  const pending = useRef(0);
  const failed = useRef(false);
  const [state, setState] = useState<SaveState>('idle');
  const tracker = useMemo<SaveTracker>(() => ({
    begin: () => { pending.current += 1; setState('saving'); },
    end: (ok) => {
      pending.current -= 1;
      if (!ok) failed.current = true;
      if (pending.current === 0) {
        setState(failed.current ? 'error' : 'saved');
        failed.current = false;
        onSettled();
      }
    },
  }), [onSettled]);
  return [state, tracker];
}

/**
 * Debounced, ordered autosave for one row. `save(value)` resolves true when the row is in step
 * with the server, false when it is held back (a conflict the teacher has to settle).
 * `onError(e)` gets a failure, or `undefined` once a save goes through.
 * Returns `schedule(value)`; flushes a pending save on unmount so nothing is lost.
 */
function useRowAutosave<T>(
  isComplete: (v: T) => boolean,
  save: (v: T) => Promise<boolean>,
  onError: (e: unknown) => void,
) {
  const tracker = useContext(SaveTrackerContext);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef<T | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const saveRef = useRef(save);
  saveRef.current = save;
  const errorRef = useRef(onError);
  errorRef.current = onError;

  const flush = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const value = latest.current;
    latest.current = null;
    if (value === null || !isComplete(value)) return;
    tracker.begin();
    chain.current = chain.current.then(async () => {
      try {
        const inSync = await saveRef.current(value);
        errorRef.current(undefined);
        tracker.end(inSync);
      } catch (e) {
        errorRef.current(e);
        tracker.end(false);
      }
    });
  }, [isComplete, tracker]);

  const schedule = useCallback((value: T) => {
    latest.current = value;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
  }, [flush]);

  useEffect(() => () => { if (timer.current) flush(); }, [flush]);

  /** Drop any unsent change and wait for in-flight writes (used before deleting). */
  const settle = useCallback(async () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    latest.current = null;
    await chain.current;
  }, []);

  return { schedule, settle };
}

// ---------------------------------------------------------------------------
// Shared controls
// ---------------------------------------------------------------------------

function StudentSelect({ value, onChange, students, exclude, label, disabled = false }: {
  value: string; onChange: (v: string) => void; students: Student[]; exclude?: string; label: string; disabled?: boolean;
}) {
  const t = useT();
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} disabled={disabled}>
      <option value="">{t('Select student…')}</option>
      {students.filter((s) => s.id !== exclude).map((s) => (
        <option key={s.id} value={s.id}>{s.first_name} {s.last_name}</option>
      ))}
    </select>
  );
}

function WeightSlider({ value, onChange, disabled, hard = false }: { value: number; onChange: (v: number) => void; disabled?: boolean; hard?: boolean }) {
  const t = useT();
  const v = Math.round(Math.min(10, Math.max(1, value)));
  return (
    <div className={`weight-slider-wrap${disabled ? ' is-disabled' : ''}`} title={hard ? t('Required preferences always apply — weight is ignored') : undefined}>
      <input
        type="range" min={1} max={10} step={1} value={v} disabled={disabled}
        aria-label={t('Weight (1–10)')}
        onChange={(e) => onChange(parseInt(e.target.value))}
      />
      <span className="weight-value" aria-hidden>{v}</span>
    </div>
  );
}

function HardCheckbox({ checked, onChange, disabled = false }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  const t = useT();
  return (
    <label className="hard-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={t('Required preference (must always hold)')} />
      <span className="mobile-only">{t('Required')}</span>
    </label>
  );
}

function DeleteControl({ onDelete, busy }: { onDelete: () => void; busy: boolean }) {
  const [confirm, setConfirm] = useState(false);
  const t = useT();
  if (confirm) {
    return (
      <div className="delete-confirm">
        <span>{t('Remove?')}</span>
        <button type="button" className="btn btn-danger btn-sm" onClick={onDelete} disabled={busy}>{t('Yes')}</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirm(false)}>{t('No')}</button>
      </div>
    );
  }
  return (
    <button type="button" className="icon-button danger" aria-label={t('Delete preference')} title={t('Delete preference')} onClick={() => setConfirm(true)}>
      <TrashIcon />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

type Kind = 'binary' | 'unary';
type ConstraintCache = { binary: BinaryConstraint[]; unary: UnaryConstraint[] };

const needsTagParam = (type: UnaryConstraint['type']) => type === 'max_flagged_peers' || type === 'max_conflict_peers';

/** Rule types offered in the editor. max_conflict_peers behaves exactly like max_flagged_peers in the solver, so it's
 *  no longer offered; rules already saved with it display as "Limit a tag". */
const unaryLabels = (t: TFn): Partial<Record<UnaryConstraint['type'], string>> => ({
  small_class: t('Prefers a smaller class'),
  large_class: t('Prefers a larger class'),
  max_flagged_peers: t('Limit a tag'),
});

/** How the conflict notice names a field and shows one of its values, in the editor's own wording. */
function describeField(kind: Kind, field: string, value: unknown, students: Student[], t: TFn): { label: string; pronoun: string; text: string } {
  const named = (id: unknown) => {
    const s = students.find((x) => x.id === id);
    return s ? `${s.first_name} ${s.last_name}` : '?';
  };
  switch (field) {
    case 'student_a_id': return { label: t('the student A'), pronoun: t('it'), text: named(value) };
    case 'student_b_id': return { label: t('the student B'), pronoun: t('it'), text: named(value) };
    case 'student_id': return { label: t('the student'), pronoun: t('it'), text: named(value) };
    case 'type': return kind === 'binary'
      ? { label: t('the type'), pronoun: t('it'), text: value === 'together' ? t('Together') : t('Separate') }
      : { label: t('the preference'), pronoun: t('it (feminine)'), text: unaryLabels(t)[value as UnaryConstraint['type']] ?? String(value) };
    case 'is_hard': return { label: t('the required setting'), pronoun: t('it (feminine)'), text: value ? t('Required') : t('Flexible') };
    case 'weight': return { label: t('the weight'), pronoun: t('it'), text: String(value) };
    case 'tag': return { label: t('the tag'), pronoun: t('it (feminine)'), text: value ? String(value) : '—' };
    case 'parameter': return { label: t('the maximum'), pronoun: t('it'), text: value == null ? '—' : String(value) };
    default: return { label: field, pronoun: t('it'), text: String(value) };
  }
}

function conflictItems(kind: Kind, fields: string[], mine: object, theirs: object, students: Student[], t: TFn): ConflictItem[] {
  return fields.map((f) => {
    const m = describeField(kind, f, (mine as Record<string, unknown>)[f], students, t);
    const th = describeField(kind, f, (theirs as Record<string, unknown>)[f], students, t);
    return { label: m.label, pronoun: m.pronoun, mine: m.text, theirs: th.text };
  });
}

/** «Camila Rojas y Pedro Soto: juntos», the way the notice names a deleted rule. */
function binaryRuleLabel(v: BinaryDraft, students: Student[], t: TFn): string {
  const name = (id: string) => {
    const s = students.find((x) => x.id === id);
    return s ? `${s.first_name} ${s.last_name}` : '?';
  };
  const type = v.type === 'together' ? t('Together') : t('Separate');
  return `${t('{a} and {b}', { a: name(v.student_a_id), b: name(v.student_b_id) })}: ${type.toLowerCase()}`;
}

function unaryRuleLabel(v: UnaryDraft, students: Student[], t: TFn): string {
  const s = students.find((x) => x.id === v.student_id);
  const name = s ? `${s.first_name} ${s.last_name}` : '?';
  return `${name}: ${unaryLabels(t)[v.type] ?? v.type}`;
}

const isBinaryComplete = (v: BinaryDraft) => !!v.student_a_id && !!v.student_b_id && v.student_a_id !== v.student_b_id;
const binaryBody = (v: BinaryDraft) => ({
  student_a_id: v.student_a_id, student_b_id: v.student_b_id, type: v.type, is_hard: v.is_hard, weight: v.weight,
});
const isUnaryComplete = (v: UnaryDraft) =>
  !!v.student_id && (!needsTagParam(v.type) || (!!v.tag && /^[a-zA-Z0-9_-]+$/.test(v.tag) && v.parameter != null && v.parameter >= 0));
const unaryBody = (v: UnaryDraft) => ({
  student_id: v.student_id, type: v.type, is_hard: v.is_hard, weight: v.weight,
  tag: needsTagParam(v.type) ? v.tag : null, parameter: needsTagParam(v.type) ? v.parameter : null,
});

/** Live state for one rule: who has it focused (another teacher) and who added it a moment ago. */
function useRuleLive(ruleKey: string | null) {
  const live = useLive();
  const editor = ruleKey ? live.editorOf(ruleKey) : undefined;
  const by = ruleKey ? live.recentlyAdded.get(ruleKey) : undefined;
  return { editor, addedBy: by && by !== live.me ? by : undefined };
}

/** The chip on a rule's top edge: "Ana está editando", or "Nueva · la agregó Luis" for ~10 s. */
function LiveChip({ editor, addedBy }: { editor?: Person; addedBy?: string }) {
  const t = useT();
  const live = useLive();
  if (editor) return <span className={`live-chip presence-tone-${editor.tone}`}>{t('{name} is editing', { name: editor.name })}</span>;
  if (addedBy) {
    const who = live.people.find((p) => p.teacherId === addedBy)?.name ?? t('Someone');
    return <span className="live-chip is-new" role="status">{t('New · added by {name}', { name: who })}</span>;
  }
  return null;
}

/** State, autosave, conflicts and delete for one editable rule row; only the JSX differs per kind. */
function useConstraintRow<T extends { id?: string; version?: number; updated_by?: RowEditor | null }>(
  kind: Kind, draft: T, cohortId: string,
  isComplete: (v: T) => boolean, toBody: (v: T) => object, onRemoved: () => void,
  onCreated?: (id: string) => void,
  /** The rule as the cache now has it. A newer version (e.g. a comment suggestion was applied) is taken in. */
  serverRow?: T & { version: number },
) {
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;
  const [c, setC] = useState(draft);
  const latestC = useRef(c);
  latestC.current = c;
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [conflict, setConflict] = useState<ConflictResponse<Saved<T>> | null>(null);
  const idRef = useRef(draft.id);
  // The last state the server confirmed for this row. Autosave diffs against it.
  const synced = useRef<Synced | null>(draft.id ? { body: toBody(draft), version: draft.version } : null);
  const qc = useQueryClient();
  const { showToast } = useToast();
  const tracker = useContext(SaveTrackerContext);
  const t = useT();

  const removeFromCache = useCallback((id: string) => {
    qc.setQueryData<ConstraintCache>(['constraints', cohortId],
      (old) => old && { ...old, [kind]: (old[kind] as { id: string }[]).filter((x) => x.id !== id) });
  }, [qc, cohortId, kind]);

  /** The server answered with this row: it becomes the confirmed state. `sent` is what this save carried. */
  const adopt = useCallback((row: Saved<T>, sent: object) => {
    const body = toBody(row);
    synced.current = { body, version: row.version };
    setC((d) => mergeServer(d, sent, body));
    // Write the saved rule into the cache right away. Rows are snapshotted from this cache when
    // the tab mounts, so a stale copy (before the post-save refetch lands) would bring back old
    // values on remount, and the next edit to that row would save them over the teacher's change.
    qc.setQueryData<ConstraintCache>(['constraints', cohortId], (old) => {
      if (!old) return old;
      const list = old[kind] as { id: string }[];
      const next = list.some((x) => x.id === row.id)
        ? list.map((x) => (x.id === row.id ? row : x))
        : [...list, row];
      return { ...old, [kind]: next };
    });
  }, [kind, cohortId, toBody, qc]);

  const save = useCallback(async (v: T): Promise<boolean> => {
    const body = toBody(v);
    const id = idRef.current;
    if (!id) {
      const res = await api.post<Saved<T>>(`/cohorts/${cohortId}/constraints/${kind}`, body);
      idRef.current = res.data.id;
      adopt(res.data, body);
      // A new rule's id only exists here; the editor needs it to badge and group the row.
      onCreatedRef.current?.(res.data.id);
      return true;
    }
    const s = synced.current;
    const patch = s ? changedFields(body, s.body) : {};
    if (!s || Object.keys(patch).length === 0) return true;
    try {
      const res = await api.put<Saved<T>>(`/constraints/${kind}/${id}`, savePayload(patch, s));
      adopt(res.data, body);
      return true;
    } catch (e) {
      if (httpStatus(e) === 404) {
        showToast(t('This preference was deleted by someone else.'), 'error');
        removeFromCache(id);
        onRemoved();
        return true;
      }
      const conflicted = readConflict<Saved<T>>(e);
      if (!conflicted) throw e;
      setConflict(conflicted);
      return false;
    }
  }, [kind, cohortId, toBody, adopt, removeFromCache, showToast, t, onRemoved]);

  const { schedule, settle } = useRowAutosave(isComplete, save, (e) => {
    if (e === undefined) { setError(''); return; }
    if (errorCode(e) === 'duplicate_rule') { setError(t('This preference already exists.')); return; }
    const detail = errorDetail(e);
    setError(typeof detail === 'string' ? detail : t('Couldn’t save this preference. Check it and try again.'));
  });

  // Focus anywhere in the row: presence says which rule this teacher is on. Remote changes wait
  // until focus leaves the row, so nothing is overwritten under the cursor.
  const { setEditing } = useLive();
  const [focused, setFocused] = useState(false);
  const holding = useRef(false);
  const focusProps = {
    onFocus: () => {
      holding.current = true;
      setFocused(true);
      if (idRef.current) setEditing(`${kind}:${idRef.current}`);
    },
    onBlur: (e: FocusEvent<HTMLDivElement>) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      holding.current = false;
      setFocused(false);
      setEditing(null);
    },
  };
  // A row removed while focused never gets a blur: clear its presence on unmount.
  useEffect(() => () => { if (holding.current) setEditing(null); }, [setEditing]);

  function update(patch: Partial<T>) {
    setC((prev) => { const next = { ...prev, ...patch }; schedule(next); return next; });
  }

  // Someone else wrote a newer version of this rule. Fields they changed take their values, except
  // fields with unsaved edits of ours, which keep ours and are saved on top of their version. Held
  // while this row has focus.
  useEffect(() => {
    const s = synced.current;
    if (!serverRow || !s || serverRow.version === s.version || focused) return;
    const theirs = toBody(serverRow);
    const remote = Object.keys(changedFields(theirs, s.body));
    const cur = latestC.current;
    const dirty = new Set(Object.keys(changedFields(toBody(cur), s.body)));
    synced.current = { body: theirs, version: serverRow.version };
    const take = remote.filter((f) => !dirty.has(f));
    if (take.length > 0) {
      const next = { ...cur, ...Object.fromEntries(take.map((f) => [f, (theirs as Record<string, unknown>)[f]])) } as T;
      latestC.current = next;
      setC(next);
    }
    if (dirty.size > 0) schedule(latestC.current);
  }, [serverRow, toBody, schedule, focused]);

  /** Keep mine: the conflicting fields are measured against the server's current version, and resent. */
  function keepMine() {
    if (!conflict || !synced.current) return;
    synced.current = rebase(synced.current, toBody(conflict.current), conflict.conflicting_fields, conflict.current.version);
    setConflict(null);
    schedule(c);
  }

  /** Use theirs: the conflicting fields take the server's values; other edits in the draft are kept and saved. */
  function takeTheirs() {
    if (!conflict || !synced.current) return;
    const theirs = toBody(conflict.current);
    const next = acceptTheirs(c, synced.current.body, theirs, conflict.conflicting_fields);
    synced.current = { body: theirs, version: conflict.current.version };
    setC(next);
    setConflict(null);
    schedule(next);
  }

  async function handleDelete() {
    await settle();
    const id = idRef.current;
    if (!id) { onRemoved(); return; }
    setDeleting(true);
    tracker.begin();
    try {
      await api.delete(`/constraints/${kind}/${id}`);
      removeFromCache(id);
      onRemoved();
      tracker.end(true);
    } catch {
      showToast(t('Failed to delete. Try again.'), 'error');
      setDeleting(false);
      tracker.end(false);
    }
  }

  return {
    c, update, error, deleting, handleDelete, incomplete: !idRef.current && !isComplete(c),
    conflict, keepMine, takeTheirs, focusProps,
  };
}

interface RowProps<T> {
  rowKey: string; draft: T; students: Student[]; cohortId: string; onRemoved: (key: string) => void;
  onCreated?: (key: string, id: string) => void;
  /** Viewers and commenters: the row is shown with every input disabled and no delete control. */
  readOnly?: boolean;
  serverRow?: T & { version: number };
  /** Comment mode on: open threads on this rule. Undefined when the panel is closed (no bubble). */
  commentCount?: number;
  canComment?: boolean;
  onComment?: (kind: Kind, id: string) => void;
  /** Briefly outlined after a thread's "Go to rule" link (see the jump effects in ConstraintEditorTab). */
  flashed?: boolean;
}

// Memoised: a CSV import can create hundreds of rows, each with a full student list.
const BinaryRow = memo(function BinaryRow({ rowKey, draft, students, cohortId, badgeId, badgeSeverity, onRemoved, onCreated, readOnly, serverRow, commentCount, canComment, onComment, flashed }:
  RowProps<BinaryDraft> & { badgeId?: number; badgeSeverity?: 'hard' | 'soft' }) {
  const { c, update, error, deleting, handleDelete, incomplete, conflict, keepMine, takeTheirs, focusProps } =
    useConstraintRow('binary', draft, cohortId, isBinaryComplete, binaryBody, () => onRemoved(rowKey), (id) => onCreated?.(rowKey, id), serverRow);
  const t = useT();
  const { editor, addedBy } = useRuleLive(c.id ? `binary:${c.id}` : null);
  return (
    <div
      id={c.id ? `rule-binary-${c.id}` : undefined}
      className={`constraint-row binary${badgeId ? ` conflict conflict-${badgeSeverity}` : ''}${incomplete ? ' incomplete' : ''}${editor ? ` is-live-editing presence-tone-${editor.tone}` : ''}${flashed ? ' is-targeted' : ''}`}
      {...focusProps}
    >
      <LiveChip editor={editor} addedBy={addedBy} />
      {badgeId && <span className="conflict-badge" aria-label={t('Conflict {n}', { n: badgeId })}>{badgeId}</span>}
      <StudentSelect label={t('Student A')} value={c.student_a_id} onChange={(v) => update({ student_a_id: v })} students={students} exclude={c.student_b_id} disabled={readOnly} />
      <StudentSelect label={t('Student B')} value={c.student_b_id} onChange={(v) => update({ student_b_id: v })} students={students} exclude={c.student_a_id} disabled={readOnly} />
      <TypeChip<BinaryConstraint['type']>
        value={c.type} label={t('Type')} disabled={readOnly}
        options={[{ value: 'together', label: t('Together') }, { value: 'separate', label: t('Separate') }]}
        onChange={(v) => update({ type: v })}
      />
      <HardCheckbox checked={c.is_hard} disabled={readOnly} onChange={(v) => update({ is_hard: v })} />
      <WeightSlider value={c.weight} onChange={(v) => update({ weight: v })} disabled={c.is_hard || readOnly} hard={c.is_hard} />
      <div className="row-actions">
        {commentCount !== undefined && c.id && (
          <CommentBubble count={commentCount} canComment={!!canComment} onClick={() => onComment?.('binary', c.id!)} />
        )}
        {!readOnly && <DeleteControl onDelete={handleDelete} busy={deleting} />}
      </div>
      {incomplete && <span className="row-hint">{t('Choose both students — the preference saves once it’s complete.')}</span>}
      {error && <span className="form-error row-hint">{error}</span>}
      {conflict && (
        <ConflictNotice
          who={editorName(conflict.current.updated_by) ?? t('Someone')}
          items={conflictItems('binary', conflict.conflicting_fields, binaryBody(c), binaryBody(conflict.current), students, t)}
          onKeepMine={keepMine} onUseTheirs={takeTheirs}
        />
      )}
    </div>
  );
});

const UnaryRow = memo(function UnaryRow({ rowKey, draft, students, cohortId, onRemoved, onCreated, readOnly, serverRow, commentCount, canComment, onComment, flashed }: RowProps<UnaryDraft>) {
  const { c, update, error, deleting, handleDelete, incomplete, conflict, keepMine, takeTheirs, focusProps } =
    useConstraintRow('unary', draft, cohortId, isUnaryComplete, unaryBody, () => onRemoved(rowKey), (id) => onCreated?.(rowKey, id), serverRow);
  const needsParam = needsTagParam(c.type);
  const t = useT();
  const { editor, addedBy } = useRuleLive(c.id ? `unary:${c.id}` : null);
  // Tags offered are the ones already on students in this cohort, plus the rule's
  // current tag so a rule saved before that tag was removed still shows it.
  const tagOptions = useMemo(() => {
    const set = new Set(students.flatMap((s) => s.tags));
    if (c.tag) set.add(c.tag);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [students, c.tag]);
  const UNARY_LABELS = unaryLabels(t);
  const shownType = c.type === 'max_conflict_peers' ? 'max_flagged_peers' : c.type;
  return (
    <div
      id={c.id ? `rule-unary-${c.id}` : undefined}
      className={`constraint-row unary${incomplete ? ' incomplete' : ''}${editor ? ` is-live-editing presence-tone-${editor.tone}` : ''}${flashed ? ' is-targeted' : ''}`}
      {...focusProps}
    >
      <LiveChip editor={editor} addedBy={addedBy} />
      <StudentSelect label={t('Student')} value={c.student_id} onChange={(v) => update({ student_id: v })} students={students} disabled={readOnly} />
      <select value={shownType} aria-label={t('Preference')} disabled={readOnly} onChange={(e) => update({ type: e.target.value as UnaryConstraint['type'] })}>
        {Object.entries(UNARY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <HardCheckbox checked={c.is_hard} disabled={readOnly} onChange={(v) => update({ is_hard: v })} />
      <WeightSlider value={c.weight} onChange={(v) => update({ weight: v })} disabled={c.is_hard || readOnly} hard={c.is_hard} />
      <div className="row-actions">
        {commentCount !== undefined && c.id && (
          <CommentBubble count={commentCount} canComment={!!canComment} onClick={() => onComment?.('unary', c.id!)} />
        )}
        {!readOnly && <DeleteControl onDelete={handleDelete} busy={deleting} />}
      </div>
      {needsParam && (
        <div className="unary-params">
          <span>{t('At most')}</span>
          <input
            type="number" min={0} aria-label={t('Maximum in class')} value={c.parameter ?? ''} disabled={readOnly}
            onChange={(e) => update({ parameter: e.target.value === '' ? null : Math.max(0, parseInt(e.target.value) || 0) })}
          />
          <span>{t('classmates with the tag')}</span>
          <select
            aria-label={t('Tag')} value={c.tag ?? ''} disabled={readOnly || tagOptions.length === 0}
            onChange={(e) => update({ tag: e.target.value || null })}
          >
            <option value="">{tagOptions.length === 0 ? t('No tags yet') : t('Select tag…')}</option>
            {tagOptions.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
          </select>
        </div>
      )}
      {incomplete && <span className="row-hint">{needsParam ? t('Choose a student, a tag and a maximum — it saves once complete.') : t('Choose a student — it saves once complete.')}</span>}
      {error && <span className="form-error row-hint">{error}</span>}
      {conflict && (
        <ConflictNotice
          who={editorName(conflict.current.updated_by) ?? t('Someone')}
          items={conflictItems('unary', conflict.conflicting_fields, unaryBody(c), unaryBody(conflict.current), students, t)}
          onKeepMine={keepMine} onUseTheirs={takeTheirs}
        />
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Conflict banner
// ---------------------------------------------------------------------------

function ConflictBanner({ groups, binary, students }: { groups: ConflictGroup[]; binary: BinaryConstraint[]; students: Student[] }) {
  const [open, setOpen] = useState(false);
  const hard = groups.filter((g) => g.severity === 'hard');
  const soft = groups.filter((g) => g.severity === 'soft');
  const byId = new Map(binary.map((b) => [b.id, b]));
  const short = useMemo(() => shortNames(students), [students]);
  const name = (id: string) => short.get(id) ?? '?';
  const t = useT();
  const tip = hard.length > 0
    ? t('Two required preferences can’t both be met. Fix it before generating the lists.')
    : t('The lists will have to leave out some preference.');
  const title = hard.length > 0
    ? (hard.length === 1
      ? t('{n} contradiction found — resolve before solving.', { n: hard.length })
      : t('{n} contradictions found — resolve before solving.', { n: hard.length }))
    : (soft.length === 1
      ? t('{n} preference conflict — the solver will have to break some preferences.', { n: soft.length })
      : t('{n} preference conflicts — the solver will have to break some preferences.', { n: soft.length }));

  return (
    <div className={`conflict-banner${hard.length ? '' : ' soft'}`} role="status">
      <div className="conflict-banner-head">
        <span aria-hidden>⚠</span>
        <span className="conflict-banner-title">{title}<HelpTip text={tip} /></span>
        <button type="button" className="conflict-why" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? t('Hide') : t('Why?')}
        </button>
      </div>
      {open && (
        <div className="conflict-banner-body">
          {groups.map((g) => {
            const rules = g.constraint_ids.map((id) => byId.get(id)).filter(Boolean) as BinaryConstraint[];
            return (
              <div key={g.id} className="conflict-group">
                <p><span className={`conflict-num ${g.severity}`}>{g.id}</span> {explainConflict(g, name, t)}</p>
                <div className="conflict-chips">
                  {rules.slice(0, MAX_CHIPS).map((r) => (
                    <span key={r.id} className="conflict-chip">
                      <span className={`conflict-num ${g.severity}`}>{g.id}</span>
                      {name(r.student_a_id)} + {name(r.student_b_id)} — {r.type === 'together' ? t('Together') : t('Separate')}
                      {r.is_hard ? ` ${t('(required)')}` : ''}
                    </span>
                  ))}
                  {rules.length > MAX_CHIPS && <span className="conflict-chip more">{t('+{n} more', { n: rules.length - MAX_CHIPS })}</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

let _tempKey = 0;
const newKey = () => `new-${++_tempKey}`;

export default function ConstraintEditorTab({ cohortId, onGoToSolutions, readOnly = false, commentCounts, canComment = false, onComment, jumpTo }: {
  cohortId: string; onGoToSolutions?: () => void; readOnly?: boolean;
  /** Comment mode: open threads per "<type>:<id>". Undefined hides the bubbles. */
  commentCounts?: Record<string, number>;
  canComment?: boolean;
  onComment?: (kind: Kind, id: string) => void;
  /** Scroll to this rule and flash it. `n` changes on every request, so the same rule can be asked for again. */
  jumpTo?: { kind: Kind; id: string; n: number } | null;
}) {
  const qc = useQueryClient();
  const t = useT();

  const { data: constraintData, isLoading, isError, error, refetch, isRefetching } = useQuery<{ binary: BinaryConstraint[]; unary: UnaryConstraint[] }>({
    queryKey: ['constraints', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/constraints`).then((r) => r.data),
  });
  const { data: students = [], isError: studentsFailed, error: studentsError, refetch: refetchStudents, isRefetching: refetchingStudents } = useQuery<Student[]>({
    queryKey: ['students', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/students`).then((r) => r.data),
  });
  const { data: validation, isError: validationFailed, refetch: refetchValidation, isRefetching: refetchingValidation } = useQuery<ValidationResult>({
    queryKey: validationKey(cohortId),
    queryFn: () => api.get(`/cohorts/${cohortId}/constraints/validate`).then((r) => r.data),
  });

  // Rows are snapshotted into drafts once, so refetches never clobber what's being edited.
  const [binaryRows, setBinaryRows] = useState<Draft<BinaryDraft>[] | null>(null);
  const [unaryRows, setUnaryRows] = useState<Draft<UnaryDraft>[] | null>(null);
  useEffect(() => {
    if (constraintData && binaryRows === null) {
      setBinaryRows(constraintData.binary.map((b) => ({ key: b.id, value: b })));
      setUnaryRows(constraintData.unary.map((u) => ({ key: u.id, value: u })));
    }
  }, [constraintData, binaryRows]);

  const onSettled = useCallback(() => {
    qc.invalidateQueries({ queryKey: validationKey(cohortId) });
    // Drafts are snapshotted, so a refetch only refreshes banner labels and the Solutions tab.
    qc.invalidateQueries({ queryKey: ['constraints', cohortId] });
  }, [qc, cohortId]);
  const [saveState, tracker] = useSaveTracker(onSettled);
  // Latest saved rules by id, for rows to take in when someone else (or a comment) changed them.
  const serverBinary = useMemo(() => new Map((constraintData?.binary ?? []).map((b) => [b.id, b])), [constraintData]);
  const serverUnary = useMemo(() => new Map((constraintData?.unary ?? []).map((u) => [u.id, u])), [constraintData]);

  const groups = validation?.conflict_groups ?? [];
  // A rule can sit in several groups; show the lowest number.
  const badgeFor = new Map<string, { id: number; severity: 'hard' | 'soft' }>();
  for (const g of groups) for (const id of g.constraint_ids) if (!badgeFor.has(id)) badgeFor.set(id, { id: g.id, severity: g.severity });

  const noStudents = students.length === 0;
  const unaryCount = unaryRows?.length ?? 0;
  // Collapsed by default; opens on its own only if the cohort already uses advanced rules.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // "Go to rule": open the advanced section if needed, scroll the row to the top, then flash it.
  const [pendingJump, setPendingJump] = useState<{ id: string; n: number } | null>(null);
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  useEffect(() => {
    if (!jumpTo) return;
    if (jumpTo.kind === 'unary') setAdvancedOpen(true);
    setPendingJump({ id: `rule-${jumpTo.kind}-${jumpTo.id}`, n: jumpTo.n });
  }, [jumpTo]);
  useEffect(() => {
    if (!pendingJump) return;
    // Runs after the commit that opened the advanced section, so the row is in the layout.
    const el = document.getElementById(pendingJump.id);
    if (el) {
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      el.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
      setFlash(pendingJump);
    }
    setPendingJump(null);
  }, [pendingJump]);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), 2000);
    return () => clearTimeout(timer);
  }, [flash]);
  const autoOpened = useRef(false);
  useEffect(() => {
    if (!autoOpened.current && constraintData) {
      autoOpened.current = true;
      if (constraintData.unary.length > 0) setAdvancedOpen(true);
    }
  }, [constraintData]);

  // Live: rows others add appear here; rows others delete leave, with an Undo for editors.
  const live = useLive();
  const { showToast } = useToast();
  const [notice, setNotice] = useState<LiveNotice | null>(null);
  /** Rules this page removed. A fetch that started before the delete may still list them. */
  const gone = useRef(new Set<string>());
  /** Rules this page created a moment ago: a fetch that began before the save may not list them yet. */
  const grace = useRef(new Map<string, number>());
  const binaryRowsRef = useRef(binaryRows);
  binaryRowsRef.current = binaryRows;
  const unaryRowsRef = useRef(unaryRows);
  unaryRowsRef.current = unaryRows;

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  /** Undo of a delete: the rule is posted again with the same fields (it gets a new id). */
  const restoreBinary = useCallback(async (v: BinaryDraft) => {
    setNotice(null);
    try {
      const res = await api.post<BinaryConstraint>(`/cohorts/${cohortId}/constraints/binary`, binaryBody(v));
      qc.setQueryData<ConstraintCache>(['constraints', cohortId], (old) => old && { ...old, binary: [...old.binary, res.data] });
      setBinaryRows((rows) => [...(rows ?? []), { key: res.data.id, value: res.data }]);
    } catch (e) {
      showToast(errorCode(e) === 'duplicate_rule' ? t('This preference already exists.') : t('Couldn’t restore this preference. Try again.'), 'error');
    }
  }, [cohortId, qc, showToast, t]);
  const restoreUnary = useCallback(async (v: UnaryDraft) => {
    setNotice(null);
    try {
      const res = await api.post<UnaryConstraint>(`/cohorts/${cohortId}/constraints/unary`, unaryBody(v));
      qc.setQueryData<ConstraintCache>(['constraints', cohortId], (old) => old && { ...old, unary: [...old.unary, res.data] });
      setUnaryRows((rows) => [...(rows ?? []), { key: res.data.id, value: res.data }]);
    } catch (e) {
      showToast(errorCode(e) === 'duplicate_rule' ? t('This preference already exists.') : t('Couldn’t restore this preference. Try again.'), 'error');
    }
  }, [cohortId, qc, showToast, t]);

  useEffect(() => {
    if (!constraintData || binaryRows === null || unaryRows === null) return;
    const now = Date.now();
    const recentlyCreated = (key: string) => (grace.current.get(key) ?? 0) > now;
    const deletedBy = (key: string) => live.deletedBy(key);
    const who = (key: string) => {
      const by = deletedBy(key);
      return (by && live.people.find((p) => p.teacherId === by)?.name) || t('Someone');
    };

    const haveB = new Set(binaryRows.map((r) => r.value.id));
    const serverB = new Set(constraintData.binary.map((b) => b.id));
    const addB = constraintData.binary.filter((b) => !haveB.has(b.id) && !gone.current.has(`binary:${b.id}`));
    const goneB = binaryRows.filter((r) => r.value.id && !serverB.has(r.value.id) && !recentlyCreated(`binary:${r.value.id}`));

    const haveU = new Set(unaryRows.map((r) => r.value.id));
    const serverU = new Set(constraintData.unary.map((u) => u.id));
    const addU = constraintData.unary.filter((u) => !haveU.has(u.id) && !gone.current.has(`unary:${u.id}`));
    const goneU = unaryRows.filter((r) => r.value.id && !serverU.has(r.value.id) && !recentlyCreated(`unary:${r.value.id}`));

    if (addB.length) setBinaryRows((rows) => [...(rows ?? []), ...addB.map((b) => ({ key: b.id, value: b }))]);
    if (addU.length) setUnaryRows((rows) => [...(rows ?? []), ...addU.map((u) => ({ key: u.id, value: u }))]);

    const removed: { rowKey: string; key: string; label: string; restore: () => void }[] = [];
    for (const r of goneB) {
      const key = `binary:${r.value.id}`;
      gone.current.add(key);
      removed.push({ rowKey: r.key, key, label: binaryRuleLabel(r.value, students, t), restore: () => void restoreBinary(r.value) });
    }
    for (const r of goneU) {
      const key = `unary:${r.value.id}`;
      gone.current.add(key);
      removed.push({ rowKey: r.key, key, label: unaryRuleLabel(r.value, students, t), restore: () => void restoreUnary(r.value) });
    }
    if (removed.length === 0) return;
    const binaryKeys = new Set(removed.filter((x) => x.key.startsWith('binary:')).map((x) => x.rowKey));
    const unaryKeys = new Set(removed.filter((x) => x.key.startsWith('unary:')).map((x) => x.rowKey));
    if (binaryKeys.size) setBinaryRows((rows) => rows!.filter((x) => !binaryKeys.has(x.key)));
    if (unaryKeys.size) setUnaryRows((rows) => rows!.filter((x) => !unaryKeys.has(x.key)));
    // Our own deletes are already on screen: only other teachers' deletes get a notice.
    const others = removed.filter((x) => deletedBy(x.key) !== live.me);
    const first = others[0];
    if (first) {
      setNotice({
        id: Date.now(),
        text: t('{name} deleted «{label}»', { name: who(first.key), label: first.label }),
        onUndo: readOnly ? undefined : first.restore,
      });
    }
  }, [constraintData, binaryRows, unaryRows, students, live, t, readOnly, restoreBinary, restoreUnary]);

  const removeBinary = useCallback((key: string) => {
    const row = binaryRowsRef.current?.find((x) => x.key === key);
    if (row?.value.id) gone.current.add(`binary:${row.value.id}`);
    setBinaryRows((rows) => rows!.filter((x) => x.key !== key));
  }, []);
  const binaryCreated = useCallback((key: string, id: string) => {
    grace.current.set(`binary:${id}`, Date.now() + CREATE_GRACE_MS);
    setBinaryRows((rows) => rows!.map((x) => (x.key === key && x.value.id !== id ? { ...x, value: { ...x.value, id } } : x)));
  }, []);
  const removeUnary = useCallback((key: string) => {
    const row = unaryRowsRef.current?.find((x) => x.key === key);
    if (row?.value.id) gone.current.add(`unary:${row.value.id}`);
    setUnaryRows((rows) => rows!.filter((x) => x.key !== key));
  }, []);
  const unaryCreated = useCallback((key: string, id: string) => {
    grace.current.set(`unary:${id}`, Date.now() + CREATE_GRACE_MS);
    setUnaryRows((rows) => rows!.map((x) => (x.key === key && x.value.id !== id ? { ...x, value: { ...x.value, id } } : x)));
  }, []);

  function addBinary() {
    setBinaryRows((rows) => [...(rows ?? []), {
      key: newKey(),
      value: { student_a_id: '', student_b_id: '', type: 'together', is_hard: false, weight: 5 },
    }]);
  }
  function addUnary() {
    setUnaryRows((rows) => [...(rows ?? []), {
      key: newKey(),
      value: { student_id: '', type: 'small_class', is_hard: false, weight: 5 },
    }]);
  }

  // A load error used to leave the spinner going forever.
  if (isError && !constraintData) {
    return <ErrorState message={loadErrorMessage(error, 'We couldn’t load the preferences.')} onRetry={() => refetch()} retrying={isRefetching} />;
  }
  if (studentsFailed) {
    return <ErrorState message={loadErrorMessage(studentsError, 'We couldn’t load the students.')} onRetry={() => refetchStudents()} retrying={refetchingStudents} />;
  }
  if (isLoading || binaryRows === null || unaryRows === null) return <div><div className="spinner" /></div>;

  const noStudentsReasonId = `no-students-${cohortId}`;

  return (
    <SaveTrackerContext.Provider value={tracker}>
      <div className="constraint-editor">
        {noStudents && <div className="warn-banner" style={{ marginBottom: 20 }}>{t('Add students before creating preferences.')}</div>}
        {validationFailed && (
          <ErrorState compact message={t('We couldn’t check your preferences for contradictions.')} onRetry={() => refetchValidation()} retrying={refetchingValidation} />
        )}

        <div className="constraint-toolbar">
          <span className="constraint-count">
            {binaryRows.length === 1 ? t('{n} preference', { n: binaryRows.length }) : t('{n} preferences', { n: binaryRows.length })}
          </span>
          <span className={`save-status ${saveState}`} aria-live="polite">
            {saveState === 'saving' && t('Saving…')}
            {saveState === 'saved' && t('All changes saved')}
            {saveState === 'error' && t('Some changes couldn’t be saved')}
          </span>
        </div>

        {groups.length > 0 && <ConflictBanner groups={groups} binary={constraintData?.binary ?? []} students={students} />}

        {binaryRows.length === 0 && !noStudents && (
          <div className="empty-state constraints-empty">
            <h3>{t('No preferences yet')}</h3>
            <p>{t('They’re optional: you can generate class lists without them.')}</p>
            {!readOnly && <p>{t('Add one when two students should share a class, or be kept apart.')}</p>}
            {onGoToSolutions && (
              <button type="button" className="btn btn-secondary" onClick={onGoToSolutions}>{t('Go to class lists →')}</button>
            )}
          </div>
        )}
        {binaryRows.length > 0 && (
          <div className="constraint-header">
            <span>{t('Student A')}</span><span>{t('Student B')}</span>
            <span>{t('Type')}<HelpTip text={t('Together: same class. Separate: different classes.')} /></span>
            <span className="constraint-col-center">{t('Required')}<HelpTip text={t('Always met; if that’s impossible, no lists are generated.')} /></span>
            <span>{t('Weight')}<HelpTip text={t('How much it matters compared with the others (1 a little, 10 a lot).')} /></span>
            <span />
          </div>
        )}
        {/* One flat keyed list (section heads + rows as siblings), so a row that moves between
            sections is re-ordered, not re-mounted, and keeps its unsaved state. */}
        {groupedRows(binaryRows, groups, badgeFor).map((item) => {
          if (item.kind === 'head') {
            return (
              <div key={item.key} className={`rules-section-head${item.severity ? ` conflict-${item.severity}` : ''}`} role="heading" aria-level={3}>
                <span>{item.label === 'rest' ? t('Other preferences ({n})', { n: item.n }) : t('Conflict {n}', { n: item.n })}</span>
              </div>
            );
          }
          const r = item.row;
          const badge = r.value.id ? badgeFor.get(r.value.id) : undefined;
          return (
            <BinaryRow
              key={r.key}
              rowKey={r.key}
              draft={r.value}
              students={students}
              cohortId={cohortId}
              badgeId={badge?.id}
              badgeSeverity={badge?.severity}
              onRemoved={removeBinary}
              onCreated={binaryCreated}
              readOnly={readOnly}
              serverRow={r.value.id ? serverBinary.get(r.value.id) : undefined}
              commentCount={commentCounts ? commentCounts[`binary:${r.value.id}`] ?? 0 : undefined}
              canComment={canComment}
              onComment={onComment}
              flashed={!!flash && flash.id === `rule-binary-${r.value.id}`}
            />
          );
        })}
        {!readOnly && (
          <button type="button" className="add-constraint" onClick={addBinary} disabled={noStudents} aria-describedby={noStudents ? noStudentsReasonId : undefined}>
            {t('+ Add preference')}
          </button>
        )}
        {noStudents && <p id={noStudentsReasonId} className="disabled-reason">{t('Add students before creating preferences.')}</p>}

        {(!readOnly || unaryCount > 0) && (
        <details className="advanced-constraints" open={advancedOpen} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
          <summary>
            {unaryCount > 0
              ? t('Advanced: class-size and tag limits ({n})', { n: unaryCount })
              : t('Advanced: class-size and tag limits')}
          </summary>
          <p className="advanced-hint">{t('Preferences about a single student — e.g. a smaller class, or at most N classmates with a given tag.')}</p>
          {unaryRows.map((r) => (
            <UnaryRow
              key={r.key}
              rowKey={r.key}
              draft={r.value}
              students={students}
              cohortId={cohortId}
              onRemoved={removeUnary}
              onCreated={unaryCreated}
              readOnly={readOnly}
              serverRow={r.value.id ? serverUnary.get(r.value.id) : undefined}
              commentCount={commentCounts ? commentCounts[`unary:${r.value.id}`] ?? 0 : undefined}
              canComment={canComment}
              onComment={onComment}
              flashed={!!flash && flash.id === `rule-unary-${r.value.id}`}
            />
          ))}
          {!readOnly && (
            <button type="button" className="add-constraint" onClick={addUnary} disabled={noStudents} aria-describedby={noStudents ? noStudentsReasonId : undefined}>
              {t('+ Add advanced preference')}
            </button>
          )}
        </details>
        )}
        {notice && (
          <div className="live-toast" role="status">
            <span>{notice.text}</span>
            {notice.onUndo && (
              <button type="button" className="live-toast-undo" onClick={notice.onUndo}>{t('Undo')}</button>
            )}
          </div>
        )}
      </div>
    </SaveTrackerContext.Provider>
  );
}

const MAX_NAMES_IN_TEXT = 5;

/** "Ana, Beto y Cris" / "Ana, Beto, … y 3 más", in the current language. */
function nameList(ids: string[], name: (id: string) => string, t: ReturnType<typeof useT>): string {
  const labels = ids.map(name).sort((x, y) => x.localeCompare(y));
  if (labels.length > MAX_NAMES_IN_TEXT) {
    return t('{names} and {n} more', { names: labels.slice(0, MAX_NAMES_IN_TEXT).join(', '), n: labels.length - MAX_NAMES_IN_TEXT });
  }
  if (labels.length <= 1) return labels.join('');
  return t('{names} and {last}', { names: labels.slice(0, -1).join(', '), last: labels[labels.length - 1] });
}

/** Builds the "Why?" sentence from the conflict's type and params, so it follows the UI language.
 *  Falls back to the backend's English text if params are missing (older API). */
function explainConflict(g: ConflictGroup, name: (id: string) => string, t: ReturnType<typeof useT>): string {
  const p = g.params ?? {};
  switch (g.type) {
    case 'direct_conflict':
      if (p.a && p.b) return t('{a} and {b} must be together, but must also be apart. Remove one of these two preferences.', { a: name(p.a), b: name(p.b) });
      break;
    case 'chain_conflict':
      if (p.a && p.b && p.path) return t('{a} and {b} must be apart, but required “together” preferences link them ({path}), so they would land in the same class. Remove one of these preferences.', { a: name(p.a), b: name(p.b), path: p.path.map(name).join(' → ') });
      break;
    case 'cluster_overflow':
      if (p.students && p.max_size) return t('{n} students are linked by required “together” preferences ({names}), but a class holds at most {max}. Remove one of these preferences or add a class.', { n: p.students.length, names: nameList(p.students, name, t), max: p.max_size });
      break;
    case 'coloring_impossible':
      if (p.students && p.rules && p.classes) return t('These {n} required “separate” preferences (between {names}) need more than {k} classes, and you have {k}. No single preference is to blame: add a class, or remove one of these preferences.', { n: p.rules, names: nameList(p.students, name, t), k: p.classes });
      break;
    case 'soft_warning':
      if (p.a && p.mid && p.c) return t('{a} and {b} prefer to be together, and so do {b} and {c}, but {a} and {c} prefer to be apart. The lists will have to leave out one of these preferences.', { a: name(p.a), b: name(p.mid), c: name(p.c) });
      break;
  }
  return g.explanation;
}

type RowItem =
  | { kind: 'head'; key: string; label: 'conflict' | 'rest'; n: number; severity?: 'hard' | 'soft' }
  | { kind: 'row'; key: string; row: Draft<BinaryDraft> };

/**
 * Rules in a conflict go first, under one heading per conflict (hard ones first, as the
 * validator numbers them), then the rest in their usual order. A rule in several conflicts
 * sits in the lowest-numbered one, matching its badge. Without conflicts: no headings at all.
 */
function groupedRows(
  rows: Draft<BinaryDraft>[],
  groups: ConflictGroup[],
  badgeFor: Map<string, { id: number; severity: 'hard' | 'soft' }>,
): RowItem[] {
  const byGroup = new Map<number, Draft<BinaryDraft>[]>();
  const rest: Draft<BinaryDraft>[] = [];
  for (const r of rows) {
    const badge = r.value.id ? badgeFor.get(r.value.id) : undefined;
    if (!badge) { rest.push(r); continue; }
    const list = byGroup.get(badge.id) ?? [];
    list.push(r);
    byGroup.set(badge.id, list);
  }
  if (byGroup.size === 0) return rows.map((row) => ({ kind: 'row', key: row.key, row }));

  const items: RowItem[] = [];
  for (const g of groups) {
    const list = byGroup.get(g.id);
    if (!list) continue;
    items.push({ kind: 'head', key: `head-conflict-${g.id}`, label: 'conflict', n: g.id, severity: g.severity });
    for (const row of list) items.push({ kind: 'row', key: row.key, row });
  }
  if (rest.length) {
    items.push({ kind: 'head', key: 'head-rest', label: 'rest', n: rest.length });
    for (const row of rest) items.push({ kind: 'row', key: row.key, row });
  }
  return items;
}
