import { useState } from 'react';

// A finding's own words. One that lists many rows or codes is shown short, so it does not push everything else off the screen.
const SHORT = 260;

export function NoteText({ text }: { text: string }): React.ReactElement {
  const [all, setAll] = useState(false);
  const long = text.length > SHORT;
  return (
    <>
      {long && !all ? `${text.slice(0, SHORT).trimEnd()}… ` : `${text} `}
      {long && (
        <button type="button" aria-expanded={all} className="text-action underline underline-offset-2" onClick={() => setAll(!all)}>
          {all ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  );
}
