# Getting started with Kid Splitter

Kid Splitter helps you split a year group into classes. You load your students and tell it who should or shouldn't be together. It then suggests a few class arrangements you can compare, download and share.

**The flow in one line:** Group (Grupo) → Students (Alumnos) → Preferences (Preferencias) → Class lists (Listas) → Download / Share

Labels in quotes are what you'll see on screen. The app opens in Spanish; switch with **ES / EN** in the top-right corner, and your choice is remembered.

---

## 1. Create your account
1. Open the app and click **"Crear cuenta"** under the sign-in form.
2. Fill in **Nombre del colegio**, **Correo electrónico**, **Contraseña** (at least 8 characters, including a number) and **Confirmar contraseña**.
3. You'll see **"Revisa tu correo"**. Open the confirmation email and click the link. If it doesn't arrive, check spam; **"Reenviar correo de confirmación"** unlocks after 60 seconds.
4. Sign in with your email and password. If you see **"Primero confirma tu correo"**, step 3 isn't done yet.

> Forgot your password? Click **"¿Olvidaste tu contraseña?"** on the sign-in page, enter your email, and follow the link to set a new one.

## 2. Create a group
A *group* (**grupo**) is the set of students you want to split, for example all of next year's 1st grade.
1. On **"Tus grupos"**, click **"Nuevo grupo"**.
2. Enter a **Nombre del grupo**, optionally the **Año**, and the **Número de clases** to split into (2–4).
3. Click **"Crear grupo"**, then **"Abrir →"** on its card.

## 3. Add your students
**Fastest: import a CSV.**
1. Click **"Descargar plantilla"** to get the template. Its columns are `nombres, apellidos, genero, etiquetas, preferencias`. Separate several preferences with `|`, for example `Ana Pérez|Luis Soto`.
   *A school export also works* if it has a name column. A combined **"Nombre"** column is read as surname-first, and you can flip that in the preview.
2. Click **"Importar CSV"** and choose your file.
3. **Review the preview:**
   - Correct any name directly in the preview table. *Do it now: names can't be edited after import.*
   - For each preference name the app couldn't match, choose the suggested student (**"¿quisiste decir?"**), **"Omitir"** it, or **"+ Añadir «X» como alumno nuevo"**. The confirm button stays disabled until every name is decided.
   - Check genders marked **"?"**: these were guessed from first names. Click a chip to cycle Niño → Niña → unknown.
4. Click **"Confirmar importación (N alumnos)"**.

**One at a time:** click **"+ Añadir alumno"**, fill in the name, then click **"Añadir alumno"**.

**Tidy up:** click the **Género** cell to change gender. Add **tags** (etiquetas), such as "apoyo" or "lectura", to group students for later rules. Use **"Buscar alumnos"** in long lists. **"Eliminar"** removes a student and any preferences involving them.

> Re-importing a newer export is safe: exact copies are unticked automatically and likely duplicates are flagged.

## 4. Set preferences (optional)
Open the **Preferencias** tab.
1. Click **"+ Añadir preferencia"**, pick two students, and choose **Juntos** (together) or **Separados** (apart).
2. Tick **"Regla obligatoria"** only if it must *always* hold. Leave it unticked for a wish the app will try to honour.
3. For limits by tag or class size, open **"Avanzado: tamaño de clase y límites por etiqueta"** → **"+ Añadir regla avanzada"**, then choose the rule and an **Etiqueta**.
4. A red banner means some rules contradict each other. Click **"¿Por qué?"** to see which, and delete one. You can't generate classes until contradictions are resolved.

## 5. Generate class lists
1. Open the **Listas** tab.
2. Choose the **Número de clases** or a **Tamaño objetivo de clase**.
3. Click **"Generar listas de clase"**. You'll get a few alternatives, each built a different way:
   - **Prioriza preferencias:** honours your together/apart wishes best.
   - **Otra mezcla:** just as good on preferences, with the students mixed differently.
   - **Tamaños equilibrados:** the most equal class sizes; ignores preferences.
4. The recommended option carries **"✦ MEJOR"**. Each card shows a score out of 100, unmet preferences (**Incumplimientos flexibles**), class sizes and boy/girl balance.

> You can generate a limited number of times per hour, so set your preferences before you generate.

## 6. Review, download and share
1. Click **"Ver listas de clase"** on a card to see who's in each class.
2. Click **"Expandir"** to see the preference map, the **"Descargar .xlsx"** button and **"Abrir página completa"**.
3. **Share with colleagues:** on the full page click **"Compartir"** → **"Generar enlace"** → **"Copiar enlace"**. Anyone with the link sees first names and classes, and doesn't need an account. Turn it off anytime with **"Revocar enlace"**.

## 7. Your account
Click your profile in the header to manage your account. Look for the **ⓘ** icons throughout the app: they explain what each setting does.

---

### Quick troubleshooting
| You see | Do this |
|---|---|
| "Primero confirma tu correo" | Click the link in the confirmation email, or resend it. |
| Confirm import is disabled | Some preference names still need a decision (match, skip or add). |
| A student's name has a typo | Delete them and re-add with the correct name, then re-add their preferences. |
| "Generar" is disabled | There's a contradiction in Preferencias; click "¿Por qué?". |
| A connection banner at the top | The server is unreachable; your data is safe. Retry in a moment. |
