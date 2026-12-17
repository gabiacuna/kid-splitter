import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api, { invitesApi } from '../lib/api';
import type { Cohort, InvitePreview } from '../lib/types';
import { cohortsKey, invitePreviewKey } from '../lib/queryKeys';
import { useAuth } from '../hooks/useAuth';
import { useT } from '../i18n';
import AuthShell from '../components/AuthShell';
import ErrorState from '../components/ErrorState';
import { httpStatus, isNetworkError, loadErrorMessage } from '../lib/errors';
import { roleHelp, roleName } from '../lib/roles';
import { displayName } from '../lib/avatars';

/** `/invite/:token`: preview an invite, then accept it while signed in as the invited address. */
export default function InvitePage() {
  const t = useT();
  const { token = '' } = useParams<{ token: string }>();
  const { logout } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [acceptError, setAcceptError] = useState('');

  const previewQ = useQuery<InvitePreview>({
    queryKey: invitePreviewKey(token),
    queryFn: () => invitesApi.preview(token),
    retry: false,
  });
  const preview = previewQ.data;

  // Only needed for an already-used invite: tells whether this account is already in the cohort.
  const cohortsQ = useQuery<Cohort[]>({
    queryKey: cohortsKey,
    queryFn: () => api.get('/cohorts').then((r) => r.data.cohorts),
    enabled: preview?.status === 'accepted',
  });
  const isMember = !!preview && (cohortsQ.data ?? []).some((c) => c.id === preview.cohort_id);

  const acceptMutation = useMutation({
    mutationFn: () => invitesApi.accept(token),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: cohortsKey });
      navigate(`/cohorts/${res.cohort_id}`);
    },
    onError: (err) => {
      const status = httpStatus(err);
      if (status === 410 || status === 404) {
        // The invite changed under us (used, revoked, expired): show its current state.
        qc.invalidateQueries({ queryKey: invitePreviewKey(token) });
        setAcceptError('');
      } else if (status === 403) {
        setAcceptError(t('This invite is for a different email address.'));
      } else if (status === 429) {
        setAcceptError(t('Too many attempts. Wait a few minutes and try again.'));
      } else if (isNetworkError(err)) {
        setAcceptError(t('We can’t reach the server. Check your connection.'));
      } else {
        setAcceptError(t('Could not accept the invite. Try again.'));
      }
    },
  });

  if (previewQ.isLoading) {
    return <div className="full-page-spinner"><div className="spinner spinner-lg" /></div>;
  }

  if (previewQ.isError || !preview) {
    if (httpStatus(previewQ.error) === 404) {
      return (
        <AuthShell center>
          <h1 className="auth-title">{t('Invite not found')}</h1>
          <p className="auth-subtitle">{t('This invite link doesn’t exist. Check that you copied the whole link.')}</p>
          <Link to="/cohorts" className="btn btn-secondary" style={{ width: '100%', justifyContent: 'center' }}>{t('Go to your cohorts')}</Link>
        </AuthShell>
      );
    }
    return (
      <AuthShell>
        <h1 className="auth-title">{t('Cohort invitation')}</h1>
        <ErrorState message={loadErrorMessage(previewQ.error, 'We couldn’t load this invite.')} onRetry={() => previewQ.refetch()} retrying={previewQ.isRefetching} />
      </AuthShell>
    );
  }

  const cohortLabel = preview.cohort_year ? `${preview.cohort_name} ${preview.cohort_year}` : preview.cohort_name;
  const inviterName = preview.inviter_email
    ? displayName({ display_name: preview.inviter_display_name, email: preview.inviter_email })
    : null;
  const inviter = inviterName
    ? (preview.inviter_school ? `${inviterName} (${preview.inviter_school})` : inviterName)
    : t('A former member');

  let body: React.ReactNode;
  if (preview.status === 'expired') {
    body = <p className="auth-subtitle">{t('This invite has expired. Ask the owner to send you a new one.')}</p>;
  } else if (preview.status === 'revoked') {
    body = <p className="auth-subtitle">{t('This invite was cancelled. Ask the owner for a new link.')}</p>;
  } else if (preview.status === 'accepted') {
    body = (
      <>
        <p className="auth-subtitle">{t('This invite has already been used.')}</p>
        {isMember ? (
          <Link to={`/cohorts/${preview.cohort_id}`} className="btn btn-primary" style={{ width: '100%', justifyContent: 'center' }}>{t('Open cohort')}</Link>
        ) : (
          <p className="auth-subtitle">{t('Ask the owner for a new invite if you still need access.')}</p>
        )}
      </>
    );
  } else if (!preview.email_matches) {
    body = (
      <>
        <p className="auth-subtitle">{t('This invite is for {email}. Log out and sign in with that address.', { email: preview.email_hint })}</p>
        <button type="button" className="btn btn-secondary" style={{ width: '100%' }} onClick={() => logout(`/invite/${token}`)}>
          {t('Log out')}
        </button>
      </>
    );
  } else {
    body = (
      <>
        <p className="auth-subtitle" style={{ fontSize: 15, color: 'var(--text)' }}>
          {t('{inviter} invited you to {cohort}', { inviter, cohort: cohortLabel })}
        </p>
        <div role="note" style={{ marginBottom: 16, fontSize: 13.5, color: 'var(--text2)' }}>
          <strong>{t('You’ll join as {role}.', { role: roleName(preview.role, t) })}</strong> {roleHelp(preview.role, t)}
        </div>
        {acceptError && <span className="form-error" role="alert" style={{ display: 'block', marginBottom: 12 }}>{acceptError}</span>}
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%' }}
          onClick={() => { setAcceptError(''); acceptMutation.mutate(); }}
          disabled={acceptMutation.isPending}
        >
          {acceptMutation.isPending ? t('Joining…') : t('Accept invitation')}
        </button>
      </>
    );
  }

  return (
    <AuthShell center>
      <h1 className="auth-title">{t('Cohort invitation')}</h1>
      {body}
    </AuthShell>
  );
}
