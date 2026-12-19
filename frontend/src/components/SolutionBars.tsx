import HelpTip from './HelpTip';
import { useT } from '../i18n';
import { classColor, classLabel } from '../lib/classes';
import type { Solution, GenderSplit } from '../lib/types';

// gender_split already counts every student per class, so sizes come from it too —
// the size bars and the gender bars can't disagree.
const classSizes = (solution: Solution) => solution.gender_split.map((c) => c.boys + c.girls + c.unknown);

export function ClassSizeBars({ solution }: { solution: Solution }) {
  const t = useT();
  const sizes = classSizes(solution);
  const max = Math.max(...sizes, 1);
  return (
    <section className="bar-section" aria-label={t('Class sizes')}>
      <h4 className="caps-label">{t('Class sizes')}</h4>
      {sizes.map((size, i) => (
        <div key={i} className="hbar-row">
          <span className="hbar-label">{classLabel(i + 1)}</span>
          <div className="hbar-track">
            <div className="hbar-fill" style={{ width: `${(size / max) * 100}%`, background: classColor(i + 1) }} />
          </div>
          <span className="hbar-value">{size}</span>
        </div>
      ))}
    </section>
  );
}

export function GenderBars({ split }: { split: GenderSplit[] }) {
  const t = useT();
  return (
    <section className="bar-section" aria-label={t('Boy / girl balance')}>
      <h4 className="caps-label">{t('Boy / girl balance')}<HelpTip text={t('Only a tie-breaker: it never breaks a preference. Students without a gender are placed freely.')} /></h4>
      {split.map((c) => {
        const total = c.boys + c.girls + c.unknown || 1;
        return (
          <div key={c.class_number} className="hbar-row">
            <span className="hbar-label">{classLabel(c.class_number)}</span>
            <div className="hbar-track segmented" role="img"
              aria-label={c.unknown
                ? t('{boys} boys, {girls} girls, {unknown} unknown', { boys: c.boys, girls: c.girls, unknown: c.unknown })
                : t('{boys} boys, {girls} girls', { boys: c.boys, girls: c.girls })}>
              {c.boys > 0 && <div className="seg boys" style={{ width: `${(c.boys / total) * 100}%` }} />}
              {c.girls > 0 && <div className="seg girls" style={{ width: `${(c.girls / total) * 100}%` }} />}
              {c.unknown > 0 && <div className="seg unknown" style={{ width: `${(c.unknown / total) * 100}%` }} />}
            </div>
            <span className="hbar-value small">
              {c.unknown
                ? t('{boys}B / {girls}G / {unknown}?', { boys: c.boys, girls: c.girls, unknown: c.unknown })
                : t('{boys}B / {girls}G', { boys: c.boys, girls: c.girls })}
            </span>
          </div>
        );
      })}
    </section>
  );
}


export function GenderLegend({ unknown }: { unknown: boolean }) {
  const t = useT();
  return (
    <div className="gender-legend" aria-hidden>
      <span><i className="swatch boys" />{t('Boys')}</span>
      <span><i className="swatch girls" />{t('Girls')}</span>
      {unknown && <span><i className="swatch unknown" />{t('Not set')}</span>}
    </div>
  );
}
