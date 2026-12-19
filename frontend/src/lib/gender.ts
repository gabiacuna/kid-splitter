import type { Gender, GenderSplit } from './types';
import { translate } from '../i18n';

export const GENDER_LABEL: Record<'boy' | 'girl', string> = { boy: 'Boy', girl: 'Girl' };

/** Label for a gender value; `unknown` is how null is shown in that context. */
export const genderLabel = (g: Gender | undefined, unknown = '—') => (g ? translate(GENDER_LABEL[g]) : unknown);

/** Click-to-cycle order: unknown → Boy → Girl → unknown. */
export const nextGender = (g: Gender | undefined): Gender => (g === null || g === undefined ? 'boy' : g === 'boy' ? 'girl' : null);

/** Boys / girls / not-set totals across all classes; `showGender` is false when no student has a gender. */
export function genderTotals(split: GenderSplit[]) {
  const totals = split.reduce(
    (acc, c) => ({ boys: acc.boys + c.boys, girls: acc.girls + c.girls, unknown: acc.unknown + c.unknown }),
    { boys: 0, girls: 0, unknown: 0 },
  );
  return { ...totals, showGender: totals.boys + totals.girls > 0 };
}
