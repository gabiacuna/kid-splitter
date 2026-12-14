import { useT } from '../i18n';
import { AlertCircleIcon } from './Icons';

/** One conflicting field, already named and formatted by the caller. */
export interface ConflictItem {
  /** Field with its article, e.g. "el peso". */
  label: string;
  /** Pronoun for the field in the sentence ("lo", "la", "las"). */
  pronoun: string;
  mine: string;
  theirs: string;
}

interface ConflictNoticeProps {
  /** Who made the other change ("Luis", or "Alguien" when unknown). */
  who: string;
  items: ConflictItem[];
  onKeepMine: () => void;
  onUseTheirs: () => void;
}

/** Inline notice under a rule or student: someone else changed a field you also changed. */
export default function ConflictNotice({ who, items, onKeepMine, onUseTheirs }: ConflictNoticeProps) {
  const t = useT();
  const mine = items.map((i) => i.mine).join(', ');
  const theirs = items.map((i) => i.theirs).join(', ');
  return (
    <div className="conflict-notice" role="group" aria-label={t('Conflicting change')}>
      <AlertCircleIcon />
      <div className="conflict-notice-text">
        {items.map((i) => (
          <p key={i.label}>
            {t('{who} changed {field} to {theirs} while you changed it to {mine}.', {
              who, field: i.label, theirs: i.theirs, mine: i.mine, pron: i.pronoun,
            })}
          </p>
        ))}
      </div>
      <div className="conflict-notice-actions">
        <button type="button" className="btn btn-primary btn-sm" onClick={onKeepMine}>{t('Keep mine ({mine})', { mine })}</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onUseTheirs}>{t('Use {who}’s ({theirs})', { who, theirs })}</button>
      </div>
    </div>
  );
}
