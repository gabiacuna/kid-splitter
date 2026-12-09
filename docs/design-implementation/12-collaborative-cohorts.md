# Collaborative cohorts: sharing, live co-editing, comments and version history

**Scope:** backend + frontend + infra · **Status:** research / proposal (nothing built)

## Goal

Let a teacher share a cohort with colleagues (other teachers, the head of year, the school
counsellor) so that several people can edit students and rules, ideally **at the same time**
and seeing each other's changes live: a "whiteboard mode" for the rules. People who shouldn't
edit can still **leave comments**, and every change is kept in a **version history** that can be
browsed and restored.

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
| See students, rules, solutions, version history | ✅ | ✅ | ✅ |
| Comment, reply, resolve own threads (Part 4) | ✅ | ✅ | ✅ |
| Resolve anyone's threads | | ✅ | ✅ |
| Edit students and rules, run the solver, export | | ✅ | ✅ |
| Save a named version, restore a version (Part 5) | | ✅ | ✅ |
| Rename/delete cohort, manage members, public share links | | | ✅ |

"Viewer" is really "viewer + commenter". If some people should only read (e.g. a parent-facing
contact), add a fourth `reader` role later; no need to start with it.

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

## Part 4: Comment mode

Lets viewers (and everyone else) discuss the setup without touching it: "Are we sure Tomás and
Lucas should be apart? They did well together in 3rd grade." Editors read it and act on it.

### Data model

```text
cohort_comments
  id, cohort_id FK ON DELETE CASCADE
  author_id     FK teachers.id ON DELETE SET NULL   -- shown as "Former member" if the account goes
  target_type   'cohort' | 'student' | 'binary' | 'unary' | 'solution' | 'class'
  target_id     nullable (null = general comment on the cohort)
  class_number  nullable (for target_type 'class': "Class 2 of solution X")
  parent_id     nullable FK cohort_comments.id   -- replies; one level of threading is enough
  body          text (length-limited, plain text + @mentions)
  resolved_at, resolved_by
  created_at, edited_at, deleted_at (soft delete, so a thread keeps its shape)
```

- **Anchoring:** comments point at a rule, student, solution or class. `target_id` has no FK
  (it points at several tables), so when a rule is deleted the comment stays and shows
  "on a deleted rule", with the rule's last text taken from the version history (Part 5).
  A student deleted from the cohort does the same.
- **Endpoints:** `GET /cohorts/{id}/comments?target_type=&target_id=&resolved=`,
  `POST /cohorts/{id}/comments`, `PATCH /comments/{id}` (author edits text; any editor or the
  author resolves), `DELETE /comments/{id}` (author or owner).

### UI

- **Comment mode toggle** in the cohort header. For viewers the rules editor is read-only and
  this mode is on by default; for editors it's a switch so comments don't clutter editing.
- A speech-bubble badge with a count on each rule row, student row and solution card; clicking
  opens a side panel with the thread. A cohort-level panel lists all open threads, filterable
  by "open / resolved / mentions me".
- **Suggest a change** (optional, nice for viewers): a comment can carry a proposed rule
  (e.g. "together → apart, weight 8") that an editor applies with one click. Store it as
  `suggestion JSONB` on the comment; applying it is a normal rule edit by the editor.

### Live and notifications

- New comments, replies and resolutions are broadcast on the same `cohort:{id}` Realtime channel
  (Part 3), so threads update live. Without Part 3, refetch on panel open and every ~30 s.
- `@mentions` and "reply to your comment" can send an email digest later; start with an unread
  count in the app (`comment_reads(teacher_id, cohort_id, last_read_at)`).

### Privacy

Comments will contain sensitive notes about children ("parents are separating"). Treat them like
student data: only members see them, they're **never** included in public share links, they
cascade away with the cohort, and they're included in the author's account export. The UI should
nudge teachers to keep them factual (they may be subject to data-access requests).

---

## Part 5: Version history

Two layers that complement each other: a fine-grained **activity log** of every change, and
**versions** (whole-cohort snapshots) that can be compared and restored.

### Layer 1: activity log (who changed what, when)

```text
cohort_events
  id bigserial, cohort_id FK ON DELETE CASCADE
  actor_id      FK teachers.id ON DELETE SET NULL
  entity_type   'cohort' | 'student' | 'binary' | 'unary' | 'solution' | 'member' | 'version'
  entity_id
  op            'create' | 'update' | 'delete' | 'import' | 'solve' | 'restore'
  before JSONB, after JSONB   -- only the changed fields for updates
  created_at
```

- Written **in the same transaction** as the change, by one helper (`record_event(db, …)`)
  called from the routers, so a change and its log entry can't diverge. CSV import writes one
  `import` event summarising the batch rather than one per student.
  (Alternative: Postgres triggers catch every path, including cascades, but need the actor id
  passed with `SET LOCAL app.actor_id`, and are harder to test. Start with the helper.)
- Autosave makes many tiny updates (a weight dragged from 3 to 8 may be 5 saves). Merge them
  when writing: if the last event is the same actor + entity + `update` within ~2 minutes,
  update that event's `after` instead of inserting a new one.
