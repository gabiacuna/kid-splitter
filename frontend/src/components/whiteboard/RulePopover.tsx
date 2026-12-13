import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import type { BinaryConstraint } from '../../lib/types';
import { httpStatus } from '../../lib/errors';
import { readConflict, savePayload } from '../../lib/concurrency';
import { validationKey } from '../../lib/queryKeys';
import { useT } from '../../i18n';
import { useToast } from '../Toast';

interface Props {
  cohortId: string;
  rule: BinaryConstraint;
  /** "Tomás Rojas y Lucas Muñoz" */
  label: string;
  x: number;
  y: number;
  onClose: () => void;
}

/** Edit or delete one "together/apart" rule from the board. Saves carry the version (concurrency). */
export default function RulePopover({ cohortId, rule, label, x, y, onClose }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const { showToast } = useToast();
  const ref = useRef<HTMLDivElement>(null);
  const [weight, setWeight] = useState(rule.weight);
  const [busy, setBusy] = useState(false);

  useEffect(() => setWeight(rule.weight), [rule.weight]);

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
    const full = {
      student_a_id: rule.student_a_id, student_b_id: rule.student_b_id,
      type: rule.type, is_hard: rule.is_hard, weight: rule.weight,
    };
    setBusy(true);
    try {
      await api.put(`/constraints/binary/${rule.id}`, savePayload(patch, { body: full, version: rule.version }));
      refresh();
    } catch (e) {
      if (readConflict(e)) showToast(t('Someone changed this rule. It has been updated.'), 'error');
      else if (httpStatus(e) === 404) { showToast(t('This rule was deleted by someone else.'), 'error'); onClose(); }
      else showToast(t('Couldn’t save this rule. Check it and try again.'), 'error');
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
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

  return (
    <div ref={ref} className="board-popover" role="dialog" aria-label={t('Edit rule')} style={{ left: x, top: y }}>
      <p className="board-popover-title">{label}</p>
      <label className="board-popover-field">
        <span>{t('Type')}</span>
        <select
          value={rule.type} disabled={busy}
          onChange={(e) => save({ type: e.target.value as BinaryConstraint['type'] })}
        >
          <option value="together">{t('Together')}</option>
          <option value="separate">{t('Separate')}</option>
        </select>
      </label>
      <label className="hard-check">
        <input
          type="checkbox" checked={rule.is_hard} disabled={busy}
          onChange={(e) => save({ is_hard: e.target.checked })}
          aria-label={t('Hard rule (must always hold)')}
        />
        <span>{t('Hard')}</span>
      </label>
      <label className="board-popover-field">
        <span>{t('Weight (1–10)')}</span>
        <span className="board-popover-weight">
          <input
            type="range" min={1} max={10} step={1} value={weight} disabled={rule.is_hard || busy}
            onChange={(e) => setWeight(parseInt(e.target.value))}
            onPointerUp={() => { if (weight !== rule.weight) save({ weight }); }}
            onKeyUp={() => { if (weight !== rule.weight) save({ weight }); }}
          />
          <span className="weight-value" aria-hidden>{weight}</span>
        </span>
      </label>
      <div className="board-popover-actions">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>{t('Done')}</button>
        <button type="button" className="btn btn-danger btn-sm" onClick={remove} disabled={busy}>{t('Delete rule')}</button>
      </div>
    </div>
  );
}
