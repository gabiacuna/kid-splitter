import { Fragment } from 'react';
import type { CommentPerson } from '../../lib/types';
import { displayName } from '../../lib/avatars';
import { escapeRegExp } from '../../lib/comments';

/**
 * A comment body as plain text. Only "@Name" tokens for people in `mentions` get highlighted;
 * everything else stays text. Never HTML: the body is split into React nodes.
 */
export default function MentionText({ text, mentions }: { text: string; mentions: CommentPerson[] }) {
  const names = [...new Set(mentions.map((m) => displayName(m)))].sort((a, b) => b.length - a.length);
  if (names.length === 0) return <>{text}</>;
  // The capture group keeps each matched "@Name" in the split result (odd indices).
  const token = new RegExp(`(@(?:${names.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_-]))`, 'u');
  return (
    <>
      {text.split(token).map((part, i) => (
        i % 2 === 1
          ? <span key={i} className="mention">{part}</span>
          : <Fragment key={i}>{part}</Fragment>
      ))}
    </>
  );
}
