# TODO

Things to do later that aren't planned features yet. Newest first.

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
