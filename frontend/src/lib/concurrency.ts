import { httpStatus } from './errors';

/*
 * Concurrent edits (pure, no React). An autosave sends only the fields that differ from the
 * last state the server confirmed, plus the row `version` and a `base` holding the value we
 * last saw for each of those fields. The server answers 409 when one of them changed under us.
 */

type Rec = Record<string, unknown>;

/** The last state the server confirmed for a row, and the version it had. */
export interface Synced {
  body: object;
  version?: number;
}

/** A 409 body: the fields that conflict, and the row as the server has it now. */
export interface ConflictResponse<T> {
  conflicting_fields: string[];
  current: T;
}

const entries = (o: object) => Object.entries(o) as [string, unknown][];

/** Equal as the server would compare them: null and undefined alike; tag lists as sets. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null;
  if (Array.isArray(a) && Array.isArray(b)) {
    const x = a.map(String).sort();
    const y = b.map(String).sort();
    return x.length === y.length && x.every((v, i) => v === y[i]);
  }
  return a === b;
}

/** Fields of `draft` whose value differs from `synced`. */
export function changedFields(draft: object, synced: object): Rec {
  const out: Rec = {};
  for (const [k, v] of entries(draft)) if (!sameValue(v, (synced as Rec)[k])) out[k] = v;
  return out;
}

/** The values of `keys` in `src`, as a `base` object (null where the source has none). */
export function pickFields(src: object, keys: string[]): Rec {
  const s = src as Rec;
  return Object.fromEntries(keys.map((k) => [k, s[k] ?? null]));
}

/** Body for a PUT: the changed fields plus `version` and `base`. Without a version the old contract applies. */
export function savePayload(patch: Rec, synced: Synced): Rec {
  if (synced.version === undefined) return patch;
  return { ...patch, version: synced.version, base: pickFields(synced.body, Object.keys(patch)) };
}

/**
 * After a server answer: a field takes the server's value unless the teacher has changed it
 * since the request was sent (`sent` holds the values as sent).
 */
export function mergeServer<T extends object>(draft: T, sent: object, server: object): T {
  const out = { ...draft } as Rec;
  for (const [k, v] of entries(server)) if (sameValue((draft as Rec)[k], (sent as Rec)[k])) out[k] = v;
  return out as T;
}

/** "Use theirs": like mergeServer against the last confirmed state, but the conflicting fields always take the server's value. */
export function acceptTheirs<T extends object>(draft: T, confirmed: object, server: object, conflicting: string[]): T {
  const out = mergeServer(draft, confirmed, server) as Rec;
  for (const f of conflicting) if (f in server) out[f] = (server as Rec)[f];
  return out as T;
}

/** "Keep mine": from now on the conflicting fields are measured against the server's current values and version. */
export function rebase(synced: Synced, server: object, fields: string[], version: number | undefined): Synced {
  return { body: { ...synced.body, ...pickFields(server, fields) }, version };
}

/** Parses a 409 from a save; null for any other error. */
export function readConflict<T>(err: unknown): ConflictResponse<T> | null {
  if (httpStatus(err) !== 409) return null;
  const data = (err as { response?: { data?: Partial<ConflictResponse<T>> } }).response?.data;
  if (!data || !Array.isArray(data.conflicting_fields) || !data.current) return null;
  return { conflicting_fields: data.conflicting_fields, current: data.current };
}

/** Who changed a row, without a real name: the part of the email before the "@", capitalised. */
export function editorName(updatedBy: { email: string } | null | undefined): string | null {
  const local = updatedBy?.email.split('@')[0] ?? '';
  return local ? local.charAt(0).toUpperCase() + local.slice(1) : null;
}
