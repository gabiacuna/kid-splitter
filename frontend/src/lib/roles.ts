import type { Role } from './types';
import type { translate } from '../i18n';

type T = typeof translate;

/** Display name for a role (pass `t` from useT()). */
export function roleName(role: Role, t: T): string {
  if (role === 'owner') return t('Owner');
  if (role === 'editor') return t('Editor');
  return t('Viewer');
}

/** One-line explanation of what a grantable role can do. */
export function roleHelp(role: Role, t: T): string {
  if (role === 'editor') return t('Can edit students and rules and generate class lists.');
  if (role === 'owner') return t('Can do everything, including managing members and sharing.');
  return t('Can see everything but not change it.');
}
