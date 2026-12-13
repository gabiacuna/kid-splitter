/**
 * Where to go after signing in. Only same-origin relative paths are allowed ("/x", not "//x"
 * or "https://…"), so a `?next=` link can't send the teacher to another site.
 */
export function safeNext(raw: string | null | undefined, fallback = '/cohorts'): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return fallback;
  return raw;
}

/** `?next=…` suffix for a link, or '' when there is nothing to carry over. */
export function nextQuery(next: string | null | undefined): string {
  const safe = safeNext(next, '');
  return safe ? `?next=${encodeURIComponent(safe)}` : '';
}
