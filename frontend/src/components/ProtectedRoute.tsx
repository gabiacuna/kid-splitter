import { Navigate, useLocation } from 'react-router-dom';
import { nextQuery } from '../lib/next';
import { useAuth } from '../hooks/useAuth';
import { useT } from '../i18n';
import ErrorState from './ErrorState';
import DisplayNamePrompt from './DisplayNamePrompt';

export default function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { teacher, status, retry } = useAuth();
  const t = useT();
  const location = useLocation();

  if (status === 'loading') {
    return (
      <div className="full-page-spinner">
        <div className="spinner spinner-lg" />
      </div>
    );
  }

  // The backend is down or unreachable: that doesn't mean the teacher is signed out.
  if (status === 'unreachable') {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <h1 className="auth-title">{t('We can’t connect')}</h1>
          <p style={{ color: 'var(--text2)', margin: '8px 0 12px' }}>
            {t('The server isn’t answering right now. Check your connection and try again in a moment.')}
          </p>
          <ErrorState message={t('We can’t reach the server. Check your connection.')} onRetry={retry} />
        </div>
      </div>
    );
  }

  // Come back to this page after signing in (e.g. an invite link opened while signed out).
  if (!teacher) return <Navigate to={`/login${nextQuery(location.pathname + location.search)}`} replace />;

  return (
    <>
      {children}
      <DisplayNamePrompt />
    </>
  );
}
