import { useState } from 'react';
import type { Comment, CommentThread, CohortMember } from '../../lib/types';
import { authorName, type CurrentRule } from '../../lib/comments';
import { avatarTone, initials } from '../../lib/avatars';
import { timeAgo } from '../../lib/timeAgo';
import { useT } from '../../i18n';
import type { translate } from '../../i18n';
import MentionText from './MentionText';
import Composer, { type ComposerSubmit } from './Composer';
import SuggestionBox from './SuggestionBox';

type T = typeof translate;

export interface ThreadPermissions {
  meId?: string;
  /** Commenter and up: may reply. */
  canComment: boolean;
  /** Editor and up: may resolve anyone's thread, apply and dismiss suggestions. */
  canEdit: boolean;
  isOwner: boolean;
}

interface Props {
  thread: CommentThread;
  members: CohortMember[];
  current: CurrentRule | null;
  perms: ThreadPermissions;
  busy: boolean;
  onReply: (thread: CommentThread, v: ComposerSubmit) => Promise<string | null>;
  onResolve: (thread: CommentThread, resolved: boolean) => void;
  onApply: (thread: CommentThread) => void;
  onDismiss: (thread: CommentThread) => void;
  onDelete: (comment: Comment) => void;
  /** Set when the thread is about a live rule: the header becomes a button that shows it. */
  onGoToRule?: () => void;
}

/** What a thread is about, in the panel's own words. */
function targetTitle(c: Comment, current: CurrentRule | null, t: T): string {
  if (c.target_type === 'cohort') return t('About the cohort');
  if (c.target_deleted) return c.target_type === 'student' ? t('On a deleted student') : t('On a deleted rule');
  const base = c.target_label ?? (c.target_type === 'student' ? t('Student') : t('Rule'));
  if (c.target_type === 'binary' && current?.type) {
    return `${base} · ${current.type === 'together' ? t('Together') : t('Separate')}`;
  }
  return base;
}

function CommentLine({ c, meId, canDelete, confirming, onAskDelete, onConfirmDelete, onCancelDelete, t }: {
  c: Comment; meId?: string; canDelete: boolean; confirming: boolean;
  onAskDelete: () => void; onConfirmDelete: () => void; onCancelDelete: () => void; t: T;
}) {
  const name = authorName(c.author, meId, t);
  const email = c.author?.email ?? '';
  return (
    <li className={`comment-line${c.deleted ? ' is-deleted' : ''}`}>
      <span className={`comment-avatar comment-avatar--${email ? avatarTone(email) : 1}`} aria-hidden="true">
        {c.author ? initials(c.author) : '?'}
      </span>
      <div className="comment-main">
        <div className="comment-meta">
          <strong>{name}</strong>
          <span className="comment-time">· {timeAgo(c.created_at)}</span>
        </div>
        {c.deleted
          ? <p className="comment-body">{t('This comment was deleted.')}</p>
          : <p className="comment-body"><MentionText text={c.body} mentions={c.mentions} /></p>}
        {canDelete && !c.deleted && (
          confirming ? (
            <span className="comment-confirm">
              <span>{t('Delete this comment?')}</span>
              <button type="button" className="btn btn-danger btn-sm" onClick={onConfirmDelete}>{t('Delete')}</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onCancelDelete}>{t('Cancel')}</button>
            </span>
          ) : (
            <button type="button" className="comment-delete" onClick={onAskDelete}>{t('Delete')}</button>
          )
        )}
      </div>
    </li>
  );
}

/** One top-level comment with its replies, its suggestion, and the thread actions. */
export default function ThreadCard({ thread, members, current, perms, busy, onReply, onResolve, onApply, onDismiss, onDelete, onGoToRule }: Props) {
  const t = useT();
  const [replying, setReplying] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const resolved = thread.resolved_at !== null;
  const isAuthor = !!thread.author && thread.author.teacher_id === perms.meId;
  const canResolve = isAuthor || perms.canEdit;
  const canReply = perms.canComment && !resolved && !thread.deleted;
  const canApply = perms.canEdit && thread.suggestion_status === null;
  const canDismiss = (perms.canEdit || isAuthor) && thread.suggestion_status === null;
  const canDeleteComment = (c: Comment) => (!!c.author && c.author.teacher_id === perms.meId) || perms.isOwner;

  const all = [thread, ...thread.replies];
  const title = targetTitle(thread, current, t);
  const linkable = !!onGoToRule && (thread.target_type === 'binary' || thread.target_type === 'unary') && !!thread.target_id && !thread.target_deleted;

  return (
    <article className={`thread-card${resolved ? ' is-resolved' : ''}`} aria-label={title}>
      <header className="thread-head">
        {linkable ? (
          <button
            type="button"
            className="thread-target thread-target-link"
            onClick={onGoToRule}
            aria-label={thread.target_label ? t('Go to rule {name}', { name: thread.target_label }) : t('Go to this rule')}
          >
            {title}
          </button>
        ) : (
          <span className="thread-target">{title}</span>
        )}
        {resolved && thread.resolved_by && (
          <span className="thread-resolved">{t('Resolved by {name}', { name: authorName(thread.resolved_by, perms.meId, t) })}</span>
        )}
      </header>

      <ul className="thread-comments">
        {all.map((c) => (
          <CommentLine
            key={c.id}
            c={c}
            meId={perms.meId}
            canDelete={canDeleteComment(c)}
            confirming={confirmId === c.id}
            onAskDelete={() => setConfirmId(c.id)}
            onConfirmDelete={() => { setConfirmId(null); onDelete(c); }}
            onCancelDelete={() => setConfirmId(null)}
            t={t}
          />
        ))}
      </ul>

      <SuggestionBox
        comment={thread}
        current={current}
        canApply={canApply}
        canDismiss={canDismiss}
        busy={busy}
        onApply={() => onApply(thread)}
        onDismiss={() => onDismiss(thread)}
      />

      {replying && canReply && (
        <Composer
          compact
          label={t('Your reply')}
          placeholder={t('Write a reply… use @ to mention someone')}
          submitLabel={t('Reply')}
          members={members}
          onSubmit={(v) => onReply(thread, v).then((err) => { if (err === null) setReplying(false); return err; })}
          onCancel={() => setReplying(false)}
        />
      )}

      {(canReply || canResolve) && !thread.deleted && (
        <div className="thread-actions">
          {canReply && !replying && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setReplying(true)}>{t('Reply')}</button>
          )}
          {canResolve && (
            <button
              type="button"
              className={`btn btn-sm ${resolved ? 'btn-secondary' : 'btn-primary'}`}
              onClick={() => onResolve(thread, !resolved)}
              disabled={busy}
            >
              {resolved ? t('Reopen') : t('Resolve')}
            </button>
          )}
        </div>
      )}
    </article>
  );
}
