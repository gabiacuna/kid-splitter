# Collaborative cohorts: sharing and live co-editing

**Scope:** backend + frontend + infra · **Status:** research / proposal (nothing built)

## Goal

Let a teacher share a cohort with colleagues (other teachers, the head of year, the school
counsellor) so that several people can edit students and rules, ideally **at the same time**
and seeing each other's changes live: a "whiteboard mode" for the rules.

Today the only sharing is a read-only, redacted link to one *solution* (`routers/share.py`).
A cohort, with its students and rules, belongs to exactly one teacher.

---

## What stands in the way today

| Area | Today | Problem for collaboration |
|---|---|---|
| Ownership | `cohorts.teacher_id` (one owner). Checked by `Cohort.teacher_id == teacher.id` in `dependencies.py` (`get_cohort_or_403`, `get_solution_or_403`), `constraints.py:_verify_constraint_ownership`, `students.py:47`, `cohorts.py:61` (list), `account.py` (export, delete counts) | No way to grant anyone else access |
| Editor state | `ConstraintEditorTab.tsx` snapshots rows into local drafts **once** and never merges refetches ("so refetches never clobber what's being edited") | A colleague's changes are invisible until a full reload |
| Writes | Autosave sends the **whole row** on `PUT /constraints/{kind}/{id}` (`toBody(v)`) | Last write wins per row: if A changes the weight and B the type, one change is silently lost |
| Deletes | A deleted rule returns 403 on the next `PUT` | The other editor sees "Couldn't save this rule", with no explanation |
| New rows | Exist only on the client until both students are picked | Fine (nothing to sync until complete) |
| Validation | Re-run after the local user's saves settle | Doesn't re-run when someone *else* changes rules |
| Hosting | Cloud Run, `min-instances 0`, `max-instances 3`, DB via Supabase transaction pooler (port 6543) | Hosting our own WebSockets is awkward (see option C) |

---

## Part 1: Sharing a cohort (needed whatever the real-time choice)

### Data model

```text
cohort_members
  cohort_id   FK cohorts.id  ON DELETE CASCADE
  teacher_id  FK teachers.id ON DELETE CASCADE
  role        'owner' | 'editor' | 'viewer'
  created_at
  PRIMARY KEY (cohort_id, teacher_id)

cohort_invites
  id, cohort_id, email, role, token (unique, random), invited_by, expires_at, accepted_at
```

- Migration backfills one `owner` row per existing cohort from `cohorts.teacher_id`. Keep
  `teacher_id` as "created by" for now, or drop it once everything reads `cohort_members`.
- Invite by email: if the address already has an account, add the member right away; otherwise
  send a link to `/invite/{token}` that works after sign-up/login. Sending email can reuse the
  Supabase setup, or start with a copyable invite link (no email infra needed).

### Permission checks

Replace the ownership checks listed above with one helper, e.g.
`require_cohort_role(cohort_id, teacher, min_role)`:

| Action | viewer | editor | owner |
|---|---|---|---|
| See students, rules, solutions | ✅ | ✅ | ✅ |
| Edit students and rules, run the solver, export | | ✅ | ✅ |
| Rename/delete cohort, manage members, public share links | | | ✅ |

- The dashboard list becomes "cohorts I'm a member of", with a "Shared with me" marker.
- The solver rate limit (`solve.py:118`) is keyed per teacher; consider keying it per cohort
  too so three editors can't triple the load.

### Decisions to make

- **Account deletion** (`POST /account/delete`): deleting the owner currently cascades the
  cohort away. With members, either transfer ownership to the oldest editor or delete it
  (and say so in the confirmation dialog).
- **Account export** (`account.py:115`): export only cohorts the teacher owns, or all they
  belong to?
- **Privacy:** cohorts hold children's full names, gender and sensitive tags. Sharing must be
  explicit, per cohort, with a visible member list and a way to remove people. This is also why
  a third-party collaboration service (option D) is a harder sell: it becomes another processor
  of student data.

---

## Part 2: Making concurrent edits safe

Even before anything is live, two people editing must not silently lose changes.

1. **Field-level updates.** Change autosave to send only the fields that changed
   (`PATCH`-style; `BinaryConstraintUpdate` already treats every field as optional). Then A
   changing the weight and B changing the type both survive.
2. **Optimistic concurrency.** Add a `version` integer to `binary_constraints`,
   `unary_constraints` and `students`. The client sends the version it last saw; the server
   does `UPDATE … WHERE id = :id AND version = :v` and returns **409** with the current row if
   it doesn't match. For field-level patches, the server can accept a stale version when the
   patched fields weren't changed in between, and only 409 on a real same-field conflict.
3. **Deleted rows** return **404/410** to members (instead of 403) so the UI can say
   "Ana deleted this rule" and drop the row.

This alone makes "several people in the same cohort" safe, just not live.

---

## Part 3: Live updates ("whiteboard mode")

### Options

