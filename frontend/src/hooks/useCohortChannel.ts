import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { avatarTone, displayName } from '../lib/avatars';
import { allCohortKeys, asChangeEvent, getRealtimeClient, keysForChange, type CursorMessage } from '../lib/realtime';
import { useAuth } from './useAuth';

/** `unavailable`: no Realtime (token or connection failed). The page then runs on polling, with a subtle hint. */
export type LiveStatus = 'idle' | 'connecting' | 'live' | 'unavailable';
/** Where a teacher is in the cohort page. */
export type PresenceTab = 'students' | 'constraints' | 'solutions' | 'board';

/** One open tab: presence is per tab, so a teacher with two tabs open has two sessions. */
interface Session { key: string; teacherId: string; email: string; displayName: string | null; tab: PresenceTab | null; editing: string | null }

/** One teacher, however many tabs they have open. */
export interface Person {
  teacherId: string;
  email: string;
  /** The display name as the teacher set it (null if not set). */
  displayName: string | null;
  /** What to call them: the display name, else the email's local part. */
  name: string;
  tone: number;
  isMe: boolean;
  tabs: PresenceTab[];
  /** Rule key ("binary:<id>") this person's focus is on, if any. */
  editing: string | null;
}

export interface LiveValue {
  status: LiveStatus;
  me: string | undefined;
  people: Person[];
  peopleOn: (tab: PresenceTab) => Person[];
  /** Another teacher who has the rule's inputs focused. */
  editorOf: (ruleKey: string) => Person | undefined;
  /** Tell presence which rule this tab's focus is on (null: none). */
  setEditing: (ruleKey: string | null) => void;
  /** Rules and students another teacher added in the last few seconds: key → teacher id. */
  recentlyAdded: ReadonlyMap<string, string>;
  /** Teacher id that last deleted a rule or student, as the channel reported it. */
  deletedBy: (key: string) => string | undefined;
  onCursor: (cb: (m: CursorMessage) => void) => () => void;
  sendCursor: (x: number, y: number) => void;
}

const RECENT_MS = 10_000;
const COALESCE_MS = 250;

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

function readSessions(state: Record<string, unknown[]>): Session[] {
  const out: Session[] = [];
  for (const [key, metas] of Object.entries(state)) {
    for (const m of metas as Record<string, unknown>[]) {
      if (typeof m.teacher_id !== 'string' || typeof m.email !== 'string') continue;
      out.push({
        key,
        teacherId: m.teacher_id,
        email: m.email,
        displayName: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name : null,
        tab: typeof m.tab === 'string' ? (m.tab as PresenceTab) : null,
        editing: typeof m.editing === 'string' ? m.editing : null,
      });
    }
  }
  return out;
}

const noop = () => {};
const DEFAULT_LIVE: LiveValue = {
  status: 'idle', me: undefined, people: [], peopleOn: () => [], editorOf: () => undefined,
  setEditing: noop, recentlyAdded: new Map(), deletedBy: () => undefined, onCursor: () => noop, sendCursor: noop,
};

/** The page's live state, read by the rules editor, the board and the tab labels. */
export const LiveContext = createContext<LiveValue>(DEFAULT_LIVE);
export const useLive = () => useContext(LiveContext);

/**
 * Joins `cohort:<id>` (private) and keeps presence, live change events and cursors flowing.
 * Change events invalidate the queries they make stale; a reconnect refetches the whole page once.
 * A `members` event rejoins the channel, so the server checks access again (a removed member stops
 * receiving events at once instead of when their token expires).
 */
