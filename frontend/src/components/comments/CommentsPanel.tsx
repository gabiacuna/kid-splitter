import { useState } from 'react';
import type { Comment, CommentThread, CohortMember } from '../../lib/types';
import { commentErrorMessage, editErrorMessage, type CurrentRule } from '../../lib/comments';
import { loadErrorMessage } from '../../lib/errors';
import type { CommentStatus } from '../../lib/api';
import { useCohortComments } from '../../hooks/useCohortComments';
import { useT } from '../../i18n';
import { useToast } from '../Toast';
import ErrorState from '../ErrorState';
import ThreadCard, { type ThreadPermissions } from './ThreadCard';
import Composer, { type ComposerSubmit } from './Composer';

/** A rule the panel is focused on (its bubble was clicked). */
export interface RuleRef {
  kind: 'binary' | 'unary';
  id: string;
  label: string;
  current: CurrentRule | null;
}

const STATUSES: CommentStatus[] = ['open', 'resolved', 'mentions'];

interface Props {
  perms: ThreadPermissions;
  members: CohortMember[];
  comments: ReturnType<typeof useCohortComments>;
  status: CommentStatus;
  onStatus: (s: CommentStatus) => void;
  rule: RuleRef | null;
  onClearRule: () => void;
  /** The rule's current values for a thread's target, or null for cohort-level and deleted targets. */
  currentOf: (targetId: string | null) => CurrentRule | null;
  /** Bumped when a bubble is clicked: moves focus to the composer. */
  focusKey: number;
  /** A thread's "Go to rule" link: shows that rule's threads and scrolls the rule into view. */
  onGoToRule: (kind: 'binary' | 'unary', id: string) => void;
}

/** The comments side panel (design board 3A): filters, threads, and the composer. */
export default function CommentsPanel({ perms, members, comments, status, onStatus, rule, onClearRule, currentOf, focusKey, onGoToRule }: Props) {
  const t = useT();
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const { threads, summary } = comments;
  const counts = summary.data;
  const list: CommentThread[] = threads.data ?? [];

  const emptyText: Record<CommentStatus, string> = {
    open: t('No open comments.'),
    resolved: t('No resolved comments yet.'),
    mentions: t('Nobody has mentioned you yet.'),
  };
  const statusLabel: Record<CommentStatus, string> = {
    open: t('Open threads'),
    resolved: t('Resolved threads'),
    mentions: t('Mentions me'),
  };

  /** Runs a thread action; a failure becomes a toast, success is silent unless `done` is given. */
  async function act(p: Promise<unknown>, fallback: string, done?: string) {
    setBusy(true);
    try {
      await p;
      if (done) showToast(done, 'success');
    } catch (e) {
      showToast(commentErrorMessage(e, t, fallback), 'error');
    } finally {
      setBusy(false);
    }
  }

  function reply(thread: CommentThread, v: ComposerSubmit): Promise<string | null> {
    return comments.reply.mutateAsync({
      target_type: thread.target_type, target_id: thread.target_id, parent_id: thread.id,
      body: v.body, mention_ids: v.mention_ids,
    }).then(() => null, (e) => commentErrorMessage(e, t, 'Could not post the reply. Try again.'));
  }

  function edit(c: Comment, v: ComposerSubmit): Promise<string | null> {
    return comments.edit.mutateAsync({ id: c.id, body: v.body, mention_ids: v.mention_ids })
      .then(() => null, (e) => editErrorMessage(e, t));
  }

  function post(v: ComposerSubmit): Promise<string | null> {
    const target = rule
      ? { target_type: rule.kind, target_id: rule.id }
      : { target_type: 'cohort' };
    return comments.create.mutateAsync({ ...target, body: v.body, mention_ids: v.mention_ids, suggestion: v.suggestion })
      .then(() => { if (status !== 'open') onStatus('open'); return null; },
        (e) => commentErrorMessage(e, t, 'Could not post the comment. Try again.'));
  }

  function deleteComment(c: Comment) {
    void act(comments.remove.mutateAsync(c.id), 'Could not delete this comment. Try again.', t('Comment deleted.'));
  }

  let body;
  if (threads.isLoading) {
    body = <div className="comments-loading"><div className="spinner" /></div>;
  } else if (threads.isError && !threads.data) {
    body = (
      <ErrorState
        compact
        message={loadErrorMessage(threads.error, 'We couldn’t load the comments.')}
        onRetry={() => threads.refetch()}
        retrying={threads.isRefetching}
      />
    );
  } else if (list.length === 0) {
    body = <p className="comments-empty">{emptyText[status]}</p>;
  } else {
    body = (
      <ul className="thread-list">
        {list.map((thread) => {
          const ruleKind = thread.target_type === 'binary' || thread.target_type === 'unary' ? thread.target_type : null;
          const ruleId = ruleKind ? thread.target_id : null;
          return (
          <li key={thread.id}>
            <ThreadCard
              thread={thread}
              members={members}
              current={currentOf(thread.target_id)}
              perms={perms}
              busy={busy}
              onReply={reply}
              onEdit={edit}
              onResolve={(th, resolved) => void act(comments.setResolved.mutateAsync({ id: th.id, resolved }), 'Could not update the thread. Try again.')}
              onApply={(th) => void act(comments.apply.mutateAsync(th.id), 'Could not apply the suggestion. Try again.', t('Suggestion applied.'))}
              onDismiss={(th) => void act(comments.dismiss.mutateAsync(th.id), 'Could not dismiss the suggestion. Try again.', t('Suggestion dismissed.'))}
              onDelete={deleteComment}
              onGoToRule={ruleKind && ruleId ? () => onGoToRule(ruleKind, ruleId) : undefined}
            />
          </li>
          );
        })}
      </ul>
    );
  }

  return (
    <aside className="comments-panel" aria-label={t('Comments')}>
      <div className="comments-head">
        <h2 className="comments-title">{t('Comments')}</h2>
        <span className="comments-open">{t('{n} open', { n: counts?.open ?? 0 })}</span>
      </div>

      <div className="comments-tabs" role="group" aria-label={t('Show')}>
        {STATUSES.map((s) => (
          <button
            key={s}
            type="button"
            className={`comments-tab${status === s ? ' active' : ''}`}
            aria-pressed={status === s}
            onClick={() => onStatus(s)}
          >
            {statusLabel[s]}
            {s === 'mentions' && (counts?.unread_mentions ?? 0) > 0 && (
              <span className="comments-dot" role="img" aria-label={t('Unread mentions')} />
            )}
          </button>
        ))}
      </div>

      {rule && (
        <div className="comments-scope">
          <span>{t('Only about {label}', { label: rule.label })}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClearRule}>{t('Show all')}</button>
        </div>
      )}

      <div className="comments-list" aria-live="polite">{body}</div>

      {perms.canComment ? (
        <Composer
          label={rule ? t('New comment on {label}', { label: rule.label }) : t('New comment on the cohort')}
          placeholder={t('Write a comment… use @ to mention someone')}
          submitLabel={t('Post comment')}
          members={members}
          focusKey={focusKey}
          suggest={rule && rule.current ? { kind: rule.kind, current: rule.current } : undefined}
          onSubmit={post}
        />
      ) : (
        <p className="form-hint">{t('You can read the comments, but not add them.')}</p>
      )}
    </aside>
  );
}