| | How | Fits our stack? | Cost | Verdict |
|---|---|---|---|---|
| **A. Polling** | `refetchInterval` (e.g. 3–5 s) on rules/students while the tab is visible, merge into drafts | Yes, no new infra | Extra requests; Cloud Run never scales to zero while a tab is open | Good stopgap, not "live" |
| **B. Supabase Realtime** | Backend broadcasts a small event after each commit to channel `cohort:{id}`; clients subscribe, merge changes; Presence shows who's here and which rule they're editing | **Yes**: already on Supabase; sockets go to Supabase, not Cloud Run, so `min-instances 0` is unaffected | Free tier is roughly 200 concurrent connections and ~2M messages/month (verify on the official quotas page) | **Recommended** |
| **C. Own WebSockets on FastAPI** | `/api/ws/cohorts/{id}` on Cloud Run | Poor: Cloud Run requests time out (max 60 min), session affinity is best-effort, scale-down drops sockets, and fan-out across up to 3 instances needs Postgres `LISTEN/NOTIFY`, which the transaction pooler doesn't support | Likely forces `min-instances 1` (no longer $0/month) | Not recommended |
| **D. CRDT (Yjs) + Liveblocks / Hocuspocus / Y-Sweet** | The rules become a shared CRDT document | Overkill: rules are small structured rows, not free text; the solver needs them in Postgres, so the CRDT would have to be synced back to tables | Paid service or a stateful server; another processor of student data | Only if we add free-text co-editing (e.g. shared notes) |

### Recommended design (option B)

```text
Editor A ──PATCH /api/constraints/binary/42──► FastAPI ──commit──► Postgres
                                                  │
                                                  └─ POST Supabase Realtime broadcast (server key)
                                                        channel "cohort:<id>"
                                                        { kind: "binary", op: "update", id, fields, version, by }
Editor B ◄──── websocket (supabase-js) ───────── Supabase Realtime
```

- **Server sends, clients listen.** All writes still go through FastAPI, so validation and
  permissions stay in one place. After commit the backend calls Realtime's broadcast REST
  endpoint with the secret key. This avoids Postgres Changes, which would need RLS on our
  tables (we don't use RLS today; the backend owns access control).
- **Payloads:** IDs, changed fields and version. Optionally send only "row X changed" and let
  clients refetch through the authorized API, so no student data travels over Realtime at all.
- **Channel auth:** use **private channels** with an RLS policy on `realtime.messages` that
  checks `cohort_members` for `auth.uid()`. The catch: the browser currently never sees the
  Supabase JWT (it's an httpOnly cookie). Add `GET /api/auth/realtime-token` that returns the
  short-lived access token for `supabase.realtime.setAuth()`. That exposes the token to JS,
  which weakens the httpOnly design slightly; it already expires in an hour. (Public channels
  named by the unguessable cohort UUID would avoid this, but anyone with the ID could read
  presence and events, so don't use them for anything beyond "changed" pings.)
- **Teacher identity:** `teachers.id` and the Supabase `auth.uid()` are different values today
  (lookup is by email in `current_teacher`). The RLS policy needs a mapping: store the
  Supabase user id on `teachers` (`auth_user_id`) or match by email from the JWT.
- **Presence:** each client tracks `{ teacher_id, name, editing: rule_id | null }`. The editor
  shows avatars at the top ("Ana, Luis are here") and a coloured outline on a rule someone
  else is editing. This is what makes it feel like a whiteboard.
- **Merging into drafts:** the editor keeps local drafts, but applies incoming changes to every
  field **except one the local user is typing in right now** (or has an unsaved change to).
  New rows from others are appended; deleted rows disappear with a short toast.
- **Validation:** any incoming rule change triggers the same debounced re-validation as a
  local save, so the contradiction banner stays correct for everyone.
- **Reconnects:** on reconnect (tab wakes, network drops), refetch rules and students once and
  merge, since broadcast messages sent while offline are not replayed.

### Optional later: a true whiteboard view

Once live events exist, a canvas view is a frontend-only addition on the same data: students
as cards, "together"/"apart" rules as green/red lines, drag one student onto another to create
a rule, live cursors over Broadcast (ephemeral, never stored). A library such as React Flow
would cover the canvas. This is the most "whiteboard" experience but also the largest UI
effort; the list editor with presence gets most of the value first.

---

## Suggested phases

| Phase | Delivers | Size |
|---|---|---|
| 1 | `cohort_members` + invites + role checks, "Shared with me", member management UI | M |
| 2 | Field-level PATCH, `version` columns, 409/404 handling in the editor | S–M |
| 3 | Supabase Realtime broadcast + presence, draft merging, re-validation on remote change | M |
| 4 (optional) | Canvas whiteboard view with live cursors | L |

Phases 1–2 are useful on their own (async collaboration, no lost writes). Phase 3 is what makes
it live. Polling (option A) can stand in for phase 3 if we want something sooner.

## Testing notes

- Backend: role matrix tests (viewer can't write, editor can't delete cohort, non-member 403),
  version conflict tests.
- Playwright: two browser contexts logged in as two teachers on the same cohort; edit in one,
  assert the change appears in the other; edit the same field in both, assert the conflict UI.

## Open questions

1. Should members be limited to the same school (`teachers.school_name`)?
2. Can editors create public share links, or only owners?
3. Ownership on account deletion: transfer or delete?
4. Is exposing the access token to JS (for Realtime auth) acceptable, or should we start with
   "changed" pings on public channels plus refetch?

## Sources

- Supabase Realtime limits: https://supabase.com/docs/guides/realtime/limits
- Supabase Realtime quotas: https://supabase.com/docs/guides/realtime/quotas
- Cloud Run WebSockets: https://docs.cloud.google.com/run/docs/triggering/websockets
- Cloud Run session affinity: https://docs.cloud.google.com/run/docs/configuring/session-affinity
