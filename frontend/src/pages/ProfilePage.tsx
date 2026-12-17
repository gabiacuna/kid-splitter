import { startTransition, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { downloadFile } from '../lib/download';
import api, { accountExportPath } from '../lib/api';
import type { AccountSummary, Cohort, Teacher } from '../lib/types';
import { accountSummaryKey, cohortsKey } from '../lib/queryKeys';
import { canEditRole, roleName } from '../lib/roles';
import { checkDisplayName, DISPLAY_NAME_MAX, displayName } from '../lib/avatars';
import { useAuth } from '../hooks/useAuth';
import { useT } from '../i18n';
import Nav from '../components/Nav';
import BackLink from '../components/BackLink';
import { useToast } from '../components/Toast';
import { SheetIcon } from '../components/Icons';
import Modal from '../components/Modal';
import ErrorState from '../components/ErrorState';
import { httpStatus, loadErrorMessage } from '../lib/errors';

function SchoolSection() {
  const t = useT();
  const { teacher, setTeacher } = useAuth();
  const { showToast } = useToast();
  const [personName, setPersonName] = useState(teacher?.display_name ?? '');
  const [name, setName] = useState(teacher?.school_name ?? '');
  const [error, setError] = useState('');
  const [nameError, setNameError] = useState('');

  const save = useMutation({
    // Both fields go every time: the server takes the name and the school together.
    mutationFn: (body: { display_name: string; school_name: string }) => api.put<Teacher>('/account', body).then((r) => r.data),
    onSuccess: (updated) => {
      setTeacher(updated); // the nav and every name tag show the new values straight away
      setPersonName(updated.display_name ?? '');
      setName(updated.school_name);
      showToast(t('Saved'), 'success');
    },
    onError: () => setError(t('Could not save. Try again.')),
  });

  const trimmed = name.trim();
  const trimmedName = personName.trim();
  const unchanged = trimmed === teacher?.school_name && trimmedName === (teacher?.display_name ?? '');

  return (
    <section className="card profile-section">
      <h2 className="section-title profile-heading">{t('Your details')}</h2>
      <form
        className="profile-form"
        onSubmit={(e) => {
          e.preventDefault();
          const problem = checkDisplayName(personName);
          if (problem) {
            setNameError(problem === 'empty' ? t('Enter your name.') : problem === 'long' ? t('Use {n} characters or fewer.', { n: DISPLAY_NAME_MAX }) : t('Use plain text, without line breaks.'));
            return;
          }
          if (!trimmed) { setError(t('School name is required.')); return; }
          setError('');
          setNameError('');
          save.mutate({ display_name: trimmedName, school_name: trimmed });
        }}
      >
        <div className="form-field">
          <label className="form-label" htmlFor="profile-name">{t('Name')}</label>
          <input
            id="profile-name" type="text" value={personName} maxLength={DISPLAY_NAME_MAX}
            autoComplete="given-name"
            aria-invalid={!!nameError}
            aria-describedby={nameError ? 'profile-name-hint profile-name-err' : 'profile-name-hint'}
            onChange={(e) => { setPersonName(e.target.value); setNameError(''); }}
            disabled={save.isPending}
          />
          <span id="profile-name-hint" className="form-hint">{t('What colleagues will see, e.g. Ana')}</span>
          {nameError && <span id="profile-name-err" className="form-error" role="alert">{nameError}</span>}
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor="profile-school">{t('School name')}</label>
          <input
            id="profile-school" type="text" value={name} maxLength={200}
            onChange={(e) => { setName(e.target.value); setError(''); }}
            disabled={save.isPending}
          />
          {error && <span className="form-error">{error}</span>}
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor="profile-email">{t('Email')}</label>
          <input id="profile-email" type="email" value={teacher?.email ?? ''} readOnly disabled />
        </div>
        <div>
          <button type="submit" className="btn btn-primary" disabled={unchanged || save.isPending}>
            {save.isPending ? t('Saving…') : t('Save')}
          </button>
        </div>
      </form>
    </section>
  );
}

function PasswordSection() {
  const t = useT();
  const { showToast } = useToast();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentError, setCurrentError] = useState('');
  const [newError, setNewError] = useState('');
  const [confirmError, setConfirmError] = useState('');
  const [serverError, setServerError] = useState('');

  const change = useMutation({
    mutationFn: () =>
      api.post('/account/password', {
        current_password: currentPassword,
        new_password: newPassword,
      }),
    onSuccess: () => {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      showToast(t('Password updated'), 'success');
    },
    onError: (err: unknown) => {
      const { status, data } = (err as { response?: { status: number; data?: { detail?: unknown } } }).response ?? {};
      if (status === 403) {
        setCurrentError(t('Incorrect password.'));
      } else if (status === 422) {
        const detail = typeof data?.detail === 'string' ? data.detail.toLowerCase() : '';
        if (detail.includes('different')) {
          setNewError(t('New password must be different from your current password.'));
        } else {
          setNewError(t('Choose a stronger password.'));
        }
      } else if (status === 429) {
        setServerError(t('Too many attempts. Wait a few minutes and try again.'));
      } else {
        setServerError(t('Could not update password. Try again.'));
      }
    },
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setCurrentError('');
    setNewError('');
    setConfirmError('');
    setServerError('');

    let hasError = false;
    if (newPassword.length < 8) {
      setNewError(t('Password must be at least 8 characters.'));
      hasError = true;
    } else if (newPassword === currentPassword) {
      setNewError(t('New password must be different from your current password.'));
      hasError = true;
    }
    if (confirmPassword !== newPassword) {
      setConfirmError(t('Passwords do not match.'));
      hasError = true;
    }
    if (hasError) return;

    change.mutate();
  }

  return (
    <section className="card profile-section">
      <h2 className="section-title profile-heading">{t('Change password')}</h2>
      <form className="profile-form" onSubmit={handleSubmit}>
        <div className="form-field">
          <label className="form-label" htmlFor="profile-current-password">{t('Current password')}</label>
          <input
            id="profile-current-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(e) => { setCurrentPassword(e.target.value); setCurrentError(''); setServerError(''); }}
            disabled={change.isPending}
          />
          {currentError && <span className="form-error" role="alert">{currentError}</span>}
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor="profile-new-password">{t('New password')}</label>
          <input
            id="profile-new-password"
            type="password"
            autoComplete="new-password"
            placeholder={t('min 8 characters')}
            value={newPassword}
            onChange={(e) => { setNewPassword(e.target.value); setNewError(''); setServerError(''); }}
            disabled={change.isPending}
          />
          {newError && <span className="form-error" role="alert">{newError}</span>}
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor="profile-confirm-password">{t('Confirm new password')}</label>
          <input
            id="profile-confirm-password"
            type="password"
            autoComplete="new-password"
            placeholder={t('repeat password')}
            value={confirmPassword}
            onChange={(e) => { setConfirmPassword(e.target.value); setConfirmError(''); setServerError(''); }}
            disabled={change.isPending}
          />
          {confirmError && <span className="form-error" role="alert">{confirmError}</span>}
        </div>
        {serverError && <span className="form-error" role="alert">{serverError}</span>}
        <div>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!currentPassword || !newPassword || !confirmPassword || change.isPending}
          >
            {change.isPending ? t('Updating…') : t('Update password')}
          </button>
        </div>
      </form>
    </section>
  );
}

