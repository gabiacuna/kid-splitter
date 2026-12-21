import type { Comment } from '../../lib/types';
import { describeSuggestion, type CurrentRule } from '../../lib/comments';
import { useT } from '../../i18n';

interface Props {
  comment: Comment;
  current: CurrentRule | null;
  canApply: boolean;
  canDismiss: boolean;
  busy: boolean;
  onApply: () => void;
  onDismiss: () => void;
}

/** A proposed change to a rule, from the thread's first comment. Applying it resolves the thread. */
export default function SuggestionBox({ comment, current, canApply, canDismiss, busy, onApply, onDismiss }: Props) {
  const t = useT();
  if (!comment.suggestion) return null;

  if (comment.suggestion_status) {
    return (
      <p className="suggestion-note">
        {comment.suggestion_status === 'applied' ? t('Suggestion applied') : t('Suggestion dismissed')}
      </p>
    );
  }

  const deleted = comment.target_deleted;
  return (
    <div className="suggestion-box">
      <span>
        <strong>{t('Suggestion:')}</strong>{' '}
        {describeSuggestion(comment.suggestion, current, t)}
      </span>
      {deleted && <span className="form-hint">{t('The preference no longer exists, so this suggestion can’t be applied.')}</span>}
      <span className="suggestion-actions">
        {canApply && !deleted && (
          <button type="button" className="btn btn-primary btn-sm" onClick={onApply} disabled={busy}>{t('Apply suggestion')}</button>
        )}
        {canDismiss && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onDismiss} disabled={busy}>{t('Dismiss')}</button>
        )}
      </span>
    </div>
  );
}
