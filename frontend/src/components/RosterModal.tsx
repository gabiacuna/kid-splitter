import { useMemo, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import api from '../lib/api';
import type { BinaryConstraint, Solution, Student, UnaryConstraint } from '../lib/types';
import { classColor, classColorStyle, classLabel } from '../lib/classes';
import { variantName } from '../lib/solutions';
import { groupByClass, pairStrokeWidth, preferencePairs, type PreferencePair } from '../lib/roster';
import { layoutMap, MAP_H, MAP_W } from '../lib/preferenceMap';
import { useFullscreen } from '../hooks/useFullscreen';
import { CollapseIcon, ExpandIcon, SheetIcon } from './Icons';
import { useT } from '../i18n';
import { downloadFile } from '../lib/download';
import Modal from './Modal';
import HelpTip from './HelpTip';
import ErrorState from './ErrorState';
import { loadErrorMessage } from '../lib/errors';

const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase()).join('');

const PAIR_TYPES = ['together', 'separate'] as const;
type PairType = typeof PAIR_TYPES[number];

function PreferenceMap({ classes, pairs, names }: {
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
                  {' '}<span className="pref-focus-weight">({p.hard ? t('hard') : t('weight {w}', { w: Math.round(p.weight * 10) / 10 })})</span>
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

function ExportButton({ solutionId }: { solutionId: string }) {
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
      <button type="button" className="export-btn" onClick={download} disabled={busy}>
        <SheetIcon />{busy ? t('Preparing…') : t('Download .xlsx')}
      </button>
    </div>
  );
}

export default function RosterModal({ solution, onClose, canExport }: { solution: Solution; onClose: () => void; canExport: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const t = useT();
  const titleId = `roster-title-${solution.id}`;
  const cohortId = solution.cohort_id;

  const { data: students, isLoading: loadingStudents, isError: studentsFailed, error: studentsError, refetch: refetchStudents, isRefetching: refetchingStudents } = useQuery<Student[]>({
    queryKey: ['students', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/students`).then((r) => r.data),
  });
  const { data: constraints, isError: constraintsFailed, error: constraintsError, refetch: refetchConstraints, isRefetching: refetchingConstraints } = useQuery<{ binary: BinaryConstraint[]; unary: UnaryConstraint[] }>({
    queryKey: ['constraints', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/constraints`).then((r) => r.data),
    enabled: expanded, // only the preference map needs these
  });

  const classes = useMemo(() => groupByClass(solution.class_assignments, students ?? []), [solution, students]);
  const names = useMemo(() => new Map(classes.flatMap((c) => c.members.map((m) => [m.studentId, m.name] as const))), [classes]);
  const pairs = useMemo(() => preferencePairs(constraints?.binary ?? [], solution.class_assignments), [constraints, solution]);

  return (
    <Modal labelledBy={titleId} onClose={onClose} className={`roster-modal${expanded ? ' expanded' : ''}`} overlayClassName="roster-overlay">
        <div className="roster-modal-header">
          <h2 id={titleId} className="roster-modal-title">{t('{name} — class lists', { name: variantName(solution.label) })}</h2>
          <button type="button" className="pill-btn" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? <CollapseIcon /> : <ExpandIcon />}{expanded ? t('Collapse') : t('Expand')}
          </button>
          <button type="button" className="roster-close" aria-label={t('Close')} onClick={onClose}><span aria-hidden>✕</span></button>
        </div>

        {studentsFailed ? (
          <ErrorState message={loadErrorMessage(studentsError, 'We couldn’t load the students.')} onRetry={() => refetchStudents()} retrying={refetchingStudents} />
        ) : loadingStudents ? <div className="spinner" /> : !expanded ? (
          <div className="roster-compact">
            {classes.map((c) => (
              <section key={c.classNumber} className="roster-block" aria-label={classLabel(c.classNumber)}>
                <h3 className="roster-block-head"><span>{classLabel(c.classNumber)}</span><span>{c.members.length === 1 ? t('{n} student', { n: c.members.length }) : t('{n} students', { n: c.members.length })}</span></h3>
                <ul className="chip-list">
                  {c.members.map((m) => <li key={m.studentId} className="name-chip">{m.name}</li>)}
                </ul>
              </section>
            ))}
          </div>
        ) : (
          <div className="roster-expanded">
            <section className="roster-col">
              <div className="roster-col-head">
                <h3 className="caps-label">{t('Class roster')}</h3>
                {canExport && <ExportButton solutionId={solution.id} />}
              </div>
              <div className="roster-table" role="table" aria-label={t('Class roster')}>
                <div className="roster-table-head" role="row">
                  <span role="columnheader">{t('Class')}</span><span role="columnheader">{t('Student')}</span>
                </div>
                {classes.flatMap((c) => c.members.map((m) => (
                  <div key={m.studentId} className="roster-table-row" role="row">
                    <span role="cell" className="roster-table-class" style={classColorStyle(c.classNumber)}>{classLabel(c.classNumber)}</span>
                    <span role="cell">{m.name}</span>
                  </div>
                )))}
              </div>
            </section>
            <section className="roster-col">
              <div className="roster-col-head">
                <h3 className="caps-label">
                  {t('Preference map')}
                  <HelpTip text={t('Green lines join “together” pairs, red dashed lines “separate” ones. Thicker lines are stronger preferences; the thickest are hard rules. Faded lines are preferences this solution couldn’t meet. Hover or tap a student to highlight theirs.')} />
                </h3>
              </div>
              {constraintsFailed && (
                <ErrorState compact message={loadErrorMessage(constraintsError, 'We couldn’t load the preferences, so no lines are drawn.')} onRetry={() => refetchConstraints()} retrying={refetchingConstraints} />
              )}
              <PreferenceMap classes={classes} pairs={pairs} names={names} />
            </section>
            <p className="roster-fullpage">
              <Link to={`/solutions/${solution.id}`}>{t('Open full page — sharing and permalink')}</Link>
            </p>
          </div>
        )}
    </Modal>
  );
}
