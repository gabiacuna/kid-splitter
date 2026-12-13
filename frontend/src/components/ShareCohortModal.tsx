import { useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { membersApi, invitesApi, shareLinksApi } from '../lib/api';
import type { Cohort, CohortMember, CreatedInvite, GrantableRole, PendingInvite, Role, ShareLink } from '../lib/types';
import { cohortKey, cohortsKey, invitesKey, membersKey, shareLinksKey } from '../lib/queryKeys';
import { httpStatus, isNetworkError } from '../lib/errors';
import { variantName } from '../lib/solutions';
import { timeAgo } from '../lib/timeAgo';
import { translate, useT } from '../i18n';
import { useAuth } from '../hooks/useAuth';
import { useToast } from './Toast';
import Modal from './Modal';
import ErrorState from './ErrorState';
import HelpTip from './HelpTip';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_DAYS = 7;
const AVATAR_TONES = 4;

type T = typeof translate;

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

/** Initials from the email's local part: ana.torres → AT, maria → MA. */
function initials(email: string): string {
  const local = email.split('@')[0] ?? '';
  const parts = local.split(/[._-]+/).filter(Boolean);
  const [first = '', second = ''] = parts;
  const letters = parts.length >= 2 ? first.charAt(0) + second.charAt(0) : local.slice(0, 2);
  return letters.toUpperCase() || '?';
}

/** Same email always gets the same avatar colour. */
function avatarTone(email: string): number {
  let hash = 0;
  for (const ch of email) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return (hash % AVATAR_TONES) + 1;
}

/** Role as the dialog words it. Owner, then the three grantable roles. */
function permissionLabel(role: Role, t: T): string {
  if (role === 'owner') return t('Owner');
  if (role === 'editor') return t('Can edit');
  if (role === 'commenter') return t('Can comment');
  return t('View only');
}

/** Current user first, then the owner, then everyone else by join date. */
function orderMembers(list: CohortMember[], meId: string | undefined): CohortMember[] {
  const rank = (m: CohortMember) => (m.teacher_id === meId ? 0 : m.role === 'owner' ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || new Date(a.joined_at).getTime() - new Date(b.joined_at).getTime());
}

function Avatar({ email }: { email: string }) {
  return (
    <span className={`share-cohort-avatar share-cohort-avatar--${avatarTone(email)}`} aria-hidden="true">{initials(email)}</span>
  );
}

function MailIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 6h16v12H4z" /><path d="M4 7l8 6 8-6" />
    </svg>
  );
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
    <div className="share-cohort-link-box">
      <div className="share-url-row">
        <input
          type="text"
          value={url}
          readOnly
          aria-label={t('Invite link for {email}', { email })}
          className="share-url-input"
          onFocus={(e) => e.target.select()}
        />
        <button type="button" className="btn btn-primary" onClick={handleCopy}>
          {copied ? t('Copied!') : t('Copy link')}
        </button>
      </div>
      <p className="form-hint">
        {t('Send this link yourself. It only works for {email} and expires in {days} days.', { email, days: INVITE_DAYS })}
      </p>
    </div>
  );
}

