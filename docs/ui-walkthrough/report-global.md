# Global QA walkthrough: profile, nav/footer, a11y, responsive, i18n, offline

Scope: logged-in pages (/cohorts, cohort detail tabs, a solution detail page, /profile). Tooling: Playwright scripts (not kept). axe-core is not installed in the frontend, so all a11y checks are manual (DOM and computed-style audit, a 40-45 stop Tab walk per page, and a WCAG contrast calculation). The API is reached through the Vite proxy (http://localhost:5173/api), which forwards to :8001.

Nothing was created, edited, deleted or solved. Profile checks stayed client-side: the school form was never submitted, the password form was only tested with inputs that fail client validation before any request, and the delete dialog was only opened and cancelled. The network log for the profile run shows no POST/PUT/DELETE requests.

## Findings

### Accessibility: contrast (WCAG AA)
- **med** | cohorts, cohort-solutions, profile | White text on the teal primary button is 4.34:1, below 4.5:1 for 13.5px text. Affects "Nuevo grupo", "Número de clases", "Guardar". Repro: open /cohorts, run the contrast audit. Evidence: shots/global/cohorts-es-1280.png. Source: frontend/src/index.css:34 (`--teal: oklch(56% 0.11 188)`).
- **med** | cohort-students, cohort-constraints, solution-detail | Teal text on the cream background is 3.99:1 at 12.5-14px. Affects "Descargar plantilla", "+ Añadir preferencia", "← Volver a las listas de clase". Evidence: shots/global/cohort-constraints-es-1280.png. Source: index.css:34.
- **low** | cohorts, cohort-solutions | Tag "Borrador" (oklch(55% 0.1 270) on light blue) is 3.95:1 at 12px. "Incumplimientos flexibles" is 3.95:1 at 12.5px. Source: index.css, status chip styles.
- **low** | cohorts | Muted hint text "Añade a los alumnos y genera tus primeras listas" is 4.45:1 at 12.5px, just under AA.

### Responsive
- **med** | cohort-solutions, 768px | Horizontal overflow: scrollWidth 792 vs innerWidth 768. The culprit is the "Incumplimientos obligatorios" stat chip, right edge at 792px. Repro: /cohorts/:id?tab=solutions at 768x1024. Evidence: shots/global/cohort-solutions-es-tablet-768.png. Source: frontend/src/index.css:1067-1068 (.stat-chips / .stat-chip, flex:1 with no min-width or wrap control).
- No overflow at 360, 1280 or 1920 on any audited page. No unnamed buttons, no unlabelled inputs, no images without alt.

### Navigation / header / footer
- **low** | all logged-in pages | The nav has no current-page indicator. The profile gear (`.nav-icon-btn`) has no aria-current and no background change on /profile. Source: frontend/src/components/Nav.tsx:30-37. Evidence: shots/global/profile-es-1280.png.
- **med** | all pages | The footer tip-jar link (https://link.mercadopago.cl/kidsplitter, "Déjame una propina") returns HTTP 403 to both curl and headless Chromium. This could be bot protection rather than a broken link; it was not verified in a normal browser. Source: frontend/src/lib/support.ts. The footer is the only external link in the app.
- **low** | profile (account with blank school) | The nav school name is an empty span when school_name is blank, so the header shows only the logo and controls. Source: Nav.tsx:28.
- **low** | all pages | The logo "kid splitter" is hardcoded English in both languages (Nav.tsx:24). This is probably intentional branding, so noted only. The Material icon ligature text ("groups_3") is in the DOM; if the icon font fails to load it would show as literal text. The icon is aria-hidden, so screen readers ignore it.

### Landmarks and headings
- **low** | cohorts, cohort-students, cohort-solutions, profile, solution-detail | No <main> landmark on logged-in pages; the audit reports main=false. Only auth and public-share pages use <main>. Source: App.tsx:44-58 (the `.app-body` wrapper has no main).
- **low** | cohort-solutions | Heading order skips a level: h1 "prueba" is followed by h3 "Generar listas de clase" with no h2. Source: frontend/src/pages/SolutionsTab.tsx.

### Accessibility: dialogs and names
- **low** | profile, delete modal | Focus on open lands on the dialog container (DIV), not on the password input that has autoFocus. Modal.tsx's effect may be stealing focus, or the autoFocus does not fire. Repro: click "Eliminar mi cuenta". The label and close behaviour are correct: Escape closes it when not dirty, Cancel closes it, and focus returns to the trigger. The delete button stays disabled until a password is typed. Source: frontend/src/components/Modal.tsx:38-47 and ProfilePage.tsx:265.
- **low** | cohort-students | Gender buttons use two different instructions for the same action: the aria-label says "Pulsa para cambiarlo" and the title says "Haz clic para cambiar". Both are in es/Students.ts. Pick one. Evidence: button list dumped from /cohorts/:id?tab=students.
- **low** | cohort-students, cohort-solutions | Many buttons share the same accessible name "Más información" (HelpTip default label), so screen-reader users hear a list of identical names. Source: frontend/src/components/HelpTip.tsx:55 (default aria-label). Fix: include context in the label.

### Offline / API down
- **ok** | /cohorts, /cohorts/:id, /profile | With every /api request aborted, ConnectionBanner shows "No podemos conectar con el servidor..." and each page shows an ErrorState with "Reintentar". No page errors. Evidence: shots/global/offline-cohorts-es-1280.png, shots/global/offline-cohort-es-1280.png, shots/global/offline-profile-es-1280.png.
- **low** | same pages | The banner and the inline error state show the same message in two stacked alerts (role="alert" twice). Source: ConnectionBanner.tsx:49 and ErrorState.

### i18n
- **ok** | es/en | Keys: 540 literal t()/translate() keys in src, all present in es/* except one false positive ("…" in HelpTip.tsx:14, a doc comment). The English mode dumps show no untranslated Spanish outside student names. The Spanish mode dumps show no English words. Files: text-es-*.txt, text-en-*.txt.
- **ok** | es | Formality is consistently tú ("Crea", "Revisa", "Haz clic"). Terminology is consistent: cohort = "grupo", student = "alumno", class = "clase", solution = "listas de clase". Dates use es-ES format ("Generado el 8 dic, 17:27").
- **low** | es dictionaries | Duplicate keys across es/*.ts files, such as "Cancel", "Delete" and "Student" repeated 3-7 times. The values agree, so no visible bug, but the maintenance risk is real. Key-scan orphans (e.g., "{n} cohorts", "together") are dynamic usages through variables, so they are not dead keys.

### Profile (verified safe)
- **ok** | /profile | School form: Save is disabled until the name changes (no submit). Email is read-only and disabled. Password validation: "Password must be at least 8 characters" and "Passwords do not match" fire client-side with no request. Delete dialog: opens, shows counts from /account/summary (4 cohorts, 38 students, 6 saved options, 0 share links), Delete is disabled until a password is entered, Escape and Cancel both close it.
- **ok** | es | Copy and terms match across the profile page and the delete dialog. Evidence: shots/global/profile-es-1280.png, shots/global/profile-es-delete-modal.png.

### Keyboard
- **ok** | all pages | Tab walks of 40-45 stops on each page show a visible focus ring on every stop (outline or box-shadow). No keyboard trap was seen in these walks; I did not test Shift+Tab or dialog focus cycling.

## Onboarding steps

1. Sign in, then land on your cohort list (Tus grupos). The app opens here and the nav logo "kid splitter" always returns you here. See shots/global/cohorts-es-1280.png.
2. Switch language with the ES / EN pair in the top bar. Your choice is remembered in this browser. Sign-in and share pages have the same toggle. See shots/global/cohorts-es-1280.png.
3. Open your profile with the gear icon (Tu perfil) in the top bar. There you set your school name, change your password, or delete your account. See shots/global/profile-es-1280.png.
4. Use the school name field to set how your school appears in the header. Save only enables after you change it. See shots/global/profile-es-1280.png.
5. The delete account section is at the bottom. It opens a dialog that lists what will be removed and offers a .xlsx download first. Cancel closes it without changes. See shots/global/profile-es-delete-modal.png.
6. If the connection drops, a banner appears at the top and the page keeps what is on screen. Retry buttons appear where data failed to load. See shots/global/offline-cohorts-es-1280.png.
7. Open a cohort. It has three steps: Alumnos (add students), Preferencias (together and apart rules), and Listas (generate class lists). Each step shows a green check when done. See shots/global/cohort-students-es-1280.png.
8. In Alumnos, add students one by one (Añadir alumno) or import a CSV (Importar CSV). Use the help "i" buttons for the CSV format. See shots/global/cohort-students-es-1280.png.
9. In Preferencias, add rules that place two students together or apart. Those rules feed the solver. See shots/global/cohort-constraints-es-1280.png.
10. In Listas, set the number of classes and the target size, then generate class lists (Generar listas de clase). Each run produces several named options. See shots/global/cohort-solutions-es-1280.png.
11. Open a saved option (Ver listas de clase) to see classes and the preference map. Use the full-page link for sharing. See shots/global/solution-detail-es-1280.png.
12. Share a solution using its share link from the full page, or export it as a spreadsheet. The delete dialog counts active share links (0 for this account).

## Not done / limits
- axe-core is not installed in frontend/node_modules, so no rule-level axe results. All a11y findings are manual.
- Contrast was measured on a sample of text nodes per page, not every element.
- The footer 403 was not confirmed in a normal browser.
- Keyboard Shift+Tab and focus cycling in dialogs were not exhaustively tested.
- Ladder of screenshots: shots/global/*-es-{mobile-360,tablet-768,laptop-1280,desktop-1920}.png for cohorts, cohort tabs, solution-detail and profile.
