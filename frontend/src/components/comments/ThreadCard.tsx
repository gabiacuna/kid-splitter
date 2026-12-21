import { useEffect, useRef, useState } from 'react';
import type { Comment, CommentThread, CohortMember } from '../../lib/types';
import { authorName, type CurrentRule } from '../../lib/comments';
import { avatarTone, initials } from '../../lib/avatars';
import { timeAgo } from '../../lib/timeAgo';
import { getLocale, useT } from '../../i18n';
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
  /** Author only: saves the edited text and mentions of one of the thread's comments. */
  onEdit: (comment: Comment, v: ComposerSubmit) => Promise<string | null>;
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
  if (c.target_deleted) return c.target_type === 'student' ? t('On a deleted student') : t('On a deleted preference');
  const base = c.target_label ?? (c.target_type === 'student' ? t('Student') : t('Preference'));
  if (c.target_type === 'binary' && current?.type) {
    return `${base} · ${current.type === 'together' ? t('Together') : t('Separate')}`;
  }
  return base;
}

function CommentLine({ c, meId, members, canDelete, confirming, onAskDelete, onConfirmDelete, onCancelDelete, onEdit, t }: {
  c: Comment; meId?: string; members: CohortMember[]; canDelete: boolean; confirming: boolean;
  onAskDelete: () => void; onConfirmDelete: () => void; onCancelDelete: () => void;
  onEdit: (v: ComposerSubmit) => Promise<string | null>; t: T;
}) {
  const [editing, setEditing] = useState(false);
  const editBtn = useRef<HTMLButtonElement>(null);
  // Set when an edit ends, so focus goes back to the Edit button once it is rendered again.
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false;
      editBtn.current?.focus();
    }
  }, [editing]);

  const name = authorName(c.author, meId, t);
  const email = c.author?.email ?? '';
  const tone = email ? avatarTone(email) : 1;
  const isMine = !!c.author && c.author.teacher_id === meId;
  const canEdit = isMine && !c.deleted;
  const showActions = !c.deleted && !editing && (canEdit || canDelete);
  const editedOn = c.edited_at ? new Date(c.edited_at).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }) : undefined;

  function finishEdit() {
    returnFocus.current = true;
    setEditing(false);
  }

  return (
    <li className={`comment-line${c.deleted ? ' is-deleted' : ''}`}>
      <span className={`comment-avatar comment-avatar--${tone}`} aria-hidden="true">
        {c.author ? initials(c.author) : '?'}
      </span>
      <div className="comment-main">
        <div className="comment-meta">
          <strong className={`comment-author presence-tone-${tone}`} title={email || undefined}>{name}</strong>
          <span className="comment-time">· {timeAgo(c.created_at)}</span>
          {editedOn && !c.deleted && <span className="comment-edited" title={editedOn}>{t('(edited)')}</span>}
        </div>
        {c.deleted && <p className="comment-body">{t('This comment was deleted.')}</p>}
        {!c.deleted && editing && (
          <Composer
            compact
            autoFocus
            label={t('Edit comment')}
            placeholder={t('Write a comment… use @ to mention someone')}
            submitLabel={t('Save')}
            members={members}
            initial={{ body: c.body, mentions: c.mentions }}
            onSubmit={(v) => onEdit({ body: v.body, mention_ids: v.mention_ids }).then((err) => { if (err === null) finishEdit(); return err; })}
            onCancel={finishEdit}
          />
        )}
        {!c.deleted && !editing && <p className="comment-body"><MentionText text={c.body} mentions={c.mentions} /></p>}
        {showActions && (
          <div className="comment-actions">
            {canEdit && (
              <button ref={editBtn} type="button" className="comment-edit" onClick={() => setEditing(true)}>{t('Edit')}</button>
            )}
            {canDelete && (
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
        )}
      </div>
    </li>
  );
}

/** One top-level comment with its replies, its suggestion, and the thread actions. */
export default function ThreadCard({ thread, members, current, perms, busy, onReply, onEdit, onResolve, onApply, onDismiss, onDelete, onGoToRule }: Props) {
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
            aria-label={thread.target_label ? t('Go to preference {name}', { name: thread.target_label }) : t('Go to this preference')}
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
            members={members}
            canDelete={canDeleteComment(c)}
            confirming={confirmId === c.id}
            onAskDelete={() => setConfirmId(c.id)}
            onConfirmDelete={() => { setConfirmId(null); onDelete(c); }}
            onCancelDelete={() => setConfirmId(null)}
            onEdit={(v) => onEdit(c, v)}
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
