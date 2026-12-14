import { useT } from '../i18n';
import { initials } from '../lib/avatars';
import type { Person } from '../hooks/useCohortChannel';

/** One person's initials in their colour (`presence-tone-N` sets --presence). */
export function PersonAvatar({ person, size = 'md' }: { person: Pick<Person, 'email' | 'displayName' | 'tone' | 'name' | 'isMe'>; size?: 'sm' | 'md' }) {
  const t = useT();
  const label = person.isMe ? t('{name} (you)', { name: person.name }) : person.name;
  return (
    <span className={`presence-avatar presence-tone-${person.tone}${size === 'sm' ? ' is-small' : ''}`} title={label} aria-label={label} role="img">
      {initials({ display_name: person.displayName, email: person.email })}
    </span>
  );
}

/** Header: the other people with the cohort open right now, and how many (you're not listed). */
export function PresenceStack({ people }: { people: Person[] }) {
  const t = useT();
  if (people.length === 0) return null;
  const n = people.length;
  return (
    <div className="presence-header">
      <div className="presence-stack">
        {people.map((p) => <PersonAvatar key={p.teacherId} person={p} />)}
      </div>
      <span className="presence-count">
        {n === 1 ? t('{n} other person in this cohort now', { n }) : t('{n} other people in this cohort now', { n })}
      </span>
    </div>
  );
}

/** Subtle note when Realtime is down: the page still works on polling. */
export function LiveUnavailableHint() {
  const t = useT();
  return <span className="live-hint" role="note">{t('Live updates unavailable')}</span>;
}
