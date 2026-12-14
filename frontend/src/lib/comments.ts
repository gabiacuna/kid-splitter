import type { BinaryConstraint, CohortMember, CommentPerson, CommentSuggestion, UnaryConstraint } from './types';
import type { translate } from '../i18n';
import { httpStatus, isNetworkError } from './errors';
import { displayName } from './avatars';

type T = typeof translate;

export const COMMENT_MAX_LENGTH = 2000;

/** Key of a comment target in the summary's `by_target` map: "binary:<id>". */
export const targetKey = (type: string, id: string) => `${type}:${id}`;

export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A mention is "@" + the person's display name. The name must end at a word boundary, so "@Ana"
 * doesn't count inside "@Anabel". Names can contain spaces ("@María José").
 */
export function hasMention(body: string, name: string): boolean {
  return new RegExp(`@${escapeRegExp(name)}(?![\\p{L}\\p{N}_-])`, 'u').test(body);
}

/** "Tú" for me, the display name for anyone else, "Alguien" if the author's account is gone. */
export function authorName(author: CommentPerson | null, meId: string | undefined, t: T): string {
  if (!author) return t('A former member');
  if (author.teacher_id === meId) return t('You');
  return displayName(author);
}

/** A rule's current values, as the suggestion box needs them to show "from → to". */
export interface CurrentRule {
  type?: BinaryConstraint['type'];
  is_hard?: boolean;
  weight?: number;
  parameter?: number | null;
}

export function currentRule(
  id: string | null | undefined,
  binary: BinaryConstraint[] | undefined,
  unary: UnaryConstraint[] | undefined,
): CurrentRule | null {
  if (!id) return null;
  const b = binary?.find((x) => x.id === id);
  if (b) return { type: b.type, is_hard: b.is_hard, weight: b.weight };
  const u = unary?.find((x) => x.id === id);
  if (u) return { is_hard: u.is_hard, weight: u.weight, parameter: u.parameter ?? null };
  return null;
}

/** "Obligatoria → Preferencia, peso 3". `current` (when known) gives the "from" side of each change. */
export function describeSuggestion(s: CommentSuggestion, current: CurrentRule | null, t: T): string {
  const change = (from: string | undefined, to: string) => (from === undefined ? to : `${from} → ${to}`);
  const typeLabel = (v: string) => (v === 'together' ? t('Together') : t('Separate'));
  const hardLabel = (v: boolean) => (v ? t('Hard') : t('Soft'));
  const parts: string[] = [];
  const fromType = current && current.type !== undefined ? typeLabel(current.type) : undefined;
  const fromHard = current && current.is_hard !== undefined ? hardLabel(current.is_hard) : undefined;
  if (s.type !== undefined) parts.push(change(fromType, typeLabel(s.type)));
  if (s.is_hard !== undefined) parts.push(change(fromHard, hardLabel(s.is_hard)));
  if (s.weight !== undefined) parts.push(t('weight {n}', { n: s.weight }));
  if (s.parameter != null) parts.push(t('at most {n}', { n: s.parameter }));
  return parts.join(', ');
}

/** The fields of `draft` that differ from `current`: what a suggestion has to carry. */
export function diffSuggestion(draft: CommentSuggestion, current: CurrentRule | null): CommentSuggestion {
  const out: CommentSuggestion = {};
  if (draft.type !== undefined && draft.type !== current?.type) out.type = draft.type;
  if (draft.is_hard !== undefined && draft.is_hard !== current?.is_hard) out.is_hard = draft.is_hard;
  if (draft.weight !== undefined && draft.weight !== current?.weight) out.weight = draft.weight;
  if (draft.parameter !== undefined && draft.parameter !== current?.parameter) out.parameter = draft.parameter;
  return out;
}

/** Mentions in `body` whose "@Name" is typed in it, as the ids the server expects. */
export function mentionIdsIn(body: string, members: CohortMember[]): string[] {
  return members.filter((m) => hasMention(body, displayName(m))).map((m) => m.teacher_id);
}

/** One plain sentence for a failed comment action. */
export function commentErrorMessage(err: unknown, t: T, fallback: string): string {
  if (isNetworkError(err)) return t('We can’t reach the server. Check your connection.');
  switch (httpStatus(err)) {
    case 403: return t('You don’t have permission to do this.');
    case 404: return t('This is no longer there. Reload the page.');
    case 409: return t('This suggestion was already applied or dismissed.');
    case 410: return t('The rule this suggestion is about was deleted.');
    case 429: return t('Too many attempts. Wait a few minutes and try again.');
    default: return t(fallback);
  }
}
