# Cohorts and students: walkthrough report
(Saved by the main session from the agent's final message, because the agent could not write the file. Screenshots are in shots/cohorts/. All [walk] cohorts were deleted.)

## Findings
### High
1. Student names can't be edited after creation (plain text in the table). Fixing one means delete and re-add, which drops that student's preferences. The CSV preview also tells users to "Edit the name in the table" (CsvUpload.tsx:216). 15-students-table.png, 21-delete-confirm-inline.png
### Medium
2. Duplicate cohort names are accepted; validate() has no uniqueness check (CohortDashboardPage.tsx). 07-create-duplicate.png
3. Dirty modals ignore Escape and overlay click, with no hint why (Modal.tsx:13,36,50). 04-create-dirty-escape.png
4. Cancel on the inline "Añadir alumno" form discards typed text silently (AddStudentForm.tsx:133).
5. At 390px the student table is 465px wide; the Actions column is off-screen with no scroll cue. 27-detail-es-mobile.png
6. maxLength={100} truncates names silently, so the >100 validation never fires (CohortDashboardPage.tsx:94,207). 04-create-long-name.png
### Low
7. GET /api/auth/me returns 401 on every /cohorts load, logged as console errors.
8. Every help tip has the same accessible name, "Más información" (HelpTip.tsx:55).
9. The CSV preview's disabled-reason text is clipped at the dialog edge. 11-csv-preview.png
10. Terminology: the delete body says "opciones" but the tab is "Listas" (CohortDetailPage.tsx:85). Delete buttons say "Eliminar" on the dashboard but "Eliminar grupo" on the detail page.
11. Lowercase placeholder "Año: añade el año" (CohortDetailPage.tsx:234).
12. Year bounds 2000/2100 are duplicated (CohortDetailPage.tsx:210 vs CohortDashboardPage.tsx:17-18).
13. (Unverified) The card list looked empty for about 300ms after create.
14. Guessed genders lose their "?" marker after import. 13-csv-gender-toggle.png, 15-students-table.png

## Onboarding steps
1. "Tus grupos" → "Nuevo grupo". 02-create-modal-es-empty.png
2. "Nombre del grupo", optional "Año", "Número de clases" (2–4) → "Crear grupo".
3. "Abrir →" opens the "Alumnos" step. 08-detail-students-empty.png
4. Prepare the CSV: "Descargar plantilla" (nombres,apellidos,genero,etiquetas,preferencias). School exports with a surname-first "Nombre" column also work.
5. "Importar CSV" → preview. 11-csv-preview.png
6. Resolve pairing names: pick the suggestion, "Omitir", or "+ Añadir «X» como alumno nuevo".
7. Check genders marked "?"; click a chip to cycle. 13-csv-gender-toggle.png
8. "Confirmar importación (N alumnos)". 14-after-csv-import.png
9. On re-import, exact copies are pre-unchecked and possible duplicates flagged. 16-reimport-preview.png
10. "+ Añadir alumno" for a single student. 18/19-*.png
11. Click the "Género" cell to set gender. 20-gender-cycle.png
12. Names can't be edited in place, so fix them in the CSV first.
13. "Eliminar" → inline confirm; "Buscar alumnos" for long lists.
14. Optional "Preferencias" → "Listas" to generate class lists.
