/*
 * People in a cohort: the name they go by, their initials and a colour. Shared by the share
 * dialog, the live presence stack, comments and the whiteboard cursors, so one person looks the
 * same everywhere. Colours are the `presence-tone-N` classes in index.css.
 */

export const AVATAR_TONES = 4;
/** Longest display name a teacher can set (also enforced by the API). */
export const DISPLAY_NAME_MAX = 40;

/** Anything that identifies a person: the API's `display_name` (may be null) and their email. */
export interface PersonLike {
  display_name?: string | null;
  email: string;
}

/**
 * What we call someone: their display name, else the email's local part, capitalised
 * (ana.torres@x.cl → "Ana.torres"). Never the full email in a name tag.
 */
export function displayName(person: PersonLike): string {
  const name = person.display_name?.trim();
  if (name) return name;
  const local = person.email.split('@')[0] ?? '';
  return local ? local.charAt(0).toUpperCase() + local.slice(1) : person.email;
}

/**
 * Initials: the first letter of up to the first two words of the display name ("Ana Torres" → AT,
 * "Ana" → A). Without a display name, from the email's local part: ana.torres → AT, maria → MA.
 */
export function initials(person: PersonLike): string {
  const name = person.display_name?.trim();
  if (name) {
    const words = name.split(/\s+/).filter(Boolean).slice(0, 2);
    return words.map((w) => [...w][0] ?? '').join('').toUpperCase() || '?';
  }
  const local = person.email.split('@')[0] ?? '';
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

/** Plain text only: no control characters (tabs, line breaks). Returns an error key, or null when valid. */
export function checkDisplayName(raw: string): 'empty' | 'long' | 'chars' | null {
  const name = raw.trim();
  if (!name) return 'empty';
  const hasControl = [...name].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
  if (hasControl) return 'chars';
  if ([...name].length > DISPLAY_NAME_MAX) return 'long';
  return null;
}