export function useCohortChannel(cohortId: string, { enabled, tab }: { enabled: boolean; tab: PresenceTab }): LiveValue {
  const qc = useQueryClient();
  const { teacher } = useAuth();
  const me = teacher?.id;
  const myEmail = teacher?.email ?? '';
  const myDisplayName = teacher?.display_name ?? null;
  const [status, setStatus] = useState<LiveStatus>('idle');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [editing, setEditingState] = useState<string | null>(null);
  const [recent, setRecent] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [rejoinCount, setRejoinCount] = useState(0);

  const tabId = useState(newId)[0];
  const channelRef = useRef<RealtimeChannel | null>(null);
  const joinedRef = useRef(false);
  const tabRef = useRef<PresenceTab>(tab);
  const editingRef = useRef<string | null>(editing);
  tabRef.current = tab;
  editingRef.current = editing;
  const cursorListeners = useRef(new Set<(m: CursorMessage) => void>());
  const lastChange = useRef(new Map<string, { by?: string; op: string }>());
  const recentTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const enabledNow = enabled && !!me && !!cohortId;

  const addRecent = useCallback((key: string, by: string) => {
    setRecent((prev) => new Map(prev).set(key, by));
    clearTimeout(recentTimers.current.get(key));
    recentTimers.current.set(key, setTimeout(() => {
      recentTimers.current.delete(key);
      setRecent((prev) => { const next = new Map(prev); next.delete(key); return next; });
    }, RECENT_MS));
  }, []);

  useEffect(() => {
    const timers = recentTimers.current;
    return () => timers.forEach(clearTimeout);
  }, []);

  // The channel itself. Re-runs when the cohort changes or after a members event.
  useEffect(() => {
    if (!enabledNow) return;
    let cancelled = false;
    let channel: RealtimeChannel | null = null;
    let client: SupabaseClient | null = null;
    let dropped = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingKeys = new Map<string, QueryKey>();

    const flush = () => {
      flushTimer = null;
      for (const key of pendingKeys.values()) void qc.invalidateQueries({ queryKey: key });
      pendingKeys.clear();
    };
    const queue = (keys: QueryKey[]) => {
      for (const k of keys) pendingKeys.set(JSON.stringify(k), k);
      if (keys.length && flushTimer === null) flushTimer = setTimeout(flush, COALESCE_MS);
    };

    const trackNow = () => {
      if (!channelRef.current || !joinedRef.current) return;
      void channelRef.current.track({ teacher_id: me, email: myEmail, display_name: myDisplayName, tab: tabRef.current, editing: editingRef.current });
    };

    setStatus('connecting');
    (async () => {
      let c: SupabaseClient;
      try {
        c = await getRealtimeClient();
      } catch {
        if (!cancelled) setStatus('unavailable');
        return;
      }
      if (cancelled) return;
      client = c;
      const ch = c.channel(`cohort:${cohortId}`, {
        config: { private: true, broadcast: { self: false }, presence: { key: tabId } },
      });
      channel = ch;
      channelRef.current = ch;

      ch.on('broadcast', { event: 'change' }, ({ payload }) => {
        const ev = asChangeEvent(payload);
        if (!ev) return;
        if (ev.kind === 'members') { setRejoinCount((n) => n + 1); return; }
        const key = ev.id ? `${ev.kind}:${ev.id}` : null;
        if (key) {
          lastChange.current.set(key, { by: ev.by, op: ev.op });
          if (ev.op === 'create' && ev.by && ev.by !== me) addRecent(key, ev.by);
        }
        queue(keysForChange(cohortId, ev));
      });
      ch.on('broadcast', { event: 'cursor' }, ({ payload }) => {
        const p = payload as Partial<CursorMessage> | null;
        if (!p || typeof p.teacher_id !== 'string' || typeof p.x !== 'number' || typeof p.y !== 'number') return;
        cursorListeners.current.forEach((cb) => cb({ teacher_id: p.teacher_id!, x: p.x!, y: p.y! }));
      });
      ch.on('presence', { event: 'sync' }, () => setSessions(readSessions(ch.presenceState())));

      ch.subscribe((state) => {
        if (cancelled) return;
        if (state === 'SUBSCRIBED') {
          joinedRef.current = true;
          trackNow();
          if (dropped) queue(allCohortKeys(cohortId));
          dropped = false;
          setStatus('live');
        } else if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT' || state === 'CLOSED') {
          joinedRef.current = false;
          dropped = true;
          setStatus('unavailable');
        }
      });
    })();

    return () => {
      cancelled = true;
      if (flushTimer !== null) clearTimeout(flushTimer);
      joinedRef.current = false;
      channelRef.current = null;
      if (channel && client) void client.removeChannel(channel);
      setSessions([]);
    };
  }, [enabledNow, cohortId, me, myEmail, myDisplayName, tabId, rejoinCount, qc, addRecent]);

  // Presence follows this tab's page and focused rule.
  useEffect(() => {
    if (!joinedRef.current || !channelRef.current) return;
    void channelRef.current.track({ teacher_id: me, email: myEmail, display_name: myDisplayName, tab, editing });
  }, [status, tab, editing, me, myEmail, myDisplayName, rejoinCount]);

  const people = useMemo<Person[]>(() => {
    const byId = new Map<string, Person>();
    const person = (teacherId: string, email: string, dn: string | null): Person => {
      let p = byId.get(teacherId);
      if (!p) {
        p = {
          teacherId, email, displayName: dn, name: displayName({ display_name: dn, email }), tone: avatarTone(email),
          isMe: teacherId === me, tabs: [], editing: null,
        };
        byId.set(teacherId, p);
      }
      return p;
    };
    for (const s of sessions) {
      const p = person(s.teacherId, s.email, s.displayName);
      if (s.tab && !p.tabs.includes(s.tab)) p.tabs.push(s.tab);
      if (s.editing && !p.isMe) p.editing = s.editing;
    }
    if (me) {
      // Our own state is local and current; the presence list may lag a little behind it.
      const self = person(me, myEmail, myDisplayName);
      if (!self.tabs.includes(tab)) self.tabs.push(tab);
      self.editing = editing;
    }
    const list = [...byId.values()];
    return list.sort((a, b) => Number(b.isMe) - Number(a.isMe) || a.name.localeCompare(b.name));
  }, [sessions, me, myEmail, myDisplayName, tab, editing]);

  const peopleOn = useCallback((t: PresenceTab) => people.filter((p) => p.tabs.includes(t)), [people]);
  const editorOf = useCallback(
    (ruleKey: string) => people.find((p) => !p.isMe && p.editing === ruleKey),
    [people],
  );
  const setEditing = useCallback((key: string | null) => setEditingState(key), []);
  const deletedBy = useCallback((key: string) => {
    const change = lastChange.current.get(key);
    return change?.op === 'delete' ? change.by : undefined;
  }, []);
  const onCursor = useCallback((cb: (m: CursorMessage) => void) => {
    cursorListeners.current.add(cb);
    return () => { cursorListeners.current.delete(cb); };
  }, []);
  const sendCursor = useCallback((x: number, y: number) => {
    const ch = channelRef.current;
    if (!ch || !joinedRef.current || !me) return;
    void ch.send({ type: 'broadcast', event: 'cursor', payload: { teacher_id: me, x, y } });
  }, [me]);

  return useMemo<LiveValue>(() => ({
    status: enabledNow ? status : 'idle',
    me,
    people,
    peopleOn,
    editorOf,
    setEditing,
    recentlyAdded: recent,
    deletedBy,
    onCursor,
    sendCursor,
  }), [status, enabledNow, me, people, peopleOn, editorOf, setEditing, recent, deletedBy, onCursor, sendCursor]);
}
