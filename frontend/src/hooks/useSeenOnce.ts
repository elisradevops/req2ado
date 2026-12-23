import { useCallback, useEffect, useRef, useState } from 'react';

// True from the first moment the element is on screen (IntersectionObserver), and it stays true: a lazily fetched picture is fetched once,
// as its row scrolls into view, never for every row at once. Without IntersectionObserver it never turns true (the caller keeps its glyph).
export function useSeenOnce<T extends Element>(): [(element: T | null) => void, boolean] {
  const [seen, setSeen] = useState(false);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const ref = useCallback(
    (element: T | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      if (!element || seen || typeof IntersectionObserver === 'undefined') return;
      const observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setSeen(true);
          observer.disconnect();
        }
      });
      observer.observe(element);
      observerRef.current = observer;
    },
    [seen],
  );
  useEffect(() => () => observerRef.current?.disconnect(), []);
  return [ref, seen];
}
