import { useEffect, useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { commentsApi, type CommentFilter, type CreateCommentBody } from '../lib/api';
import { commentSummaryKey, commentsKey, validationKey } from '../lib/queryKeys';
import { useLive } from './useCohortChannel';

/**
 * Comments poll every 30 s, or every 2 min as a safety net while Realtime is live (it pushes
 * the changes). Polling pauses while the tab is hidden.
 */
export const COMMENT_POLL_MS = 30_000;
export const COMMENT_POLL_LIVE_MS = 120_000;

interface Options {
  filter: CommentFilter;
  /** Thread list is fetched only while the panel is open. The summary (bubble counts) always is. */
  threadsEnabled: boolean;
}

/**
 * Comments for one cohort: the thread list for the open panel, the summary for counts and
 * unread badges, and the mutations. Each write refreshes both queries; applying a suggestion
 * also refreshes the rules, which the editor then picks up row by row.
 */
export function useCohortComments(cohortId: string, { filter, threadsEnabled }: Options) {
  const qc = useQueryClient();
  const live = useLive().status === 'live';
  const poll = useMemo(() => ({
    refetchInterval: live ? COMMENT_POLL_LIVE_MS : COMMENT_POLL_MS,
    refetchIntervalInBackground: false,
  }), [live]);
  const target = filter.target?.target_id ?? null;
  const targetType = filter.target?.target_type ?? null;

  const threads = useQuery({
    queryKey: [...commentsKey(cohortId), filter.status, targetType, target],
    queryFn: () => commentsApi.list(cohortId, filter),
    enabled: threadsEnabled,
    ...poll,
  });
  const summary = useQuery({
    queryKey: commentSummaryKey(cohortId),
    queryFn: () => commentsApi.summary(cohortId),
    ...poll,
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: commentsKey(cohortId) });
    qc.invalidateQueries({ queryKey: commentSummaryKey(cohortId) });
  };

  const markRead = useMutation({
    mutationFn: () => commentsApi.markRead(cohortId),
    onSuccess: () => qc.invalidateQueries({ queryKey: commentSummaryKey(cohortId) }),
  });
  const create = useMutation({
    mutationFn: (body: CreateCommentBody) => commentsApi.create(cohortId, body),
    onSuccess: refresh,
  });
  /** A reply repeats its thread's target, which the server checks against the parent. */
  const reply = useMutation({
    mutationFn: (v: { target_type: string; target_id: string | null; parent_id: string; body: string; mention_ids: string[] }) =>
      commentsApi.create(cohortId, {
        target_type: v.target_type,
        target_id: v.target_id ?? undefined,
        parent_id: v.parent_id,
        body: v.body,
        mention_ids: v.mention_ids,
      }),
    onSuccess: refresh,
  });
  /** Author only. Sends the new text and the mentions that still apply to it. */
  const edit = useMutation({
    mutationFn: (v: { id: string; body: string; mention_ids: string[] }) =>
      commentsApi.edit(v.id, { body: v.body, mention_ids: v.mention_ids }),
    onSuccess: refresh,
  });
  const setResolved = useMutation({
    mutationFn: (v: { id: string; resolved: boolean }) => commentsApi.setResolved(v.id, v.resolved),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => commentsApi.remove(id),
    onSuccess: refresh,
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => commentsApi.dismissSuggestion(id),
    onSuccess: refresh,
  });
  const apply = useMutation({
    mutationFn: (id: string) => commentsApi.applySuggestion(id),
    onSuccess: () => {
      refresh();
      qc.invalidateQueries({ queryKey: ['constraints', cohortId] });
      qc.invalidateQueries({ queryKey: validationKey(cohortId) });
    },
  });

  // Opening the panel marks it read. Each later poll that finds new comments marks those read too.
  const unread = summary.data?.unread ?? 0;
  const markReadNow = markRead.mutate;
  useEffect(() => {
    if (threadsEnabled && unread > 0) markReadNow();
  }, [threadsEnabled, unread, markReadNow]);

  return { threads, summary, create, reply, edit, setResolved, remove, dismiss, apply };
}
