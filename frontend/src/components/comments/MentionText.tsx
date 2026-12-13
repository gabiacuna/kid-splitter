import { Fragment } from 'react';
import type { CommentPerson } from '../../lib/types';
import { localPart } from '../../lib/comments';

// "@ana.torres" style tokens. A trailing dot is sentence punctuation, not part of the name.
const TOKEN = /(@[\w-]+(?:\.[\w-]+)*)/g;

/**
 * A comment body as plain text. Only "@name" tokens that match a mention get highlighted;
 * everything else stays text. Never HTML: the body is split into React nodes.
 */
export default function MentionText({ text, mentions }: { text: string; mentions: CommentPerson[] }) {
  const known = new Set(mentions.map((m) => localPart(m.email)));
  return (
    <>
      {text.split(TOKEN).map((part, i) => (
        known.has(part.slice(1)) && part.startsWith('@')
          ? <span key={i} className="mention">{part}</span>
          : <Fragment key={i}>{part}</Fragment>
      ))}
    </>
  );
}