function DeleteAccountModal({ onClose, onExport }: { onClose: () => void; onExport: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { setTeacher } = useAuth();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  const { data: summary, isError: summaryFailed, error: summaryError, refetch: refetchSummary, isRefetching } = useQuery<AccountSummary>({
    queryKey: accountSummaryKey,
    queryFn: () => api.get('/account/summary').then((r) => r.data),
    staleTime: 0,
  });

  const remove = useMutation({
    mutationFn: () => api.post('/account/delete', { password }),
    onSuccess: () => {
      // React Router navigates inside a transition; clear the session in the same transition so
      // both land in one render. Otherwise ProtectedRoute sees no teacher on /profile first and
      // redirects to /login instead.
      navigate('/account-deleted', { replace: true });
      startTransition(() => setTeacher(null));
      qc.clear();
    },
    onError: (err: unknown) => {
      const status = (err as { response?: { status: number } }).response?.status;
      if (status === 403) setError(t('Incorrect password.'));
      else if (status === 429) setError(t('Too many attempts. Wait a few minutes and try again.'));
      else if (status === 503) setError(t("Account deletion isn't set up on this server yet."));
      else setError(t('Something went wrong. Try again.'));
    },
  });

  const count = (n: number, one: string, many: string) => t(n === 1 ? one : many, { n });

  return (
    <Modal title={t('Delete your account?')} onClose={onClose} dirty={!!password} busy={remove.isPending}>
        <p className="modal-text">{t('This permanently deletes your login and all your data. It cannot be undone:')}</p>
        {summary ? (
          <>
          <ul className="deletion-list">
            <li>{count(summary.cohorts, '{n} cohort', '{n} cohorts')}</li>
            <li>{count(summary.students, '{n} student', '{n} students')}</li>
            <li>{count(summary.solutions, '{n} saved solution option', '{n} saved solution options')}</li>
            <li>{count(summary.share_links, '{n} active share link', '{n} active share links')}</li>
          </ul>
          {summary.cohort_plan.length > 0 && (
            <>
              <p className="modal-text" style={{ marginBottom: 6 }}>{t('What happens to your cohorts:')}</p>
              <ul className="deletion-list">
                {summary.cohort_plan.map((p) => (
                  <li key={p.cohort_id}>
                    {p.outcome === 'transfer' && p.transfer_to_email
                      ? t('{name} will pass to {person}', { name: p.name, person: displayName({ display_name: p.transfer_to_display_name, email: p.transfer_to_email }) })
                      : t('{name} will be deleted', { name: p.name })}
                  </li>
                ))}
              </ul>
            </>
          )}
          {summary.shared_memberships > 0 && (
            <p className="modal-text">
              {summary.shared_memberships === 1
                ? t('You will also leave {n} shared cohort.', { n: 1 })
                : t('You will also leave {n} shared cohorts.', { n: summary.shared_memberships })}
            </p>
          )}
          </>
        ) : summaryFailed ? (
          <ErrorState compact message={loadErrorMessage(summaryError, 'We couldn’t load what will be deleted.')} onRetry={() => refetchSummary()} retrying={isRefetching} />
        ) : <div className="spinner" />}

        <div className="deletion-download">
          <p>{t('Want to keep your class lists? Download everything first.')}</p>
          <button type="button" className="export-btn" onClick={onExport}>
            <SheetIcon />{t('Download my data (.xlsx)')}
          </button>
        </div>

        <form onSubmit={(e) => { e.preventDefault(); if (password) { setError(''); remove.mutate(); } }}>
          <div className="form-field">
            <label className="form-label" htmlFor="delete-password">{t('Enter your password to confirm')}</label>
            <input
              id="delete-password" type="password" autoComplete="current-password" autoFocus
              value={password} onChange={(e) => { setPassword(e.target.value); setError(''); }}
              disabled={remove.isPending}
            />
            {error && <span className="form-error" role="alert">{error}</span>}
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={remove.isPending}>{t('Cancel')}</button>
            <button type="submit" className="btn btn-danger" disabled={!password || remove.isPending}>
              {remove.isPending ? t('Deleting…') : t('Delete everything')}
            </button>
          </div>
        </form>
    </Modal>
  );
}

/** Export as a dialog: pick the cohorts whose student data goes into the file. */
function ExportDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { showToast } = useToast();
  const { data: cohorts, isError, error, refetch, isRefetching } = useQuery<Cohort[]>({
    queryKey: cohortsKey,
    queryFn: () => api.get('/cohorts').then((r) => r.data.cohorts),
  });
  // null = not touched yet: owned cohorts start checked.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const list = cohorts ?? [];
  const ownedIds = list.filter((c) => c.my_role === 'owner').map((c) => c.id);
  const selected = picked ?? new Set(ownedIds);
  const selectable = (c: Cohort) => canEditRole(c.my_role);
  const chosen = list.filter((c) => selected.has(c.id) && selectable(c)).map((c) => c.id);
  // With nothing chosen the server falls back to the owned cohorts: fine only when I own none.
  const canDownload = !!cohorts && (chosen.length > 0 || ownedIds.length === 0) && !busy;

  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    setPicked(next);
  }

  async function download() {
    setBusy(true);
    try {
      await downloadFile(accountExportPath(chosen), t('kid-splitter-data.xlsx'));
      onClose();
    } catch (err) {
      showToast(httpStatus(err) === 403 ? t('You can only export cohorts you own or edit.') : t('Download failed — try again'), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={t('Export your data')} onClose={onClose} busy={busy}>
      <p className="modal-text">
        {t('Choose the cohorts to include. Student data is only exported for cohorts you own or edit. The file always lists the cohorts shared with you, without student data.')}
      </p>
      {!cohorts && isError && (
        <ErrorState compact message={loadErrorMessage(error, 'We couldn’t load your cohorts.')} onRetry={() => refetch()} retrying={isRefetching} />
      )}
      {!cohorts && !isError && <div className="spinner" />}
      {cohorts && (
        <>
          <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicked(new Set(list.filter(selectable).map((c) => c.id)))}>{t('All')}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicked(new Set())}>{t('None')}</button>
          </div>
          {list.length === 0 ? (
            <p className="form-hint">{t('You have no cohorts yet.')}</p>
          ) : (
            <ul className="export-checklist" style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {list.map((c) => {
                const canPick = selectable(c);
                return (
                  <li key={c.id}>
                    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', opacity: canPick ? 1 : 0.6 }}>
                      <input
                        type="checkbox"
                        checked={canPick && selected.has(c.id)}
                        disabled={!canPick || busy}
                        onChange={() => toggle(c.id)}
                        style={{ marginTop: 3 }}
                      />
                      <span>
                        <strong>{c.name}</strong>{c.year ? ` · ${c.year}` : ''}
                        <span className="form-hint" style={{ display: 'block' }}>
                          {canPick
                            ? t('Your role: {role}', { role: roleName(c.my_role, t) })
                            : t('Viewers and commenters can’t export student data')}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      <div className="modal-footer" style={{ marginTop: 16 }}>
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>{t('Cancel')}</button>
        <button type="button" className="btn btn-primary" onClick={download} disabled={!canDownload}>
          {busy ? t('Preparing…') : t('Download .xlsx')}
        </button>
      </div>
    </Modal>
  );
}

export default function ProfilePage() {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();

  // Back goes to the page they came from; with no history (opened directly) it goes to the dashboard.
  function goBack() {
    if (location.key !== 'default') navigate(-1);
    else navigate('/cohorts');
  }

  return (
    <>
      <Nav />
      <div className="page-wrap profile-page">
        <BackLink onClick={goBack}>{t('Back')}</BackLink>
        <div className="page-header">
          <div>
            <h1 className="page-title">{t('Your profile')}</h1>
            <p className="page-subtitle">{t('Manage your school details and your data.')}</p>
          </div>
        </div>

        <div className="profile-grid">
          <SchoolSection />

          <PasswordSection />

          <section className="card profile-section">
            <h2 className="section-title profile-heading">{t('Export data')}</h2>
            <p className="profile-lede">{t('Download your cohorts, students and class lists as a spreadsheet.')}</p>
            <button type="button" className="export-btn" onClick={() => setExporting(true)}>
              <SheetIcon />{t('Export my data (.xlsx)')}
            </button>
          </section>

          <section className="card profile-section danger-zone">
            <h2 className="section-title profile-heading">{t('Delete account')}</h2>
            <p>{t('Permanently delete your login and every cohort, student, preference, solution and share link. This cannot be undone.')}</p>
            <button type="button" className="btn btn-danger" onClick={() => setConfirming(true)}>{t('Delete my account')}</button>
          </section>
        </div>
      </div>
      {confirming && <DeleteAccountModal onClose={() => setConfirming(false)} onExport={() => setExporting(true)} />}
      {exporting && <ExportDialog onClose={() => setExporting(false)} />}
    </>
  );
}
