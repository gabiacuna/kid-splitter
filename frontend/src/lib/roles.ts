import type { Role } from './types';
import type { translate } from '../i18n';

type T = typeof translate;

/** Display name for a role (pass `t` from useT()). */
export function roleName(role: Role, t: T): string {
  if (role === 'owner') return t('Owner');
  if (role === 'editor') return t('Editor');
  if (role === 'commenter') return t('Commenter');
  return t('Viewer');
}

/** One-line explanation of what a grantable role can do. */
export function roleHelp(role: Role, t: T): string {
  if (role === 'editor') return t('Can edit students and preferences and generate class lists.');
  if (role === 'owner') return t('Can do everything, including managing members and sharing.');
  if (role === 'commenter') return t('Can see everything and leave comments and suggestions, but not change it.');
  return t('Can see everything but not change it.');
}

/** Whether a role may change students, rules and class lists. */
export const canEditRole = (role: Role) => role === 'owner' || role === 'editor';
/** Whether a role may leave comments, replies and suggestions (everyone but viewers). */
export const canCommentRole = (role: Role) => role !== 'viewer';
