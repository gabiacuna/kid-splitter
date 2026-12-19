import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import api from '../lib/api';
import type { BinaryConstraint, ClassAssignment, Cohort, Solution, Student, UnaryConstraint } from '../lib/types';
import { cohortKey } from '../lib/queryKeys';
import Nav from '../components/Nav';
import BackLink from '../components/BackLink';
import ShareModal from '../components/ShareModal';
import { useToast } from '../components/Toast';
import { classColorStyle, classLabel } from '../lib/classes';
import { variantName } from '../lib/solutions';
import { groupByClass, preferencePairs, studentName } from '../lib/roster';
import { canEditRole } from '../lib/roles';
import { ExportButton, PreferenceMap } from '../components/PreferenceMap';
import { useT } from '../i18n';
import HelpTip from '../components/HelpTip';
import ErrorState from '../components/ErrorState';
import { httpStatus, loadErrorMessage } from '../lib/errors';
import { ClassSizeBars, GenderBars, GenderLegend } from '../components/SolutionBars';
import { genderTotals } from '../lib/gender';

function computeBinarySatisfaction(
  constraint: BinaryConstraint,
  asgn: Map<string, number>,
): { satisfied: boolean; classA: number | null; classB: number | null } {
  const ca = asgn.get(constraint.student_a_id) ?? null;
  const cb = asgn.get(constraint.student_b_id) ?? null;
  if (ca === null || cb === null) return { satisfied: false, classA: ca, classB: cb };
  const satisfied = constraint.type === 'together' ? ca === cb : ca !== cb;
  return { satisfied, classA: ca, classB: cb };
}

interface ConstraintSummaryProps {
  binary: BinaryConstraint[];
  assignments: ClassAssignment[];
  students: Student[];
}

