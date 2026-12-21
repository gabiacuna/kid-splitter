import { useMemo, useState, type CSSProperties } from 'react';
import { classColor, classLabel } from '../lib/classes';
import { groupByClass, pairStrokeWidth, type PreferencePair } from '../lib/roster';
import { layoutMap, MAP_H, MAP_W } from '../lib/preferenceMap';
import { useFullscreen } from '../hooks/useFullscreen';
import { CollapseIcon, ExpandIcon, SheetIcon } from './Icons';
import { useT } from '../i18n';
import { downloadFile } from '../lib/download';

/* The solution page's preference map (students as dots per class, preferences as lines) and its .xlsx export. */

const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase()).join('');

const PAIR_TYPES = ['together', 'separate'] as const;
type PairType = typeof PAIR_TYPES[number];

export function PreferenceMap({ classes, pairs, names }: {
  classes: ReturnType<typeof groupByClass>;
  pairs: PreferencePair[];
  names: Map<string, string>;
}) {
  const t = useT();
  const layout = useMemo(
    () => layoutMap(classes.map((c) => ({ classNumber: c.classNumber, ids: c.members.map((m) => m.studentId) }))),
    [classes],
  );
  const [shown, setShown] = useState<Record<PairType, boolean>>({ together: true, separate: true });
  const [hovered, setHovered] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const focus = hovered ?? pinned;
  const { ref: wrapRef, full, toggleFull } = useFullscreen();

  const pos = new Map(layout.nodes.map((n) => [n.id, n]));
  const size = layout.nodeRadius * 2;
  const visible = pairs.filter((p) => shown[p.type]);
  const counts = { together: pairs.filter((p) => p.type === 'together').length, separate: pairs.filter((p) => p.type === 'separate').length };
  const focusPairs = focus ? visible.filter((p) => p.a === focus || p.b === focus) : [];
  const related = new Set(focusPairs.flatMap((p) => [p.a, p.b]));
  const countLabel = (type: PairType, n: number) => type === 'together'
    ? (n === 1 ? t('{n} together preference', { n }) : t('{n} together preferences', { n }))
    : (n === 1 ? t('{n} separate preference', { n }) : t('{n} separate preferences', { n }));

  return (
    <div ref={wrapRef} className={`pref-map-wrap${full ? ' is-fullscreen' : ''}`}
      style={{ '--map-ratio': MAP_W / MAP_H } as CSSProperties}>
      <button type="button" className="pill-btn pref-fullscreen" aria-pressed={full} onClick={toggleFull}>
        {full ? <CollapseIcon /> : <ExpandIcon />}{full ? t('Exit full screen') : t('Full screen')}
      </button>
      <div className={`pref-map${focus ? ' has-focus' : ''}`} role="img"
        aria-label={t('Preference map: {students} in {classes}, {prefs} drawn as lines. The class table lists the same assignments.', {
          students: layout.nodes.length === 1 ? t('{n} student', { n: layout.nodes.length }) : t('{n} students', { n: layout.nodes.length }),
          classes: classes.length === 1 ? t('{n} class', { n: classes.length }) : t('{n} classes', { n: classes.length }),
          prefs: `${countLabel('together', counts.together)}, ${countLabel('separate', counts.separate)}`,
        })}>
        <svg viewBox={`0 0 ${MAP_W} ${MAP_H}`} aria-hidden onMouseLeave={() => setHovered(null)}>
          {layout.clusters.map((c) => (
            <circle key={c.classNumber} cx={c.x} cy={c.y} r={c.radius + 6} fill={classColor(c.classNumber)} opacity={0.08}
              onClick={() => setPinned(null)} />
          ))}
          {visible.map((pair) => {
            const p = pos.get(pair.a), q = pos.get(pair.b);
            if (!p || !q) return null;
            const active = !focus || pair.a === focus || pair.b === focus;
            return (
              <line key={`${pair.type}-${pair.a}-${pair.b}`} x1={p.x} y1={p.y} x2={q.x} y2={q.y}
                style={{ '--w': pairStrokeWidth(pair) } as CSSProperties}
                className={`pref-line ${pair.type}${pair.met ? '' : ' unmet'}${active ? (focus ? ' active' : '') : ' dimmed'}`} />
            );
          })}
          {layout.nodes.map((n) => (
            <circle key={n.id} cx={n.x} cy={n.y} r={layout.nodeRadius} fill={classColor(n.classNumber)}
              className={`pref-node${focus && !related.has(n.id) && n.id !== focus ? ' dimmed' : ''}${n.id === focus ? ' focused' : ''}`}
              onMouseEnter={() => setHovered(n.id)}
              onClick={() => setPinned((cur) => (cur === n.id ? null : n.id))}>
              <title>{names.get(n.id)}</title>
            </circle>
          ))}
        </svg>
        {/* HTML overlay, not SVG <text>: per the design handoff. */}
        {layout.nodes.map((n) => (
          <div key={n.id} className={`pref-initials${focus && !related.has(n.id) && n.id !== focus ? ' dimmed' : ''}`}
            style={{ left: `${(n.x / MAP_W) * 100}%`, top: `${(n.y / MAP_H) * 100}%`, width: size, fontSize: size < 20 ? 7 : size < 26 ? 8.5 : 10 }}>
            {initials(names.get(n.id) ?? '')}
          </div>
        ))}
      </div>
      <p className="pref-focus" aria-live="polite">
        {focus ? (
          <>
            <strong>{names.get(focus)}</strong>
            {focusPairs.length === 0 ? ` — ${t('no preferences shown')}` : focusPairs.map((p) => {
              const other = p.a === focus ? p.b : p.a;
              return (
                <span key={`${p.type}-${other}`} className={`pref-focus-item ${p.type}`}>
                  {p.type === 'together' ? t('together with {name}', { name: names.get(other) ?? '' }) : t('apart from {name}', { name: names.get(other) ?? '' })}
                  {' '}<span className="pref-focus-weight">({p.hard ? t('required') : t('weight {w}', { w: Math.round(p.weight * 10) / 10 })})</span>
                  {' '}{p.met ? '✓' : `✗ ${t('(not met)')}`}
                </span>
              );
            })}
          </>
        ) : t('Hover or tap a student to see their preferences.')}
      </p>
      <div className="pref-legend">
        {classes.map((c) => (
          <span key={c.classNumber}><i style={{ background: classColor(c.classNumber) }} />{classLabel(c.classNumber)}</span>
        ))}
        {PAIR_TYPES.map((type) => (
          <button key={type} type="button" className={`pref-toggle ${type}`} aria-pressed={shown[type]}
            onClick={() => setShown((s) => ({ ...s, [type]: !s[type] }))}>
            <svg width="22" height="8" aria-hidden><line x1="1" y1="4" x2="21" y2="4" className={`pref-line ${type}`} /></svg>
            {type === 'together' ? t('Together ({n})', { n: counts.together }) : t('Apart ({n})', { n: counts.separate })}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ExportButton({ solutionId }: { solutionId: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function download() {
    setBusy(true); setFailed(false);
    try {
      await downloadFile(`/solutions/${solutionId}/export.xlsx`, t('class-list.xlsx'));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="export-wrap">
      {failed && <span className="export-error" role="alert">{t('Download failed — try again')}</span>}
      <button type="button" className="btn btn-secondary" onClick={download} disabled={busy}>
        <SheetIcon />{busy ? t('Preparing…') : t('Download .xlsx')}
      </button>
    </div>
  );
}
