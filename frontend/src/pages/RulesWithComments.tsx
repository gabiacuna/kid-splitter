import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import api, { membersApi, type CommentStatus } from '../lib/api';
import type { BinaryConstraint, Cohort, Student, UnaryConstraint } from '../lib/types';
import { membersKey } from '../lib/queryKeys';
import { canCommentRole } from '../lib/roles';
import { currentRule } from '../lib/comments';
import { useCohortComments } from '../hooks/useCohortComments';
import { useAuth } from '../hooks/useAuth';
import { useT, translate } from '../i18n';
import CommentsPanel, { type RuleRef } from '../components/comments/CommentsPanel';
import ConstraintEditorTab from './ConstraintEditorTab';

// The board pulls in React Flow: only loaded when someone opens it.
const Whiteboard = lazy(() => import('../components/whiteboard/Whiteboard'));

type Constraints = { binary: BinaryConstraint[]; unary: UnaryConstraint[] };

/** "Tomás Rojas y Lucas Muñoz · Separados": the rule as the panel names it. */
function ruleLabel(kind: 'binary' | 'unary', id: string, data: Constraints | undefined, students: Student[], t: typeof translate): string {
  if (!data) return t('Rule');
  const name = (sid: string) => {
    const s = students.find((x) => x.id === sid);
    return s ? `${s.first_name} ${s.last_name}` : '?';
  };
  if (kind === 'binary') {
    const b = data.binary.find((x) => x.id === id);
    if (!b) return t('a deleted rule');
    return `${t('{a} and {b}', { a: name(b.student_a_id), b: name(b.student_b_id) })} · ${b.type === 'together' ? t('Together') : t('Separate')}`;
  }
  const u = data.unary.find((x) => x.id === id);
  return u ? name(u.student_id) : t('a deleted rule');
}

/**
 * The Rules tab with the comments panel beside it (design board 3A). Comment mode is on by
 * default for people who can't edit; for them the rules are read-only.
 */
export default function RulesWithComments({ cohort, canEdit, onGoToSolutions, view, onViewChange }: {
  cohort: Cohort; canEdit: boolean; onGoToSolutions: () => void;
  /** The list (default) or the whiteboard. */
  view: 'list' | 'board'; onViewChange: (v: 'list' | 'board') => void;
}) {
  const t = useT();
  const { teacher } = useAuth();
  const cohortId = cohort.id;
  const canComment = canCommentRole(cohort.my_role);
  const [commentMode, setCommentMode] = useState(() => !canEdit);
  const [status, setStatus] = useState<CommentStatus>('open');
  const [focus, setFocus] = useState<{ kind: 'binary' | 'unary'; id: string } | null>(null);
  const [focusKey, setFocusKey] = useState(0);
  const [jump, setJump] = useState<{ kind: 'binary' | 'unary'; id: string; n: number } | null>(null);

  const { data: constraints } = useQuery<Constraints>({
    queryKey: ['constraints', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/constraints`).then((r) => r.data),
  });
  const { data: students = [], isSuccess: studentsLoaded } = useQuery<Student[]>({
    queryKey: ['students', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/students`).then((r) => r.data),
  });
  const { data: members = [] } = useQuery({
    queryKey: membersKey(cohortId),
    queryFn: () => membersApi.list(cohortId),
    enabled: canComment && commentMode,
  });

  const comments = useCohortComments(cohortId, {
    filter: { status, target: focus ? { target_type: focus.kind, target_id: focus.id } : undefined },
    threadsEnabled: commentMode,
  });
  const unread = comments.summary.data?.unread ?? 0;
  const showComments = commentMode && view === 'list';

  const focusRule: RuleRef | null = useMemo(() => focus && {
    kind: focus.kind,
    id: focus.id,
    label: ruleLabel(focus.kind, focus.id, constraints, students, t),
    current: currentRule(focus.id, constraints?.binary, constraints?.unary),
  }, [focus, constraints, students, t]);

  const currentOf = useCallback(
    (targetId: string | null) => currentRule(targetId, constraints?.binary, constraints?.unary),
    [constraints],
  );

  // A rule's bubble: show its threads, and put the caret in its composer.
  const onComment = useCallback((kind: 'binary' | 'unary', id: string) => {
    setStatus('open');
    setFocus({ kind, id });
    setFocusKey((k) => k + 1);
  }, []);

  // A thread's "Go to rule": show that rule's threads, and scroll its row into view (no caret move).
  const goToRule = useCallback((kind: 'binary' | 'unary', id: string) => {
    setStatus('open');
    setFocus({ kind, id });
    setJump((j) => ({ kind, id, n: (j?.n ?? 0) + 1 }));
  }, []);

  return (
    <div className="rules-comments">
      <div className="rules-toolbar">
        <div className="view-toggle" role="group" aria-label={t('Rules view')}>
          <button type="button" aria-pressed={view === 'list'} onClick={() => onViewChange('list')}>{t('List')}</button>
          <button type="button" aria-pressed={view === 'board'} onClick={() => onViewChange('board')}>{t('Whiteboard')}</button>
        </div>
        <label className="comments-switch">
          <input
            type="checkbox"
            role="switch"
            checked={commentMode}
            onChange={(e) => {
              setCommentMode(e.target.checked);
              if (!e.target.checked) setFocus(null);
            }}
          />
          <span>{t('Comment mode')}</span>
          {unread > 0 && (
            <span className="comments-unread">
              <span aria-hidden="true">{unread}</span>
              <span className="sr-only">{t('{n} new', { n: unread })}</span>
            </span>
          )}
        </label>
      </div>

      <div className={`rules-comments-grid${showComments ? ' is-open' : ''}`}>
        <div className="rules-main">
          {view === 'board' ? (
            <Suspense fallback={<div className="spinner" />}>
              {/* Mounted once students and rules are in: the board lays itself out (and fits the
                  view) from the rules, so laying out an empty set first would leave it zoomed in. */}
              {constraints && studentsLoaded
                ? <Whiteboard cohortId={cohortId} students={students} binary={constraints.binary} canEdit={canEdit} />
                : <div className="spinner" />}
            </Suspense>
          ) : (
            <ConstraintEditorTab
              cohortId={cohortId}
              onGoToSolutions={onGoToSolutions}
              readOnly={!canEdit}
              commentCounts={commentMode ? comments.summary.data?.by_target ?? {} : undefined}
              canComment={canComment}
              onComment={commentMode ? onComment : undefined}
              jumpTo={jump}
            />
          )}
        </div>
        {showComments && (
          <CommentsPanel
            perms={{ meId: teacher?.id, canComment, canEdit, isOwner: cohort.my_role === 'owner' }}
            members={members}
            comments={comments}
            status={status}
            onStatus={setStatus}
            rule={focusRule}
            onClearRule={() => setFocus(null)}
            currentOf={currentOf}
            focusKey={focusKey}
            onGoToRule={goToRule}
          />
        )}
      </div>
    </div>
  );
}
