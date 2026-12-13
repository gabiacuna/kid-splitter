/*
 * Avatars for people in a cohort: initials and a colour from the email. Shared by the share
 * dialog, the live presence stack and the whiteboard cursors, so one person looks the same
 * everywhere. Colours are the `presence-tone-N` classes in index.css.
 */

export const AVATAR_TONES = 4;

/** Initials from the email's local part: ana.torres → AT, maria → MA. */
export function initials(email: string): string {
  const local = email.split('@')[0] ?? '';
  const parts = local.split(/[._-]+/).filter(Boolean);
  const [first = '', second = ''] = parts;
  const letters = parts.length >= 2 ? first.charAt(0) + second.charAt(0) : local.slice(0, 2);
  return letters.toUpperCase() || '?';
}

/** Same email always gets the same tone (1–4). */
export function avatarTone(email: string): number {
  let hash = 0;
  for (const ch of email) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return (hash % AVATAR_TONES) + 1;
}
