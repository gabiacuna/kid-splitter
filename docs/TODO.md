# TODO

Things to do later that aren't planned features yet. Newest first.

- [ ] **Version history for cohorts, in its own PR** (added 2026-12-13).
  Board 4 ("Historial de versiones") of the "Kid Splitter – collaboration options" design, and
  phases 4 and 6 of `docs/design-implementation/12-collaborative-cohorts.md`: an activity log
  (`cohort_events`, written in the same transaction as each change, with autosave edits merged)
  with a History panel and undo of a single change, then whole-cohort snapshots (on "Save
  version" and on every solve, linked from `solutions.version_id`) that can be compared and
  restored. Decide first: who can restore (any editor or only the owner), how long history is
  kept, and whether a deleted student's name stays in old entries.

- [ ] **Shrink the frontend bundle** (added 2026-12-13).
  `npm run build` warns that the main chunk is over 500 kB (about 590 kB after shared cohorts;
  578 kB before). React Flow and supabase-js are already lazy-loaded. Split the remaining heavy
  routes (solutions, profile, the rules editor) with `React.lazy`, check what else is large with
  a bundle visualiser, and only then decide whether to raise `chunkSizeWarningLimit`.

- [ ] **Audit what the Realtime access token exposes** (added 2026-12-13).
  Live collaboration (presence, live updates) needs the Supabase access token in the browser:
  `GET /api/auth/realtime-token` hands it to `supabase.realtime.setAuth()`. That weakens the
  httpOnly-cookie design, because a script injected into the page (XSS) could copy the token and
  use it from elsewhere until it expires. Check, and fix anything that fails:
  - **No XSS sinks.** Nothing renders user text as HTML: no `dangerouslySetInnerHTML`, no
    `innerHTML`, no `href`/`src` built from user input (comments, student names, notes, cohort
    names, emails). Comment bodies and @mentions in particular must render as plain text.
  - **CSP stays strict.** `script-src 'self'` with no `'unsafe-inline'`/`'unsafe-eval'`;
    `connect-src` adds only the project's Supabase Realtime host (`wss://<ref>.supabase.co`),
    not a wildcard. No third-party scripts.
  - **Token endpoint.** Same-origin only (no CORS), `Cache-Control: no-store`, rate limited,
    401 when signed out, never logged (check Cloud Run request logs and error reporting).
  - **Token handling in the browser.** Kept in memory only, never in `localStorage`,
    `sessionStorage`, URLs or error messages; refreshed before it expires; dropped on logout.
  - **Token lifetime.** Supabase JWT expiry is 1 hour or less, and refresh-token rotation and
    reuse detection are on (Authentication → Sessions).
  - **Channel access.** Realtime "Allow public access" is off. The `realtime.messages` policy
    lets a user join `cohort:<id>` only when their JWT email belongs to a member of that cohort;
    tests prove a non-member and a removed member can't subscribe or send. Known gap: Realtime
    checks the policy when a client joins, so a member removed while connected keeps receiving
    the channel's events until their token expires (up to 1 hour). Events carry only ids, so
    they learn that something changed, not what. Consider having the client re-join (fresh
    policy check) whenever a `members` event arrives.
  - **What travels over Realtime.** Broadcast payloads carry ids, versions and changed field
    names only, never student names, gender, tags or notes; presence carries only the member's
    teacher id, email and current tab/rule id. Clients load the rows through the API, which
    checks roles.
  - **What the token can do outside our app.** The token is also valid against Supabase's REST
    and GraphQL APIs. Confirm that all app tables stay locked there (migration 004: RLS on, no
    grants to `anon`/`authenticated`), including tables added later.

- [ ] **Move production to `kid-splitter.com`** (added 2026-12-08).
  `deploy.sh` now defaults `APP_URL` to `https://kid-splitter.com`. Before the next deploy to
  `main`, finish the steps in `docs/deployment/gcp-supabase.md` → "Custom domain", and in
  Supabase → Authentication → URL Configuration set the Site URL to `https://kid-splitter.com`
  and add `https://kid-splitter.com/reset-password` to Redirect URLs. Then check that login,
  password reset and a share link all work on the new domain.

- [x] **Verify the password-reset flow against real Supabase** (added 2026-11-24).
  "Forgot password" (`POST /auth/forgot-password` → `/reset-password`, see
  `docs/design-review/01-ui-pass.md`) sends Supabase's recovery email with
  `redirect_to=<FRONTEND_URL>/reset-password`. The redirect URL is already on the allow-list in
  Supabase (**Authentication → URL Configuration → Redirect URLs**, done 2026-11-27); make sure
  `FRONTEND_URL` is set in the backend environment. Still to check with a real account: the email
  arrives, the link opens the reset page (not the Site URL), the new password works, and an
  expired/used link shows "This link has expired". The Playwright tests only cover this flow
  with mocked responses.

- [ ] **Verify real account deletion and password change against Supabase** (added 2026-11-23).
  `POST /account/delete` and `POST /account/password` are mocked in the Playwright suite so the
  shared test teacher isn't mutated or deleted. Using a throwaway account (with
  `SUPABASE_SECRET_KEY` set in `backend/.env`), verify:
  - changing the password on `/profile` succeeds and the new password works on next sign-in
  - deleting the account removes both the Supabase user and local cohorts, and signing up again
    with the same email works cleanly.

- [x] **Check the "Check your email" flow against real Supabase** (added 2026-11-23).
  The resend button (`POST /auth/resend-confirmation`, `ResendConfirmation.tsx`) is only
  tested with mocked responses, so no real email has gone through it. Sign up with a fresh
  address and check:
  - the confirmation email arrives (check spam), and the link activates the account
  - "Resend confirmation email" on the "Check your email" screen sends a second email
  - logging in before confirming shows "Confirm your email first" with the resend button
  - the rate-limit message shows up when Supabase's built-in mailer refuses (it only
    allows a few emails per hour per project). If that's too limiting, configure custom
    SMTP in Supabase or turn off "Confirm email" for development.
