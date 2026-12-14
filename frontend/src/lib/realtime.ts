import type { QueryKey } from '@tanstack/react-query';
import type { SupabaseClient } from '@supabase/supabase-js';
import api from './api';
import { cohortKey, cohortsKey, commentSummaryKey, commentsKey, invitesKey, membersKey, validationKey } from './queryKeys';

/*
 * Supabase Realtime for one cohort at a time (presence, live changes, cursors).
 *
 * The access token comes from our own endpoint and lives only in this module's memory: never in
 * storage, URLs or logs. It is refreshed shortly before it expires, and dropped on logout.
 * Nothing here throws into the UI: callers get `unavailable` and keep using polling.
 */

interface RealtimeTokenResponse {
  access_token: string;
  /** Unix seconds. */
  expires_at: number;
  supabase_url: string;
  publishable_key: string;
}

interface Session {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  url: string;
  key: string;
}

/** Fetch a new token this long before the current one expires. */
const REFRESH_BEFORE_MS = 60_000;

let session: Session | null = null;
let pending: Promise<Session> | null = null;
let client: SupabaseClient | null = null;
let clientUrl = '';
/** Bumped on logout so an in-flight token fetch can't put a token back after it. */
let generation = 0;

async function fetchSession(): Promise<Session> {
  const { data } = await api.get<RealtimeTokenResponse>('/auth/realtime-token');
  return {
    token: data.access_token,
    expiresAt: data.expires_at * 1000,
    url: data.supabase_url,
    key: data.publishable_key,
  };
}

/** A session with enough life left; fetches one when needed (one request at a time). */
async function currentSession(): Promise<Session> {
  if (session && session.expiresAt - Date.now() > REFRESH_BEFORE_MS) return session;
  if (!pending) {
    const gen = generation;
    pending = fetchSession()
      .then((s) => {
        if (gen === generation) session = s;
        return s;
      })
      .finally(() => { pending = null; });
  }
  return pending;
}

/**
 * supabase-js asks for the token on connect and on every heartbeat. If a refresh fails, the
 * current token is still good until it expires, so keep using it.
 */
async function accessToken(): Promise<string | null> {
  try {
    return (await currentSession()).token;
  } catch {
    return session && session.expiresAt > Date.now() ? session.token : null;
  }
}

/** The shared Realtime client, created with the token callback (no auth session is stored). */
export async function getRealtimeClient(): Promise<SupabaseClient> {
  const s = await currentSession();
  if (!client || clientUrl !== s.url) {
    if (client) void client.removeAllChannels();
    // Loaded on first use, so the library stays out of the main bundle.
    const { createClient } = await import('@supabase/supabase-js');
    client = createClient(s.url, s.key, { accessToken });
    clientUrl = s.url;
  }
  return client;
}

/** Forget the token and close every channel. Call on logout and forced sign-out. */
export function dropRealtimeSession(): void {
  generation += 1;
  session = null;
  pending = null;
  const old = client;
  client = null;
  clientUrl = '';
  if (old) {
    void old.removeAllChannels().finally(() => old.realtime.disconnect());
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type ChangeKind = 'student' | 'binary' | 'unary' | 'solution' | 'comment' | 'members' | 'cohort';

/** Broadcast `change`: ids, versions and field names only. Clients refetch the data through the API. */
export interface ChangeEvent {
  kind: ChangeKind;
  op: string;
  id?: string;
  version?: number;
  fields?: string[];
  /** Teacher id of whoever made the change. */
  by?: string;
}

/** Broadcast `cursor` (client to client): where a teacher's pointer is, in board coordinates. */
export interface CursorMessage {
  teacher_id: string;
  x: number;
  y: number;
}

const CHANGE_KINDS: ReadonlySet<string> = new Set<ChangeKind>(['student', 'binary', 'unary', 'solution', 'comment', 'members', 'cohort']);

export function asChangeEvent(payload: unknown): ChangeEvent | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.kind !== 'string' || !CHANGE_KINDS.has(p.kind) || typeof p.op !== 'string') return null;
  return {
    kind: p.kind as ChangeKind,
    op: p.op,
    id: typeof p.id === 'string' ? p.id : undefined,
    by: typeof p.by === 'string' ? p.by : undefined,
  };
}

/** Query keys a change makes stale. Nothing is refetched for kinds we don't know. */
export function keysForChange(cohortId: string, ev: ChangeEvent): QueryKey[] {
  switch (ev.kind) {
    // Deleting a student cascades to their rules and class assignments in the DB, and only the
    // student event is sent, so refetch rules and solutions too.
    case 'student': return [['students', cohortId], ['constraints', cohortId], validationKey(cohortId), ['solutions', cohortId], ['cohorts']];
    case 'binary':
    case 'unary': return [['constraints', cohortId], validationKey(cohortId)];
    case 'solution': return [['solutions', cohortId]];
    case 'comment': return [commentsKey(cohortId), commentSummaryKey(cohortId)];
    case 'members': return [membersKey(cohortId), invitesKey(cohortId), cohortKey(cohortId)];
    case 'cohort': return [cohortKey(cohortId), cohortsKey];
    default: return [];
  }
}

/** Everything a cohort page shows: refetched once after a reconnect. */
export function allCohortKeys(cohortId: string): QueryKey[] {
  return [
    cohortKey(cohortId),
    ['students', cohortId],
    ['constraints', cohortId],
    ['solutions', cohortId],
    validationKey(cohortId),
    commentsKey(cohortId),
    commentSummaryKey(cohortId),
    membersKey(cohortId),
    invitesKey(cohortId),
  ];
}