/** Inline "Are you sure?" shown under a row in place of its actions. */
function InlineConfirm({ message, actionLabel, danger, busy, onConfirm, onCancel }: {
  message: string; actionLabel: string; danger?: boolean; busy: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const t = useT();
  return (
    <div className="share-cohort-confirm" role="group" aria-label={message}>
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

export default function ShareCohortModal({ cohort, onClose }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const { teacher } = useAuth();
  const isOwner = cohort.my_role === 'owner';
  const cohortId = cohort.id;
  const uid = useId();
  const titleId = `${uid}-title`;
  const descId = `${uid}-desc`;
  const emailId = `${uid}-invite-email`;
  const permissionId = `${uid}-invite-permission`;
  const inviteErrId = `${uid}-invite-err`;
  const linksHeadId = `${uid}-links-head`;
  const cohortLabel = cohort.year ? `${cohort.name} ${cohort.year}` : cohort.name;

  // Which row action is awaiting confirmation: 'remove:<id>', 'transfer:<id>', 'revoke-invite:<id>', 'revoke-link:<id>', 'leave'.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<GrantableRole>('commenter');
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

  const members = orderMembers(membersQ.data ?? [], teacher?.id);
  const invites = invitesQ.data ?? [];
  const links = linksQ.data ?? [];

  function renderConfirm(key: string, props: Parameters<typeof InlineConfirm>[0] | null) {
    if (confirming !== key || !props) return null;
    return <div className="share-cohort-row-confirm"><InlineConfirm {...props} /></div>;
  }

  function renderMember(m: CohortMember) {
    const isMe = m.teacher_id === teacher?.id;
    const isOwnerRow = m.role === 'owner';
    const canManage = isOwner && !isOwnerRow;
    const removeKey = `remove:${m.teacher_id}`;
    const transferKey = `transfer:${m.teacher_id}`;
    const primary = isMe ? t('You') : m.email;
    const secondary = isMe && isOwner
      ? t('You created this cohort')
      : isMe
        ? [m.email, m.school_name].filter(Boolean).join(' · ')
        : m.school_name;

    return (
      <li key={m.teacher_id} className="share-cohort-row">
        <div className="share-cohort-row-main">
          <Avatar email={m.email} />
          <span className="share-cohort-row-text">
            <span className="share-cohort-row-primary">{primary}</span>
            {secondary && <span className="share-cohort-row-secondary">{secondary}</span>}
          </span>
          <span className="share-cohort-row-control">
            {canManage ? (
              <select
                className="share-cohort-select"
                value={m.role}
                aria-label={t('Permission for {email}', { email: m.email })}
                disabled={roleMutation.isPending}
                onChange={(e) => {
                  const v = e.target.value;
                  // Destructive choices ask first; the select snaps back to the current role because it is controlled.
                  if (v === 'transfer') setConfirming(transferKey);
                  else if (v === 'remove') setConfirming(removeKey);
                  else roleMutation.mutate({ teacherId: m.teacher_id, role: v as GrantableRole });
                }}
              >
                <option value="editor">{t('Can edit')}</option>
                <option value="commenter">{t('Can comment')}</option>
                <option value="viewer">{t('View only')}</option>
                <option disabled value="">──────────</option>
                <option value="transfer">{t('Make owner')}</option>
                <option value="remove">{t('Remove access')}</option>
              </select>
            ) : (
              <span className="share-cohort-role">{permissionLabel(m.role, t)}</span>
            )}
          </span>
        </div>
        {renderConfirm(removeKey, confirming === removeKey ? {
          message: t('Remove {email}? They lose access to this cohort.', { email: m.email }),
          actionLabel: t('Remove'), danger: true, busy: removeMutation.isPending,
          onConfirm: () => removeMutation.mutate(m.teacher_id), onCancel: () => setConfirming(null),
        } : null)}
        {renderConfirm(transferKey, confirming === transferKey ? {
          message: t('{email} becomes the owner. You become an editor: you can still edit students and rules, but only the owner can manage members, sharing or deleting the cohort.', { email: m.email }),
          actionLabel: t('Make owner'), busy: transferMutation.isPending,
          onConfirm: () => transferMutation.mutate(m.teacher_id), onCancel: () => setConfirming(null),
        } : null)}
      </li>
    );
  }

  function renderInvite(inv: PendingInvite) {
    const revokeKey = `revoke-invite:${inv.id}`;
    const resending = renewMutation.isPending && renewMutation.variables?.id === inv.id;
    return (
      <li key={inv.id} className="share-cohort-row share-cohort-row--pending">
        <div className="share-cohort-row-main">
          <span className="share-cohort-avatar share-cohort-avatar--invite" aria-hidden="true"><MailIcon /></span>
          <span className="share-cohort-row-text">
            <span className="share-cohort-row-primary">{inv.email}</span>
            <span className="share-cohort-row-secondary">
              {t('Invited {when} · {role}', { when: timeAgo(inv.created_at), role: permissionLabel(inv.role, t) })}
            </span>
          </span>
          <span className="share-cohort-row-control">
            <button
              type="button"
              className="share-cohort-action"
              aria-label={t('Resend invite to {email}', { email: inv.email })}
              onClick={() => renewMutation.mutate(inv)}
              disabled={renewMutation.isPending}
            >
              {resending ? t('Creating…') : t('Resend')}
            </button>
            <button
              type="button"
              className="share-cohort-action danger"
              aria-label={t('Cancel invite for {email}', { email: inv.email })}
              onClick={() => setConfirming(revokeKey)}
            >
              {t('Cancel')}
            </button>
          </span>
        </div>
        {renderConfirm(revokeKey, confirming === revokeKey ? {
          message: t('Revoke this invite? The link will stop working.'),
          actionLabel: t('Revoke'), danger: true, busy: revokeInviteMutation.isPending,
          onConfirm: () => revokeInviteMutation.mutate(inv.id), onCancel: () => setConfirming(null),
        } : null)}
      </li>
    );
  }

  return (
    <Modal
      labelledBy={titleId}
      describedBy={descId}
      onClose={onClose}
      dirty={!!inviteEmail}
      busy={busy}
      className="share-cohort-modal"
    >
      <div className="share-cohort-head">
        <div className="share-cohort-head-text">
          <h2 id={titleId} className="share-cohort-title">{t('Share «{name}»', { name: cohortLabel })}</h2>
          <p id={descId} className="share-cohort-sub">
            {isOwner
              ? t('Invite colleagues by email. They need a Kid Splitter account; the invite link explains how to create one.')
              : t('Everyone below can see this cohort. Only the owner can add or remove people.')}
          </p>
        </div>
        <button type="button" className="share-cohort-close" aria-label={t('Close')} onClick={onClose}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      {/* Owner: invite row, with the link box directly under it */}
      {isOwner && (
        <section aria-label={t('Invite')}>
          <form onSubmit={handleInvite} noValidate className="share-cohort-invite">
            <div className="form-field share-cohort-invite-email">
              <span className="share-cohort-label-row">
                <label className="form-label" htmlFor={emailId}>{t('Email')}</label>
                <HelpTip text={t('They join only after they sign in with this email address and open the link.')} />
              </span>
              <input
                id={emailId}
                type="email"
                className="share-cohort-input"
                value={inviteEmail}
                placeholder={t('you@school.edu')}
                onChange={(e) => { setInviteEmail(e.target.value); setInviteError(''); }}
                disabled={inviteMutation.isPending}
                aria-invalid={!!inviteError}
                aria-describedby={inviteError ? inviteErrId : undefined}
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor={permissionId}>{t('Permission')}</label>
              <select
                id={permissionId}
                className="share-cohort-input"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as GrantableRole)}
                disabled={inviteMutation.isPending}
              >
                <option value="editor">{t('Can edit')}</option>
                <option value="commenter">{t('Can comment')}</option>
                <option value="viewer">{t('View only')}</option>
              </select>
            </div>
            <button type="submit" className="btn btn-primary share-cohort-invite-btn" disabled={inviteMutation.isPending}>
              {inviteMutation.isPending ? t('Creating…') : t('Invite')}
            </button>
          </form>
          {inviteError && <span id={inviteErrId} className="form-error" role="alert">{inviteError}</span>}
          {shownLink && (
            <div style={{ marginTop: 12 }}>
              <LinkBox url={shownLink.url} email={shownLink.email} onCopied={() => setClipboardFailed(true)} />
              {clipboardFailed && <p className="form-hint" role="status">{t('Copy the link above.')}</p>}
            </div>
          )}
        </section>
      )}

      {/* People: members first, then pending invites (owner only) */}
      <section className="share-cohort-section" aria-label={t('Members')}>
        {membersQ.isLoading && <div className="spinner" />}
        {membersQ.isError && !membersQ.data && (
          <ErrorState message={actionError(membersQ.error, 'We couldn’t load the members.')} onRetry={() => membersQ.refetch()} retrying={membersQ.isRefetching} compact />
        )}
        {membersQ.data && (
          <ul className="share-cohort-list">
            {members.map(renderMember)}
            {isOwner && invites.map(renderInvite)}
          </ul>
        )}
        {isOwner && invitesQ.isError && !invitesQ.data && (
          <ErrorState message={actionError(invitesQ.error, 'We couldn’t load the invites.')} onRetry={() => invitesQ.refetch()} retrying={invitesQ.isRefetching} compact />
        )}
      </section>

      {isOwner && (
        <div className="share-cohort-notice">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16v.5" />
          </svg>
          <span>{t('People you invite will see the full names, gender and tags of every student in this cohort. You can remove their access at any time.')}</span>
        </div>
      )}

      {/* Owner: public links, hidden when there are none */}
      {isOwner && linksQ.isError && !linksQ.data && (
        <ErrorState message={actionError(linksQ.error, 'We couldn’t load the links.')} onRetry={() => linksQ.refetch()} retrying={linksQ.isRefetching} compact />
      )}
      {isOwner && links.length > 0 && (
        <section className="share-cohort-section" aria-labelledby={linksHeadId}>
          <h3 id={linksHeadId} className="caps-label share-cohort-section-head">
            {t('Public links')}
            <HelpTip text={t('Anyone with the link can see it without signing in. Only you can see or revoke these links.')} />
          </h3>
          <ul className="share-cohort-list">
            {links.map((l) => {
              const revokeKey = `revoke-link:${l.solution_id}`;
              return (
                <li key={l.solution_id} className="share-cohort-row">
                  <div className="share-cohort-row-main">
                    <span className="share-cohort-row-text">
                      <span className="share-cohort-row-primary">{variantName(l.label)}</span>
                    </span>
                    <span className="share-cohort-row-control">
                      {confirming !== revokeKey && (
                        <button type="button" className="share-cohort-action danger" onClick={() => setConfirming(revokeKey)}>{t('Revoke')}</button>
                      )}
                    </span>
                  </div>
                  {renderConfirm(revokeKey, confirming === revokeKey ? {
                    message: t('Revoking this link will immediately prevent anyone from accessing it.'),
                    actionLabel: t('Revoke'), danger: true, busy: revokeLinkMutation.isPending,
                    onConfirm: () => revokeLinkMutation.mutate(l.solution_id), onCancel: () => setConfirming(null),
                  } : null)}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Footer: what the selected permission means (owner) or leave link (others) */}
      <div className="share-cohort-footer">
        {isOwner ? (
          <p className="share-cohort-footer-hint">
            <strong>{permissionLabel(inviteRole, t)}</strong>
            {': '}
            {inviteRole === 'editor' && t('changes students and rules and generates class lists.')}
            {inviteRole === 'commenter' && t('sees everything and leaves comments, but changes nothing.')}
            {inviteRole === 'viewer' && t('sees everything but changes nothing.')}
          </p>
        ) : confirming === 'leave' ? (
          <InlineConfirm
            message={t('Leave {name}? You will lose access. The owner can invite you again.', { name: cohort.name })}
            actionLabel={t('Leave cohort')} danger busy={leaveMutation.isPending}
            onConfirm={() => leaveMutation.mutate()} onCancel={() => setConfirming(null)}
          />
        ) : (
          <button type="button" className="btn btn-ghost share-cohort-leave" onClick={() => setConfirming('leave')}>
            {t('Leave cohort')}
          </button>
        )}
        <button type="button" className="btn btn-secondary share-cohort-done" onClick={onClose}>{t('All set')}</button>
      </div>
    </Modal>
  );
}
