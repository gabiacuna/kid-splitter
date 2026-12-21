import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import type { BinaryConstraint } from '../../lib/types';
import { errorCode, httpStatus } from '../../lib/errors';
import { readConflict, savePayload } from '../../lib/concurrency';
import { validationKey } from '../../lib/queryKeys';
import { useT } from '../../i18n';
import { useToast } from '../Toast';

interface Props {
  cohortId: string;
  /** The rule to edit. Without one, the popover asks how two students should be placed. */
  rule?: BinaryConstraint;
  /** "Tomás Rojas y Lucas Muñoz" */
  label: string;
  x: number;
  y: number;
  /** New-rule mode: the teacher picked "together" or "apart". */
  onChoose?: (type: BinaryConstraint['type']) => void;
  onClose: () => void;
}

const WIDTH = 296;

/** Edit or delete one "together/apart" rule from the board. Saves carry the version (concurrency). */
export default function RulePopover({ cohortId, rule, label, x, y, onChoose, onClose }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const { showToast } = useToast();
  const ref = useRef<HTMLDivElement>(null);
  const [weight, setWeight] = useState(rule?.weight ?? 5);
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (rule) setWeight(rule.weight); }, [rule]);

  // Focus moves into the dialog, and back to where it was when the dialog closes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>('button')?.focus();
    return () => {
      if (before && before !== document.body && document.contains(before)) before.focus();
      else document.querySelector<HTMLElement>('.wb-board')?.focus();
    };
  }, []);

  useEffect(() => {
    function onDown(e: PointerEvent) {
      if (!ref.current?.contains(e.target as Node)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['constraints', cohortId] });
    qc.invalidateQueries({ queryKey: validationKey(cohortId) });
  };

  async function save(patch: Partial<Pick<BinaryConstraint, 'type' | 'is_hard' | 'weight'>>) {
    if (!rule) return;
    const full = {
      student_a_id: rule.student_a_id, student_b_id: rule.student_b_id,
      type: rule.type, is_hard: rule.is_hard, weight: rule.weight,
    };
    setBusy(true);
    try {
      await api.put(`/constraints/binary/${rule.id}`, savePayload(patch, { body: full, version: rule.version }));
      refresh();
    } catch (e) {
      if (readConflict(e)) showToast(t('Someone changed this preference. It has been updated.'), 'error');
      else if (errorCode(e) === 'duplicate_rule') showToast(t('This preference already exists.'), 'error');
      else if (httpStatus(e) === 404) { showToast(t('This preference was deleted by someone else.'), 'error'); onClose(); }
      else showToast(t('Couldn’t save this preference. Check it and try again.'), 'error');
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!rule) return;
    setBusy(true);
    try {
      await api.delete(`/constraints/binary/${rule.id}`);
      refresh();
      onClose();
    } catch {
      showToast(t('Failed to delete. Try again.'), 'error');
    } finally {
      setBusy(false);
    }
  }

  const style = {
    left: Math.max(8, Math.min(x + 14, window.innerWidth - WIDTH - 8)),
    top: Math.max(8, Math.min(y + 14, window.innerHeight - 320)),
  };

  if (!rule) {
    return (
      <div ref={ref} className="wb-popover" role="dialog" aria-label={t('New preference')} style={style}>
        <p className="wb-popover-title">{label}</p>
        <div className="wb-choice">
          <button type="button" className="wb-choice-btn is-together" onClick={() => onChoose?.('together')}>
            {t('Together')}
          </button>
          <button type="button" className="wb-choice-btn is-apart" onClick={() => onChoose?.('separate')}>
            {t('Separate')}
          </button>
        </div>
        <button type="button" className="wb-link-btn" onClick={onClose}>{t('Cancel')}</button>
      </div>
    );
  }

  return (
    <div ref={ref} className="wb-popover" role="dialog" aria-label={t('Edit preference')} style={style}>
      <p className="wb-popover-title">{label}</p>
      <div className="wb-choice" role="group" aria-label={t('Type')}>
        <button
          type="button" className="wb-choice-btn is-together" disabled={busy}
          aria-pressed={rule.type === 'together'} onClick={() => save({ type: 'together' })}
        >
          {t('Together')}
        </button>
        <button
          type="button" className="wb-choice-btn is-apart" disabled={busy}
          aria-pressed={rule.type === 'separate'} onClick={() => save({ type: 'separate' })}
        >
          {t('Separate')}
        </button>
      </div>
      <label className="wb-check">
        <input
          type="checkbox" checked={rule.is_hard} disabled={busy}
          onChange={(e) => save({ is_hard: e.target.checked })}
          aria-label={t('Required preference (must always hold)')}
        />
        <span>{t('Required')}</span>
      </label>
      {!rule.is_hard && (
        <label className="wb-field">
          <span>{t('Weight (1–10)')}</span>
          <span className="wb-weight">
            <input
              type="range" min={1} max={10} step={1} value={weight} disabled={busy}
              onChange={(e) => setWeight(parseInt(e.target.value))}
              onPointerUp={() => { if (weight !== rule.weight) save({ weight }); }}
              onKeyUp={() => { if (weight !== rule.weight) save({ weight }); }}
            />
            <span className="wb-weight-value" aria-hidden>{weight}</span>
          </span>
        </label>
      )}
      <div className="wb-popover-actions">
        <button type="button" className="wb-link-btn is-danger" onClick={remove} disabled={busy}>{t('Delete preference')}</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>{t('Done')}</button>
      </div>
    </div>
  );
}
