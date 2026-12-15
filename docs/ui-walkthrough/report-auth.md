# Login and public pages: walkthrough report
(Saved by the main session from the agent's final message, because the agent could not write the file. Screenshot paths are relative to this folder. Register, forgot and reset API calls were mocked.)

## Findings
1. [med] Password reveal button not keyboard reachable: `tabIndex={-1}` at LoginPage.tsx:96, RegisterPage.tsx:193,221, ResetPasswordPage.tsx:96,115. shots/auth/focus-login-desk.png
2. [med] /reset-password with no token says "Este enlace ha caducado" ("This link has expired"), but the user never had a link. ResetPasswordPage.tsx:31, :67-75. shots/auth/reset-directNoToken-desk.png
3. [med] Register 422 mixes languages: "Elige una contraseña más segura. (Password should contain at least one digit)". Raw Supabase text is shown. RegisterPage.tsx:84. shots/auth/register-422-desk.png (mocked)
4. [low] Only login uses native browser validation ("Please fill out this field."). The form lacks noValidate (LoginPage.tsx:62); the other forms have it. shots/auth/login-empty-submit-desk.png
5. [low] Login network failure shows two role="alert" messages with different text: LoginPage.tsx:39 and ConnectionBanner.tsx:49. shots/auth/login-network-desk.png
6. [low] Every page has the title "kid splitter" (index.html:8). No page sets document.title.
7. [low] Deep links lose their destination: login always goes to /cohorts (LoginPage.tsx:35, ProtectedRoute.tsx:33, App.tsx:57).
8. [low] Expected 401s on /api/auth/me and /refresh log as console errors on logged-out pages (lib/api.ts:38-47).
9. [low] The login error is tied only to the password field; the email field is not marked invalid (LoginPage.tsx:88-89,101).
10. [low] "Crear cuenta" is the register heading, the submit button and the link from login. The text is ambiguous.
11. [info] The tip-jar footer link shows on every auth page, including sign-in (Footer.tsx, lib/support.ts:5).
12. [info] The share page with a bad token has no way back: the logo is not a link. shots/auth/share-bad-es-desk.png

Checks that passed: language persists in localStorage and updates html lang; no 390px overflow; loading and disabled states on sign-in; 401/403/429/network messages; resend has a 60 s cooldown; client-side validation on register, forgot and reset; the token is stripped from the URL; logged-in /nope and / go to /cohorts.

## Onboarding steps
1. Open the app → "Bienvenido de nuevo" (sign-in). Spanish is the default. shots/auth/login-es-desk.png
2. Switch ES/EN in the top right; the choice is remembered. shots/auth/login-en-desk.png
3. "Crear cuenta" → fill in Nombre del colegio, Correo electrónico, Contraseña (8+ characters), Confirmar contraseña. shots/auth/register-es-desk.png
4. "Revisa tu correo": click the confirmation link, and check spam. Resend unlocks after 60 s. shots/auth/register-check-email-desk.png
5. Sign in. "Primero confirma tu correo" means step 4 isn't done. shots/auth/login-403-desk.png
6. "¿Olvidaste tu contraseña?" → email → "Enviar enlace". shots/auth/forgot-sent-desk.png
7. From the email link, set the new password twice → "Actualizar contraseña". If the link expired, use "Envíame un enlace nuevo". shots/auth/reset-success-desk.png
8. Share links open without an account; an invalid one shows "Este enlace ya no está disponible." shots/auth/share-bad-es-desk.png
9. Everything works at phone width. shots/auth/login-es-mob.png
