# Kid Splitter walkthrough: UI issues, bad practices and bugs

**Method:** 4 Haiku agents drove Playwright (Chromium) against the local stack (Vite :5173 → backend :8001), mostly in Spanish with an English spot check, at 360, 390, 768, 1280 and 1920 px. axe-core isn't installed, so accessibility checks were manual. Walk date: 2026-12-08. Per-area reports: [report-auth.md](report-auth.md), [report-cohorts.md](report-cohorts.md), [report-global.md](report-global.md); the solve/solutions findings are merged into this file*. The new-user guide is [onboarding.md](onboarding.md).

Screenshot references (`shots/…`) point to captures that were **not committed**. Some show a real cohort, and real student data must not go into the repo. Re-run the walk to regenerate them.

The main session checked the starred (✔) items against the source. Others are as the agents observed them.

---

## P1: fix first

| # | Issue | Where | Notes |
|---|---|---|---|
| 1 ✔ | **Students can't be renamed after import.** The students table shows names as plain text; the only fix is delete and re-add, which **also deletes that student's preferences**. | `components/StudentTable.tsx:227-228` | The backend already has `PUT /students/{id}` (`backend/app/routers/students.py:265`), so this is a frontend gap. |
| 2 ✔ | **The `.xlsx` export is English-only** for Spanish users: sheet titles "Summary"/"Class list", headers "Class"/"Student"/"Cohort"…, rows "Class A", and filenames like `… - Soft priority-class-list.xlsx`. | `backend/app/services/export.py:31,80-113` | Pass the UI language to the export endpoint, or localise on the client. |
| 3 | **Contrast below WCAG AA**: white on the teal primary button is 4.34:1; teal links on cream are 3.99:1 (AA needs 4.5:1). | `index.css:34` | Affects every primary CTA. Darken the teal a notch. |
| 4 | **Password show/hide can't be reached by keyboard** (`tabIndex={-1}`). | `LoginPage.tsx:96`, `RegisterPage.tsx:193,221`, `ResetPasswordPage.tsx:96,115` | |
| 5 | **Identical duplicate rules save silently**, then show up as a "contradicción" against themselves. | Preferences tab | Reject or merge exact duplicates when saving. |

## P2: inconsistencies and rough edges

**Validation and data entry**
- Duplicate cohort names are accepted (`CohortDashboardPage.tsx` validate()).
- `maxLength={100}` cuts names silently, so the ">100" error never fires (`CohortDashboardPage.tsx:94,207`).
- Cancel on the inline "Añadir alumno" form discards typed text without asking (`AddStudentForm.tsx:133`).
- Modals with unsaved input ignore Escape and clicking outside, with no hint why (`Modal.tsx:13,36,50`).
- Guessed genders lose their "?" marker after import, so you can't later tell guessed from confirmed.

**Copy and terminology (ES)**
- `/reset-password` opened directly says "Este enlace ha caducado" ("This link has expired"), though the user never had a link (`ResetPasswordPage.tsx:31,67-75`).
- A register 422 mixes languages: "Elige una contraseña más segura. (Password should contain at least one digit)". Raw Supabase text is shown (`RegisterPage.tsx:84`).
- "opciones" vs "Listas" for the same thing (`CohortDetailPage.tsx:85`). Delete buttons read "Eliminar" on the dashboard but "Eliminar grupo" on the detail page.
- Gender: the table says "Niño/Niña", balance bars say "H/M", and the legend says "Niños/Niñas".
- "Pulsa" vs "Haz clic" on the gender buttons.
- Lowercase placeholder: "Año: añade el año" (`CohortDetailPage.tsx:234`).
- "Crear cuenta" is the register heading, the submit button and the link from login.

**Layout**
- At 768 px the solutions tab overflows sideways (792 px); the cause is the stat chips at `index.css:1067-1068`.
- At 390 px the student table (465 px) hides the Actions/Delete column with no scroll cue.
- The CSV preview's disabled-reason text is clipped at the dialog edge.

**Discoverability**
- "Descargar .xlsx" and "Abrir página completa" appear only after clicking "Expandir" in the roster modal. The solution detail page has no export button.
- Each solve adds 3 more cards with no grouping by run, so the list grows unbounded.
- Scores are hard to read: all three alternatives can show 100/100 with nothing to tell them apart. The 0 under "Incumplimientos flexibles" is green on two cards and blue on the third.
- Rule deletion: the "¿Eliminar? Sí / No" confirm doesn't name the pair being deleted, and rows are grouped by conflict, not creation order.
- Deep links are lost: login always goes to `/cohorts`, not the page you asked for (`LoginPage.tsx:35`, `ProtectedRoute.tsx:33`).
- The public share page with a bad token has no way back (the logo isn't a link).

## P3: accessibility and hygiene
- No `<main>` landmark on logged-in pages; a skipped heading level on the solutions tab; no current-page indicator in the nav.
- Every HelpTip has the same accessible name, "Más información" (`HelpTip.tsx:55`). Include the topic.
- Delete-account dialog: focus lands on the dialog container, not the password field.
- API down: two `role="alert"` messages with different text (form error plus `ConnectionBanner.tsx:49`).
- Only the login form uses native browser validation (no `noValidate`, `LoginPage.tsx:62`); every other form uses custom validation.
- The login error is linked only to the password field; email isn't marked invalid.
- Every page has the title "kid splitter"; no page sets `document.title`.
- Expected 401s from `/api/auth/me` and `/api/auth/refresh` log as console errors on every load (`lib/api.ts:38-47`).
- The Mercado Pago tip link returns 403 to headless browsers (probably bot protection; check it manually). It also shows on the sign-in page.

## Environment, not app bugs
- ✔ **A stale backend on :8000** (not one of your processes; probably a container) can't reach its database: every query hangs ~21 s, then returns 500. The Vite proxy points at **:8001** (since `f1d44cc`), but `README.md`, `backend/README.md`, `frontend/e2e/README.md` and `E2E_API_URL` in `e2e/support/env.ts:5` still say 8000.
- `backend/app/db.py` sets no connect timeout, so a database outage makes every request hang ~21 s before failing.
- The :8001 `uvicorn --reload` had used ~183 CPU-minutes (~56% when checked). The reload watcher may be spinning.
- ✔ **Discarded:** "raw `alternative` label / Mezcla diversa" on solution cards. You switched from `feature/alternative-arrangement` to `chore/email-templates` mid-walk, and hot reload mixed old and new code. On `55b7a1f` the labels are correct.

## What worked well
Language choice persists and updates `html lang`. The UI uses "tú" throughout. No page-level overflow at 360/390/1280/1920. Icon buttons have accessible names and focus rings are visible. The roster modal traps focus and restores it on close. CSV import is strong: column detection, name-order toggle, "¿quisiste decir?" suggestions, exact-copy detection on re-import. Solving is blocked with a reason and a link while a contradiction exists. The share link copies, shows first names only, and can be revoked. The offline banner and retry states work.

## Not covered
The real confirmation and reset emails, the solve loading state (solves finished too fast to see it), the 429 rate-limit message, and Shift+Tab or dialog focus cycling.

\* The solve/solutions agent's own report wasn't saved as a separate file; its findings are merged above.
