import { Fragment } from 'react';
import type { CommentPerson } from '../../lib/types';
import { avatarTone, displayName } from '../../lib/avatars';
import { escapeRegExp } from '../../lib/comments';
import { useT } from '../../i18n';

/**
 * A comment body as plain text. Each "@Name" that matches someone in `mentions` is highlighted in
 * that person's colour, with their email on hover. Two people can share a name: the first
 * "@Name" in the text goes to the first mention with that name, the next to the next, and so on.
 * Never HTML: the body is split into React nodes.
 */
export default function MentionText({ text, mentions }: { text: string; mentions: CommentPerson[] }) {
  const t = useT();
  if (mentions.length === 0) return <>{text}</>;

  const byName = new Map<string, CommentPerson[]>();
  for (const m of mentions) {
    const name = displayName(m);
    byName.set(name, [...(byName.get(name) ?? []), m]);
  }
  // Longest names first, so "@Ana Torres" wins over "@Ana". The lookahead stops "@Ana" matching "@Anabel".
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const token = new RegExp(`(@(?:${names.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_-]))`, 'u');

  const seen = new Map<string, number>();
  return (
    <>
      {text.split(token).map((part, i) => {
        // Odd indices are the captured "@Name" tokens.
        if (i % 2 === 0) return <Fragment key={i}>{part}</Fragment>;
        const name = part.slice(1);
        const occurrence = seen.get(name) ?? 0;
        seen.set(name, occurrence + 1);
        const person = byName.get(name)?.[occurrence];
        if (!person) return <Fragment key={i}>{part}</Fragment>;
        return (
          <span
            key={i}
            className={`mention presence-tone-${avatarTone(person.email)}`}
            title={person.email}
            aria-label={t('Mention of {name} ({email})', { name, email: person.email })}
          >
            {part}
          </span>
        );
      })}
    </>
  );
}
