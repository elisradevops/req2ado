import { useState } from 'react';

// The live-region text of the review flow (decision 10 removed the page queue's U-key undo slot that also lived here).
export function useAnnouncement() {
  const [announcement, setAnnouncement] = useState('');
  // A live region only speaks when its text changes, so repeating the text now showing appends an
  // invisible U+200B (zero-width space); the next repeat drops it again. Spoken text is unchanged.
  // Decided from the current text, so it also holds after a direct setAnnouncement of the same message.
  function announceAgain(message: string): void {
    setAnnouncement((previous) => (previous === message ? `${message}​` : message));
  }
  return { announcement, setAnnouncement, announceAgain };
}
