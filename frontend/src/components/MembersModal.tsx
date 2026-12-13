import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { membersApi, invitesApi, shareLinksApi } from '../lib/api';
import type { Cohort, CohortMember, CreatedInvite, GrantableRole, PendingInvite, ShareLink } from '../lib/types';
import { cohortKey, cohortsKey, invitesKey, membersKey, shareLinksKey } from '../lib/queryKeys';
import { httpStatus, isNetworkError } from '../lib/errors';
import { roleHelp, roleName } from '../lib/roles';
import { variantName } from '../lib/solutions';
import { getLocale, translate, useT } from '../i18n';
import { useToast } from './Toast';
import Modal from './Modal';
import ErrorState from './ErrorState';
import HelpTip from './HelpTip';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_DAYS = 7;

/** Server error → one plain sentence. `fallback` covers anything the status doesn't explain. */
function actionError(err: unknown, fallback: string): string {
  if (isNetworkError(err)) return translate('We can’t reach the server. Check your connection.');
  const status = httpStatus(err);
  if (status === 403) return translate('Only the owner can do this.');
  if (status === 404) return translate('This is no longer there. Reload the page.');
  if (status === 429) return translate('Too many attempts. Wait a few minutes and try again.');
  return translate(fallback);
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** A link the owner has to send by hand: read-only field plus a copy button. */
function LinkBox({ url, email, onCopied }: { url: string; email: string; onCopied: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    if (await copyText(url)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      onCopied();
    }
  }

  return (
    <div className="members-link-box">
      <div className="share-url-row" style={{ marginBottom: 8 }}>
        <input
          type="text"
          value={url}
          readOnly
          aria-label={t('Invite link for {email}', { email })}
          className="share-url-input"
          onFocus={(e) => e.target.select()}
        />
        <button type="button" className="btn btn-primary" onClick={handleCopy} style={{ flexShrink: 0 }}>
          {copied ? t('Copied!') : t('Copy link')}
        </button>
      </div>
      <p className="form-hint">
        {t('Send this link yourself. It only works for {email} and expires in {days} days.', { email, days: INVITE_DAYS })}
      </p>
    </div>
  );
}

/** Inline "Are you sure?" used in place of a row's button. */
function InlineConfirm({ message, actionLabel, danger, busy, onConfirm, onCancel }: {
  message: string; actionLabel: string; danger?: boolean; busy: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const t = useT();
  return (
    <div className="members-confirm" role="group" aria-label={message}>
      <span>{message}</span>
      <button type="button" className={`btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'}`} onClick={onConfirm} disabled={busy}>
        {busy ? t('Working…') : actionLabel}
      </button>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel} disabled={busy}>{t('Cancel')}</button>
    </div>
  );
}

interface Props {
  cohort: Cohort;
  onClose: () => void;
}

export default function MembersModal({ cohort, onClose }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const isOwner = cohort.my_role === 'owner';
  const cohortId = cohort.id;

  // Which row action is awaiting confirmation: 'remove:<id>', 'transfer:<id>', 'revoke-invite:<id>', 'revoke-link:<id>', 'leave'.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<GrantableRole>('viewer');
  const [inviteError, setInviteError] = useState('');
  const [shownLink, setShownLink] = useState<{ email: string; url: string } | null>(null);
  const [clipboardFailed, setClipboardFailed] = useState(false);

  const membersQ = useQuery<CohortMember[]>({
    queryKey: membersKey(cohortId),
    queryFn: () => membersApi.list(cohortId),
  });
  const invitesQ = useQuery<PendingInvite[]>({
    queryKey: invitesKey(cohortId),
    queryFn: () => invitesApi.listPending(cohortId),
    enabled: isOwner,
  });
  const linksQ = useQuery<ShareLink[]>({
    queryKey: shareLinksKey(cohortId),
    queryFn: () => shareLinksApi.list(cohortId),
    enabled: isOwner,
  });

  const refreshMembers = () => qc.invalidateQueries({ queryKey: membersKey(cohortId) });
  const refreshInvites = () => qc.invalidateQueries({ queryKey: invitesKey(cohortId) });
  const refreshLinks = () => {
    qc.invalidateQueries({ queryKey: shareLinksKey(cohortId) });
    qc.invalidateQueries({ queryKey: ['solutions', cohortId] });
    qc.invalidateQueries({ queryKey: ['solution'] });
  };

  function showLink(email: string, url: string) {
    setShownLink({ email, url });
    setClipboardFailed(false);
  }

  const roleMutation = useMutation({
    mutationFn: (v: { teacherId: string; role: GrantableRole }) => membersApi.changeRole(cohortId, v.teacherId, v.role),
    onSuccess: () => refreshMembers(),
    onError: (err) => { refreshMembers(); showToast(actionError(err, 'Could not change the role. Try again.'), 'error'); },
  });

  const removeMutation = useMutation({
    mutationFn: (teacherId: string) => membersApi.remove(cohortId, teacherId),
    onSuccess: () => {
      setConfirming(null);
      refreshMembers();
      showToast(t('Member removed.'), 'success');
    },
    onError: (err) => { setConfirming(null); showToast(actionError(err, 'Could not remove this member. Try again.'), 'error'); },
  });

  const transferMutation = useMutation({
    mutationFn: (teacherId: string) => membersApi.transfer(cohortId, teacherId),
    onSuccess: () => {
      // I'm an editor now: the parent page re-reads my role from the cohort.
      qc.invalidateQueries({ queryKey: cohortKey(cohortId) });
      qc.invalidateQueries({ queryKey: cohortsKey });
      qc.invalidateQueries({ queryKey: membersKey(cohortId) });
      qc.invalidateQueries({ queryKey: invitesKey(cohortId) });
      showToast(t('Ownership transferred. You are now an editor.'), 'success');
      onClose();
    },
    onError: (err) => { setConfirming(null); showToast(actionError(err, 'Could not transfer ownership. Try again.'), 'error'); },
  });

  const leaveMutation = useMutation({
    mutationFn: () => membersApi.leave(cohortId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: cohortsKey });
      qc.removeQueries({ queryKey: cohortKey(cohortId) });
      navigate('/cohorts');
    },
    onError: (err) => { setConfirming(null); showToast(actionError(err, 'Could not leave the cohort. Try again.'), 'error'); },
  });

  const inviteMutation = useMutation({
    mutationFn: (v: { email: string; role: GrantableRole }) => invitesApi.create(cohortId, v.email, v.role),
    onSuccess: (data: CreatedInvite) => {
      setInviteEmail('');
      setInviteError('');
      showLink(data.email, data.invite_url);
      refreshInvites();
    },
    onError: (err) => {
      if (httpStatus(err) === 409) setInviteError(t('That person is already a member of this cohort.'));
      else if (httpStatus(err) === 422) setInviteError(t('Enter a valid email.'));
      else setInviteError(actionError(err, 'Could not create the invite. Try again.'));
    },
  });

  const renewMutation = useMutation({
    mutationFn: (invite: PendingInvite) => invitesApi.renew(invite.id),
    onSuccess: async (data: CreatedInvite) => {
      refreshInvites();
      if (await copyText(data.invite_url)) {
        showToast(t('New link copied. The old link no longer works.'), 'success');
        setShownLink(null);
      } else {
        showToast(t('Copy the link above.'), 'default');
      }
      showLink(data.email, data.invite_url);
    },
    onError: (err) => showToast(actionError(err, 'Could not create a new link. Try again.'), 'error'),
  });

  const revokeInviteMutation = useMutation({
    mutationFn: (inviteId: string) => invitesApi.revoke(inviteId),
    onSuccess: () => { setConfirming(null); refreshInvites(); showToast(t('Invite revoked.'), 'success'); },
    onError: (err) => { setConfirming(null); showToast(actionError(err, 'Could not revoke the invite. Try again.'), 'error'); },
  });

  const revokeLinkMutation = useMutation({
    mutationFn: (solutionId: string) => shareLinksApi.revoke(solutionId),
    onSuccess: () => { setConfirming(null); refreshLinks(); showToast(t('Link revoked.'), 'success'); },
    onError: (err) => { setConfirming(null); showToast(actionError(err, 'Failed to revoke. Try again.'), 'error'); },
  });

  const busy = removeMutation.isPending || transferMutation.isPending || leaveMutation.isPending
    || inviteMutation.isPending || renewMutation.isPending || revokeInviteMutation.isPending || revokeLinkMutation.isPending;

  function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    const email = inviteEmail.trim();
    if (!EMAIL_RE.test(email)) { setInviteError(t('Enter a valid email.')); return; }
    setInviteError('');
    inviteMutation.mutate({ email, role: inviteRole });
  }

  const members = membersQ.data ?? [];
  const invites = invitesQ.data ?? [];
  const links = linksQ.data ?? [];

  return (
    <Modal
      title={t('Members')}
      onClose={onClose}
      dirty={!!inviteEmail}
      busy={busy}
      style={{ maxWidth: 680, width: '100%' }}
    >
      <p style={{ fontSize: 13.5, color: 'var(--text2)', marginBottom: 16 }}>
        {isOwner
          ? t('Everyone listed here can see this cohort. Only you can add or remove people and manage sharing.')
          : t('Everyone listed here can see this cohort. Only the owner can add or remove people.')}
      </p>

      {/* Members */}
      <section aria-label={t('Members')} className="members-section">
        {membersQ.isLoading && <div className="spinner" />}
        {membersQ.isError && !membersQ.data && (
          <ErrorState message={actionError(membersQ.error, 'We couldn’t load the members.')} onRetry={() => membersQ.refetch()} retrying={membersQ.isRefetching} compact />
        )}
        {membersQ.data && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">{t('Email')}</th>
                  <th scope="col">{t('School')}</th>
                  <th scope="col">{t('Role')}</th>
                  <th scope="col">{t('Joined')}</th>
                  {isOwner && <th scope="col">{t('Actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {members.map((m) => {
                  const isOwnerRow = m.role === 'owner';
                  const removeKey = `remove:${m.teacher_id}`;
                  const transferKey = `transfer:${m.teacher_id}`;
                  return (
                    <tr key={m.teacher_id}>
                      <td style={{ wordBreak: 'break-all' }}>{m.email}</td>
                      <td>{m.school_name}</td>
                      <td>
                        {isOwner && !isOwnerRow ? (
                          <select
                            value={m.role}
                            aria-label={t('Role for {email}', { email: m.email })}
                            disabled={roleMutation.isPending}
                            onChange={(e) => roleMutation.mutate({ teacherId: m.teacher_id, role: e.target.value as GrantableRole })}
                          >
                            <option value="editor">{roleName('editor', t)}</option>
                            <option value="viewer">{roleName('viewer', t)}</option>
                          </select>
                        ) : (
                          <span className={`badge ${isOwnerRow ? 'badge-teal' : 'badge-sage'}`}>{roleName(m.role, t)}</span>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{new Date(m.joined_at).toLocaleDateString(getLocale())}</td>
                      {isOwner && (
                        <td style={{ paddingTop: 6 }}>
                          {!isOwnerRow && (confirming === removeKey ? (
                            <InlineConfirm
                              message={t('Remove {email}? They lose access to this cohort.', { email: m.email })}
                              actionLabel={t('Remove')} danger busy={removeMutation.isPending}
                              onConfirm={() => removeMutation.mutate(m.teacher_id)} onCancel={() => setConfirming(null)}
                            />
                          ) : confirming === transferKey ? (
                            <InlineConfirm
                              message={t('{email} becomes the owner. You become an editor: you can still edit students and rules, but only the owner can manage members, sharing or deleting the cohort.', { email: m.email })}
                              actionLabel={t('Make owner')} busy={transferMutation.isPending}
                              onConfirm={() => transferMutation.mutate(m.teacher_id)} onCancel={() => setConfirming(null)}
                            />
                          ) : (
                            <span className="members-row-actions">
                              <button type="button" className="link-button" onClick={() => setConfirming(transferKey)}>{t('Make owner')}</button>
                              <button type="button" className="link-button danger" onClick={() => setConfirming(removeKey)}>{t('Remove')}</button>
                            </span>
                          ))}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Owner: invite, pending invites, public links */}
      {isOwner && (
        <>
          <section className="members-section" aria-labelledby={`${cohortId}-invite-head`}>
            <h3 id={`${cohortId}-invite-head`} className="caps-label members-subhead">
              {t('Invite someone')}
              <HelpTip text={t('They join only after they sign in with this email address and open the link.')} />
            </h3>
            <form onSubmit={handleInvite} noValidate className="members-invite-form">
              <div className="form-field" style={{ flex: '1 1 220px' }}>
                <label className="form-label" htmlFor={`${cohortId}-invite-email`}>{t('Email')}</label>
                <input
                  id={`${cohortId}-invite-email`}
                  type="email"
                  value={inviteEmail}
                  placeholder={t('you@school.edu')}
                  onChange={(e) => { setInviteEmail(e.target.value); setInviteError(''); }}
                  disabled={inviteMutation.isPending}
                  aria-invalid={!!inviteError}
                  aria-describedby={inviteError ? `${cohortId}-invite-err` : undefined}
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor={`${cohortId}-invite-role`}>{t('Role')}</label>
                <select id={`${cohortId}-invite-role`} value={inviteRole} onChange={(e) => setInviteRole(e.target.value as GrantableRole)} disabled={inviteMutation.isPending}>
                  <option value="editor">{roleName('editor', t)}</option>
                  <option value="viewer">{roleName('viewer', t)}</option>
                </select>
              </div>
              <button type="submit" className="btn btn-primary" disabled={inviteMutation.isPending} style={{ alignSelf: 'flex-end' }}>
                {inviteMutation.isPending ? t('Creating…') : t('Create invite link')}
              </button>
            </form>
            <p className="form-hint" style={{ marginTop: 6 }}>
              <strong>{roleName('editor', t)}:</strong> {roleHelp('editor', t)} <strong>{roleName('viewer', t)}:</strong> {roleHelp('viewer', t)}
            </p>
            {inviteError && <span id={`${cohortId}-invite-err`} className="form-error" role="alert">{inviteError}</span>}
            {shownLink && (
              <div style={{ marginTop: 12 }}>
                <LinkBox url={shownLink.url} email={shownLink.email} onCopied={() => setClipboardFailed(true)} />
                {clipboardFailed && <p className="form-hint" role="status">{t('Copy the link above.')}</p>}
              </div>
            )}
          </section>

          <section className="members-section" aria-label={t('Pending invites')}>
            <h3 className="caps-label members-subhead">{t('Pending invites')}</h3>
            {invitesQ.isError && !invitesQ.data && (
              <ErrorState message={actionError(invitesQ.error, 'We couldn’t load the invites.')} onRetry={() => invitesQ.refetch()} retrying={invitesQ.isRefetching} compact />
            )}
            {invitesQ.data && invites.length === 0 && <p className="form-hint">{t('No pending invites.')}</p>}
            {invites.length > 0 && (
              <ul className="members-list">
                {invites.map((inv) => {
                  const revokeKey = `revoke-invite:${inv.id}`;
                  return (
                    <li key={inv.id} className="members-list-item">
                      <div>
                        <strong style={{ wordBreak: 'break-all' }}>{inv.email}</strong>{' '}
                        <span className="badge badge-sage">{roleName(inv.role, t)}</span>
                        <div className="form-hint">
                          {t('Expires {date}', { date: new Date(inv.expires_at).toLocaleDateString(getLocale()) })}
                        </div>
                      </div>
                      {confirming === revokeKey ? (
                        <InlineConfirm
                          message={t('Revoke this invite? The link will stop working.')}
                          actionLabel={t('Revoke')} danger busy={revokeInviteMutation.isPending}
                          onConfirm={() => revokeInviteMutation.mutate(inv.id)} onCancel={() => setConfirming(null)}
                        />
                      ) : (
                        <span className="members-row-actions">
                          <button type="button" className="link-button" onClick={() => renewMutation.mutate(inv)} disabled={renewMutation.isPending}>
                            {renewMutation.isPending && renewMutation.variables?.id === inv.id ? t('Creating…') : t('Copy link again')}
                          </button>
                          <button type="button" className="link-button danger" onClick={() => setConfirming(revokeKey)}>{t('Revoke')}</button>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="members-section" aria-label={t('Public links')}>
            <h3 className="caps-label members-subhead">
              {t('Public links')}
              <HelpTip text={t('Anyone with the link can see it without signing in. Only you can see or revoke these links.')} />
            </h3>
            {linksQ.isError && !linksQ.data && (
              <ErrorState message={actionError(linksQ.error, 'We couldn’t load the links.')} onRetry={() => linksQ.refetch()} retrying={linksQ.isRefetching} compact />
            )}
            {linksQ.data && links.length === 0 && <p className="form-hint">{t('No public links.')}</p>}
            {links.length > 0 && (
              <ul className="members-list">
                {links.map((l) => {
                  const revokeKey = `revoke-link:${l.solution_id}`;
                  return (
                    <li key={l.solution_id} className="members-list-item">
                      <span>{variantName(l.label)}</span>
                      {confirming === revokeKey ? (
                        <InlineConfirm
                          message={t('Revoking this link will immediately prevent anyone from accessing it.')}
                          actionLabel={t('Revoke')} danger busy={revokeLinkMutation.isPending}
                          onConfirm={() => revokeLinkMutation.mutate(l.solution_id)} onCancel={() => setConfirming(null)}
                        />
                      ) : (
                        <button type="button" className="link-button danger" onClick={() => setConfirming(revokeKey)}>{t('Revoke')}</button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}

      {!isOwner && (
        <section className="members-section members-leave">
          {confirming === 'leave' ? (
            <InlineConfirm
              message={t('Leave {name}? You will lose access. The owner can invite you again.', { name: cohort.name })}
              actionLabel={t('Leave cohort')} danger busy={leaveMutation.isPending}
              onConfirm={() => leaveMutation.mutate()} onCancel={() => setConfirming(null)}
            />
          ) : (
            <button type="button" className="btn btn-ghost" style={{ color: 'var(--coral)' }} onClick={() => setConfirming('leave')}>
              {t('Leave cohort')}
            </button>
          )}
        </section>
      )}

      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onClose}>{t('Close')}</button>
      </div>
    </Modal>
  );
}
