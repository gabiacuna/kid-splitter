import axios from 'axios';
import type {
  ApplySuggestionResponse, Comment, CommentSuggestion, CommentSummary, CommentThread, CohortMember, CreatedInvite,
  GrantableRole, InvitePreview, PendingInvite, Role, ShareLink,
} from './types';

export const API_BASE = import.meta.env.VITE_API_URL || '/api';
/** Default request timeout. Long calls (solve) pass their own `timeout`. */
export const DEFAULT_TIMEOUT_MS = 20_000;
export const SOLVE_TIMEOUT_MS = 60_000;

const api = axios.create({
  baseURL: API_BASE,
  withCredentials: true,
  timeout: DEFAULT_TIMEOUT_MS,
});

/** No response at all (offline, server down, timeout): the connection banner listens for this. */
export const NETWORK_ERROR_EVENT = 'api:network-error';
export const NETWORK_OK_EVENT = 'api:network-ok';

let isRefreshing = false;
let failedQueue: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];

function processQueue(error: unknown) {
  failedQueue.forEach(({ resolve, reject }) => {
    if (error) reject(error);
    else resolve(null);
  });
  failedQueue = [];
}

api.interceptors.response.use(
  (res) => { window.dispatchEvent(new Event(NETWORK_OK_EVENT)); return res; },
  async (error) => {
    if (!error.response && !axios.isCancel(error) && error.code !== 'ERR_CANCELED') {
      window.dispatchEvent(new Event(NETWORK_ERROR_EVENT));
    } else if (error.response) {
      window.dispatchEvent(new Event(NETWORK_OK_EVENT)); // the server answered, even if with an error
    }
    const original = error.config;
    if (error.response?.status === 401 && !original._retry && original.url !== '/auth/refresh' && original.url !== '/auth/login' && original.url !== '/auth/me') {
      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        }).then(() => api(original)).catch((e) => Promise.reject(e));
      }
      original._retry = true;
      isRefreshing = true;
      try {
        await api.post('/auth/refresh');
        processQueue(null);
        return api(original);
      } catch (refreshError) {
        processQueue(refreshError);
        window.dispatchEvent(new Event('auth:logout'));
        return Promise.reject(refreshError);
      } finally {
        isRefreshing = false;
      }
    }
    return Promise.reject(error);
  }
);

export default api;

// ---------------------------------------------------------------------------
// Sharing: members, invites, public links, export
// ---------------------------------------------------------------------------

export const membersApi = {
  list: (cohortId: string) => api.get<CohortMember[]>(`/cohorts/${cohortId}/members`).then((r) => r.data),
  changeRole: (cohortId: string, teacherId: string, role: GrantableRole) =>
    api.patch<CohortMember>(`/cohorts/${cohortId}/members/${teacherId}`, { role }).then((r) => r.data),
  remove: (cohortId: string, teacherId: string) => api.delete(`/cohorts/${cohortId}/members/${teacherId}`),
  leave: (cohortId: string) => api.delete(`/cohorts/${cohortId}/members/me`),
  transfer: (cohortId: string, teacherId: string) => api.post(`/cohorts/${cohortId}/transfer`, { teacher_id: teacherId }),
};

export const invitesApi = {
  create: (cohortId: string, email: string, role: GrantableRole) =>
    api.post<CreatedInvite>(`/cohorts/${cohortId}/invites`, { email, role }).then((r) => r.data),
  listPending: (cohortId: string) => api.get<PendingInvite[]>(`/cohorts/${cohortId}/invites`).then((r) => r.data),
  renew: (inviteId: string) => api.post<CreatedInvite>(`/invites/${inviteId}/renew`).then((r) => r.data),
  revoke: (inviteId: string) => api.delete(`/invites/${inviteId}`),
  preview: (token: string) => api.get<InvitePreview>(`/invites/by-token/${token}`).then((r) => r.data),
  accept: (token: string) => api.post<{ cohort_id: string; role: Role }>(`/invites/by-token/${token}/accept`).then((r) => r.data),
};

export const shareLinksApi = {
  list: (cohortId: string) => api.get<ShareLink[]>(`/cohorts/${cohortId}/share-links`).then((r) => r.data),
  /** Same endpoint the solution's Share button uses. */
  revoke: (solutionId: string) => api.delete(`/solutions/${solutionId}/share`),
};

// ---------------------------------------------------------------------------
// Comments (phase 5)
// ---------------------------------------------------------------------------

export type CommentStatus = 'open' | 'resolved' | 'mentions';

export interface CommentFilter {
  status: CommentStatus;
  /** Only threads about this rule or student. Omit for the whole cohort. */
  target?: { target_type: string; target_id: string };
}

export interface CreateCommentBody {
  target_type: string;
  target_id?: string;
  parent_id?: string;
  body: string;
  mention_ids?: string[];
  suggestion?: CommentSuggestion;
}

export const commentsApi = {
  list: (cohortId: string, filter: CommentFilter) =>
    api.get<CommentThread[]>(`/cohorts/${cohortId}/comments`, {
      params: { status: filter.status, target_type: filter.target?.target_type, target_id: filter.target?.target_id },
    }).then((r) => r.data),
  summary: (cohortId: string) => api.get<CommentSummary>(`/cohorts/${cohortId}/comments/summary`).then((r) => r.data),
  markRead: (cohortId: string) => api.post(`/cohorts/${cohortId}/comments/read`),
  create: (cohortId: string, body: CreateCommentBody) =>
    api.post<Comment>(`/cohorts/${cohortId}/comments`, body).then((r) => r.data),
  /** Author only: edits the text and mentions. */
  edit: (commentId: string, body: { body?: string; mention_ids?: string[] }) =>
    api.patch<Comment>(`/comments/${commentId}`, body).then((r) => r.data),
  /** Top-level comments only: the thread's author or an editor. */
  setResolved: (commentId: string, resolved: boolean) =>
    api.patch<Comment>(`/comments/${commentId}`, { resolved }).then((r) => r.data),
  /** Soft delete: the author or the owner. */
  remove: (commentId: string) => api.delete(`/comments/${commentId}`),
  applySuggestion: (commentId: string) =>
    api.post<ApplySuggestionResponse>(`/comments/${commentId}/suggestion/apply`).then((r) => r.data),
  dismissSuggestion: (commentId: string) =>
    api.post<Comment>(`/comments/${commentId}/suggestion/dismiss`).then((r) => r.data),
};

/** Account export URL. Repeats `cohort_id` per cohort; no ids = the owned cohorts (server default). */
export function accountExportPath(cohortIds: string[]): string {
  if (cohortIds.length === 0) return '/account/export.xlsx';
  const params = new URLSearchParams();
  for (const id of cohortIds) params.append('cohort_id', id);
  return `/account/export.xlsx?${params.toString()}`;
}