- **UI:** a "History" panel on the cohort: entries grouped into sessions by person and time
  ("Ana, today 10:12–10:25: added 3 rules, changed 2, deleted 1"), expandable to individual
  changes in plain language ("Tomás & Lucas: together → apart"). Each rule row gets
  "History" in its menu, filtered to that rule. A single change can be **undone** (applies the
  `before` values as a new edit, which is itself logged).
- This is also the audit trail for the Part 2 conflict message ("Ana changed this rule 10 s ago").

### Layer 2: versions (snapshots you can restore)

```text
cohort_versions
  id, cohort_id FK ON DELETE CASCADE
  label         nullable ("Before meeting with the principal")
  kind          'manual' | 'solve' | 'restore' | 'auto'
  created_by, created_at
  snapshot JSONB  -- cohort settings + all students + all rules, with their ids
  last_event_id   -- the activity-log position this snapshot matches
```

- **Created** when: an editor clicks "Save version" (with a label); **every solve**, linking
  `solutions.version_id` to the snapshot; before every restore; and automatically at the end
  of an editing session if anything changed (e.g. the first change after 30 min of quiet).
- **Every solve gets a version** fixes a gap that exists today: solutions don't remember which
  rules produced them, and `solve.py` recomputes scores against the *current* rules on read.
  With `version_id` the solution page can say "made with version from Tue 10:14" and show a
  "rules changed since this solve" diff.
- **Compare:** diff two snapshots (or a snapshot vs. now) by id: rules added/removed/changed,
  students added/removed/renamed, settings changed. Reuses the same plain-language renderer as
  the activity log.
- **Restore:** an editor picks a version; the server first saves the current state as a
  `restore` version (so restore is itself undoable), then in one transaction replaces students
  and rules with the snapshot's, **reusing their ids** so solutions, comments and log entries
  still point at the right things, and logs one `restore` event. Broadcast a "cohort restored"
  event so other open editors reload instead of merging row by row.
  Caveat: restoring a student that had been deleted brings the student back, but class
  assignments of solutions made after the deletion don't include them; those solutions are
  marked "made with a different version".
- **Size:** a snapshot of 200 students and 300 rules is roughly 50–100 KB of JSON. Fine for the
  Supabase free tier's 500 MB, but set retention: keep all manual and solve versions, thin
  automatic ones to one per day after 30 days, and prune activity-log rows older than a year
  (or cap per cohort). Postgres compresses large JSONB values (TOAST) automatically.

### Why not just Supabase/Postgres point-in-time recovery?

PITR restores the whole database (every teacher), is a paid add-on, and isn't something a
teacher can click. Per-cohort history has to live in our own tables.

---

## Suggested phases

| Phase | Delivers | Size |
|---|---|---|
| 1 | `cohort_members` + invites + role checks, "Shared with me", member management UI | M |
| 2 | Field-level PATCH, `version` columns, 409/404 handling in the editor | S–M |
| 3 | Supabase Realtime broadcast + presence, draft merging, re-validation on remote change | M |
| 4 | Activity log (`cohort_events`) + History panel + undo a single change | M |
| 5 | Comments: threads on rules/students/solutions, comment mode, resolve, unread count | M |
| 6 | Versions: snapshots on save/solve, compare, restore; `solutions.version_id` | M |
| 7 (optional) | Suggested changes in comments, @mention emails | S–M |
| 8 (optional) | Canvas whiteboard view with live cursors | L |

Phases 1–2 are useful on their own (async collaboration, no lost writes). Phase 3 is what makes
it live. Polling (option A) can stand in for phase 3 if we want something sooner.

Phases 4–6 don't depend on phase 3 and can come before it. Phase 4 is best done early, right
after phase 2: every router change made then (field-level writes) is the same place the log
helper goes, and history only covers changes made after it ships. Comments (5) are the most
useful thing for viewers, so if viewers are the main reason for sharing, do 5 straight after 1.

## Testing notes

- Backend: role matrix tests (viewer can't write, editor can't delete cohort, non-member 403),
  version conflict tests, comment permissions (viewer can comment but not resolve others'
  threads; comments never appear in `GET /share/{token}`), every write produces exactly one
  event (or merges into the last one), restore round-trip (snapshot → edit → restore → state
  equals snapshot, ids unchanged).
- Playwright: two browser contexts logged in as two teachers on the same cohort; edit in one,
  assert the change appears in the other; edit the same field in both, assert the conflict UI.

## Open questions

1. Should members be limited to the same school (`teachers.school_name`)?
2. Can editors create public share links, or only owners?
3. Ownership on account deletion: transfer or delete?
4. Is exposing the access token to JS (for Realtime auth) acceptable, or should we start with
   "changed" pings on public channels plus refetch?
5. Should viewers be able to comment by default, or is commenting a separate permission?
6. How long should history be kept? (Affects storage, and data-retention promises to schools.)
7. Who can restore a version: any editor, or only the owner?
8. When a student is deleted, should their comments and history entries keep their name, or be
   anonymised?

## Sources

- Supabase Realtime limits: https://supabase.com/docs/guides/realtime/limits
- Supabase Realtime quotas: https://supabase.com/docs/guides/realtime/quotas
- Cloud Run WebSockets: https://docs.cloud.google.com/run/docs/triggering/websockets
- Cloud Run session affinity: https://docs.cloud.google.com/run/docs/configuring/session-affinity
