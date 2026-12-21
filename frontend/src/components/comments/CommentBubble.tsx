import { useT } from '../../i18n';

interface Props {
  /** Open threads on this rule. */
  count: number;
  canComment: boolean;
  onClick: () => void;
}

/** The speech-bubble button on a rule row: the open-thread count, or "+" to start one. */
export default function CommentBubble({ count, canComment, onClick }: Props) {
  const t = useT();
  if (count === 0 && !canComment) return null;
  const label = count === 0
    ? t('Comment on this preference')
    : count === 1 ? t('1 open comment on this preference') : t('{n} open comments on this preference', { n: count });
  return (
    <button type="button" className={`comment-bubble${count > 0 ? ' has-count' : ''}`} aria-label={label} title={label} onClick={onClick}>
      {count > 0 ? count : '+'}
    </button>
  );
}
