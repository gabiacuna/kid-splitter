import { useId, useState } from 'react';
import api from '../lib/api';
import type { Teacher } from '../lib/types';
import { checkDisplayName, DISPLAY_NAME_MAX } from '../lib/avatars';
import { useAuth } from '../hooks/useAuth';
import { useT } from '../i18n';
import Modal from './Modal';

/** sessionStorage flag: "Later" was pressed in this browser session. Holds no personal data. */
const LATER_KEY = 'kid-splitter:name-prompt-later';

/**
 * For accounts made before display names existed: asks once for a name. "Later" hides it for
 * this browser session only, so it comes back on the next visit.
 */
export default function DisplayNamePrompt() {
  const t = useT();
  const id = useId();
  const { teacher, setTeacher } = useAuth();
  const [later, setLater] = useState(() => {
    try { return sessionStorage.getItem(LATER_KEY) === '1'; } catch { return false; }
  });
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  if (!teacher || teacher.display_name || later) return null;

  function dismiss() {
    try { sessionStorage.setItem(LATER_KEY, '1'); } catch { /* storage unavailable: dismiss for this render only */ }
    setLater(true);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const problem = checkDisplayName(value);
    if (problem) {
      setError(problem === 'empty' ? t('Enter your name.') : problem === 'long' ? t('Use {n} characters or fewer.', { n: DISPLAY_NAME_MAX }) : t('Use plain text, without line breaks.'));
      return;
    }
    setSaving(true);
    setError('');
    try {
      const { data } = await api.put<Teacher>('/account', { display_name: value.trim(), school_name: teacher!.school_name });
      setTeacher(data);
    } catch {
      setError(t('Could not save. Try again.'));
      setSaving(false);
    }
  }

  return (
    <Modal title={t('What should colleagues call you?')} onClose={dismiss} dirty={value.trim() !== ''} busy={saving}>
      <form className="auth-form" onSubmit={save} noValidate>
        <p className="form-hint">{t('Colleagues see this name on the cohorts you share, and in comments.')}</p>
        <div className="form-field">
          <label className="form-label" htmlFor={`${id}-name`}>{t('Your name')}</label>
          <input
            id={`${id}-name`}
            type="text"
            autoFocus
            maxLength={DISPLAY_NAME_MAX}
            autoComplete="given-name"
            value={value}
            placeholder="Ana"
            disabled={saving}
            onChange={(e) => { setValue(e.target.value); setError(''); }}
            aria-invalid={!!error}
            aria-describedby={`${id}-hint`}
          />
          <span id={`${id}-hint`} className="form-hint">{t('What colleagues will see, e.g. Ana')}</span>
          {error && <span className="form-error" role="alert">{error}</span>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={dismiss} disabled={saving}>{t('Later')}</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? t('Saving…') : t('Save')}</button>
        </div>
      </form>
    </Modal>
  );
}