function ConstraintSummary({ binary, assignments, students }: ConstraintSummaryProps) {
  const [open, setOpen] = useState(false);
  const t = useT();

  // Built once per render, not once per rule (CSV imports create hundreds of rules).
  const asgn = new Map(assignments.map((a) => [a.student_id, a.class_number]));
  const byId = new Map(students.map((s) => [s.id, s]));
  const results = binary.map((c) => {
    const { satisfied, classA, classB } = computeBinarySatisfaction(c, asgn);
    const nameA = studentName(byId.get(c.student_a_id));
    const nameB = studentName(byId.get(c.student_b_id));
    const hardLabel = c.is_hard ? t('hard') : t('flexible, weight {w}', { w: Math.round(c.weight * 10) / 10 });
    const description = t('{a} + {b}: {type} ({label})', { a: nameA, b: nameB, type: t(c.type), label: hardLabel });
    let detail = satisfied ? t('Satisfied') : '';
    if (!satisfied) {
      if (classA !== null && classB !== null) {
        if (c.type === 'together') {
          detail = t('Violated ({a} in {ca}, {b} in {cb})', { a: nameA, ca: classLabel(classA), b: nameB, cb: classLabel(classB) });
        } else {
          detail = t('Violated (both in {c})', { c: classLabel(classA) });
        }
      } else {
        detail = t('Violated (student missing from assignments)');
      }
    }
    return { satisfied, description, detail };
  });

  const satisfiedCount = results.filter((r) => r.satisfied).length;
  const violatedCount = results.length - satisfiedCount;

  return (
    <div className="card" style={{ marginTop: 24 }}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((p) => !p)}
        style={{ background: 'none', border: 'none', cursor: 'pointer', width: '100%', textAlign: 'left', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: 0 }}
      >
        <span className="section-title">{t('Constraint satisfaction')}</span>
        <span style={{ fontSize: 13, color: 'var(--text3)' }}>
          {t('{n} satisfied', { n: satisfiedCount })} · {t('{n} violated', { n: violatedCount })} <span aria-hidden>{open ? '▲' : '▼'}</span>
        </span>
      </button>

      {open && (
        <div className="constraint-summary-list">
          {results.length === 0 && (
            <p style={{ fontSize: 13.5, color: 'var(--text3)' }}>{t('No binary constraints.')}</p>
          )}
          {results.map((r, i) => (
            <div key={i} className={`constraint-summary-row${r.satisfied ? '' : ' violated'}`}>
              <span className="cs-icon" aria-hidden>{r.satisfied ? '✓' : '✗'}</span>
              <div>
                <div style={{ fontWeight: 600 }}>{r.description}</div>
                <div style={{ fontSize: 12.5, color: r.satisfied ? 'var(--sage)' : 'var(--coral)', marginTop: 2 }}>{r.detail}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface ClassRosterProps {
  assignments: ClassAssignment[];
  students: Student[];
}

function ClassRoster({ assignments, students }: ClassRosterProps) {
  const t = useT();
  return (
    <div className="roster-grid">
      {groupByClass(assignments, students).map(({ classNumber: cn, members }) => (
        <div key={cn} className="roster-class-card" style={classColorStyle(cn)}>
          <div className="roster-class-header">
            <span>{classLabel(cn)}</span>
            <span style={{ fontWeight: 500 }}>{members.length === 1 ? t('{n} student', { n: members.length }) : t('{n} students', { n: members.length })}</span>
          </div>
          {members.map((m) => (
            <div key={m.studentId} className="roster-student-row">
              <span style={{ fontWeight: 600, fontSize: 13.5 }}>{m.name}</span>
              {m.student?.tags.map((t) => (
                <span key={t} className="tag-pill" style={{ fontSize: 11 }}>{t}</span>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * Right-hand summary beside the class lists: preferences met, class sizes, boy/girl balance.
 * `binary` is undefined while the preferences load: nothing is counted until then.
 */
function SolutionSummary({ solution, binary }: { solution: Solution; binary: BinaryConstraint[] | undefined }) {
  const t = useT();
  const asgn = new Map(solution.class_assignments.map((a) => [a.student_id, a.class_number]));
  const met = (binary ?? []).filter((c) => computeBinarySatisfaction(c, asgn).satisfied).length;
  const gender = genderTotals(solution.gender_split);
  return (
    <aside className="card solution-summary" aria-label={t('Summary')}>
      <section className="bar-section" aria-label={t('Preferences met')}>
        <h4 className="caps-label">{t('Preferences met')}</h4>
        {!binary ? (
          <div className="spinner" />
        ) : binary.length === 0 ? (
          <p className="solution-summary-empty">{t('No preferences')}</p>
        ) : (
          <>
            <p className="solution-summary-met"><strong>{met}</strong> / {binary.length}</p>
            <div className="hbar-track" role="img" aria-label={t('{met} of {total} preferences met', { met, total: binary.length })}>
              <div className="hbar-fill" style={{ width: `${(met / binary.length) * 100}%`, background: 'var(--teal)' }} />
            </div>
          </>
        )}
      </section>
      <ClassSizeBars solution={solution} />
      {gender.showGender && (
        <>
          <GenderBars split={solution.gender_split} />
          <GenderLegend unknown={gender.unknown > 0} />
        </>
      )}
    </aside>
  );
}

export default function SolutionDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const t = useT();
  const [showShare, setShowShare] = useState(false);
  const [shareEnabled, setShareEnabled] = useState<boolean | null>(null);
  const [shareToken, setShareToken] = useState<string | null>(null);

  const { data: solution, isLoading: solutionLoading, isError: solutionError, error: solutionErr, refetch, isRefetching } = useQuery<Solution>({
    queryKey: ['solution', id],
    queryFn: () => api.get(`/solutions/${id}`).then((r) => r.data),
    retry: false,
  });

  const cohortId = solution?.cohort_id;

  // Needed for my role: only the owner can share a class list.
  const cohortQ = useQuery<Cohort>({
    queryKey: cohortKey(cohortId),
    queryFn: () => api.get(`/cohorts/${cohortId}`).then((r) => r.data),
    enabled: !!cohortId,
  });
  const isOwner = cohortQ.data?.my_role === 'owner';
  // Owners and editors can download the lists, as on the solutions tab.
  const canExport = !!cohortQ.data && canEditRole(cohortQ.data.my_role);

  const studentsQ = useQuery<Student[]>({
    queryKey: ['students', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/students`).then((r) => r.data),
    enabled: !!cohortId,
  });
  const students = studentsQ.data ?? [];

  const constraintsQ = useQuery<{ binary: BinaryConstraint[]; unary: UnaryConstraint[] }>({
    queryKey: ['constraints', cohortId],
    queryFn: () => api.get(`/cohorts/${cohortId}/constraints`).then((r) => r.data),
    enabled: !!cohortId,
  });
  const constraintData = constraintsQ.data;

  // Only "gone / not yours" redirects; a server or network error gets a retry instead of a blank page.
  const status = httpStatus(solutionErr);
  const gone = solutionError && (status === 403 || status === 404);
  useEffect(() => {
    if (!gone) return;
    showToast(t('Solution not found.'), 'error');
    navigate('/cohorts', { replace: true });
  }, [gone, navigate, showToast, t]);

  if (solutionLoading || gone) {
    return (
      <>
        <Nav />
        <div className="full-page-spinner"><div className="spinner spinner-lg" /></div>
      </>
    );
  }

  if (solutionError || !solution) {
    return (
      <>
        <Nav />
        <div className="page-wrap">
          <BackLink to="/cohorts">{t('All cohorts')}</BackLink>
          <ErrorState message={loadErrorMessage(solutionErr, 'We couldn’t load these class lists.')} onRetry={() => refetch()} retrying={isRefetching} />
        </div>
      </>
    );
  }

  const effectiveShareEnabled = shareEnabled ?? solution.share_enabled;
  const effectiveShareToken = shareToken;
  const binary = constraintData?.binary ?? [];
  const classes = groupByClass(solution.class_assignments, students);
  const names = new Map(classes.flatMap((c) => c.members.map((m) => [m.studentId, m.name] as const)));
  const pairs = preferencePairs(binary, solution.class_assignments);

  return (
    <>
      <Nav />
      <div className="page-wrap">
        <BackLink to={`/cohorts/${cohortId}?tab=solutions`}>{t('Back to class lists')}</BackLink>
        <div className="solution-main">

          {solution.hard_violations > 0 && (
            <div className="warn-banner" style={{ marginBottom: 16, borderColor: '#ef4444', background: '#fee2e2', color: '#b91c1c' }}>
              {solution.hard_violations === 1
                ? t('⚠ This solution has {n} hard constraint violation. This indicates a solver problem — do not use this arrangement.', { n: solution.hard_violations })
                : t('⚠ This solution has {n} hard constraint violations. This indicates a solver problem — do not use this arrangement.', { n: solution.hard_violations })}
              {' '}<Link to={`/cohorts/${cohortId}?tab=solutions`} style={{ fontWeight: 700, textDecoration: 'underline' }}>{t('Generate the lists again')}</Link>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
            <div>
              <h1 className="page-title">{variantName(solution.label)}</h1>
              <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 8, flexWrap: 'wrap' }}>
                <span>
                  <span className="solution-score" style={{ fontSize: 22 }}>{Math.round(solution.score)}</span>
                  <span style={{ fontSize: 13, color: 'var(--text3)', marginLeft: 6 }}>{t('/ 100 score')}</span>
                  <HelpTip text={t('% of flexible preferences met. Doesn’t include the gender balance.')} />
                </span>
                {solution.hard_violations > 0 && (
                  <span className="badge badge-red">
                    {solution.hard_violations === 1
                      ? t('⚠ {n} hard violation', { n: solution.hard_violations })
                      : t('⚠ {n} hard violations', { n: solution.hard_violations })}
                  </span>
                )}
                <span className="badge badge-teal">{t('{n} soft unmet', { n: solution.soft_violations })}</span>
              </div>
            </div>
            <div className="solution-head-actions">
            {canExport && <ExportButton solutionId={solution.id} />}
            {isOwner ? (
              <span className="share-btn-wrap">
                <button
                  className={`btn ${effectiveShareEnabled ? 'btn-secondary' : 'btn-outline'}`}
                  onClick={() => setShowShare(true)}
                >
                  {effectiveShareEnabled ? t('Shared ✓') : t('Share')}
                </button>
                <HelpTip text={t('Anyone with the link can see it without signing in.')} />
              </span>
            ) : (
              effectiveShareEnabled && <span className="badge badge-teal">{t('Shared publicly')}</span>
            )}
            </div>
          </div>
        </div>

        {studentsQ.isError && (
          <ErrorState message={loadErrorMessage(studentsQ.error, 'We couldn’t load the students’ names.')} onRetry={() => studentsQ.refetch()} retrying={studentsQ.isRefetching} />
        )}
        <div className="solution-layout">
          <ClassRoster assignments={solution.class_assignments} students={students} />
          <SolutionSummary solution={solution} binary={constraintData?.binary} />
        </div>
        {constraintsQ.isError && (
          <ErrorState message={loadErrorMessage(constraintsQ.error, 'We couldn’t load the preferences to check them.')} onRetry={() => constraintsQ.refetch()} retrying={constraintsQ.isRefetching} />
        )}

        {studentsQ.isSuccess && constraintsQ.isSuccess && (
          <section className="card solution-map-card" aria-labelledby="pref-map-title">
            <h2 id="pref-map-title" className="section-title solution-map-title">
              {t('Preference map')}
              <HelpTip text={t('Green lines join “together” pairs, red dashed lines “separate” ones. Thicker lines are stronger preferences; the thickest are hard rules. Faded lines are preferences this solution couldn’t meet. Hover or tap a student to highlight theirs.')} />
            </h2>
            <PreferenceMap classes={classes} pairs={pairs} names={names} />
          </section>
        )}

        <ConstraintSummary
          binary={binary}
          assignments={solution.class_assignments}
          students={students}
        />
      </div>

      {showShare && (
        <ShareModal
          solutionId={solution.id}
          shareEnabled={effectiveShareEnabled}
          shareToken={effectiveShareToken}
          onClose={() => setShowShare(false)}
          onShareStateChange={(enabled, token) => {
            setShareEnabled(enabled);
            setShareToken(token);
          }}
        />
      )}
    </>
  );
}
