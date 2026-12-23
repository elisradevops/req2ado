import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useAnnouncement } from './useAnnouncement';

describe('useAnnouncement', () => {
  describe('announcement', () => {
    it('starts empty and holds a plain message', () => {
      const { result } = renderHook(() => useAnnouncement());
      expect(result.current.announcement).toBe('');
      act(() => result.current.setAnnouncement('Accepted. 2 left.'));
      expect(result.current.announcement).toBe('Accepted. 2 left.');
    });

    it('announceAgain alternates a trailing zero-width space so an identical message is re-spoken', () => {
      const { result } = renderHook(() => useAnnouncement());
      act(() => result.current.announceAgain('Still saving. Try again.'));
      const first = result.current.announcement;
      act(() => result.current.announceAgain('Still saving. Try again.'));
      const second = result.current.announcement;
      act(() => result.current.announceAgain('Still saving. Try again.'));
      const third = result.current.announcement;
      expect(first).not.toBe(second);
      expect(second).not.toBe(third);
      expect(third).toBe(first);
      for (const text of [first, second, third]) {
        expect(text.replace('\u200b', '')).toBe('Still saving. Try again.');
      }
    });

    it('announceAgain after a direct setAnnouncement of the same text still changes it, by a trailing U+200B', () => {
      const { result } = renderHook(() => useAnnouncement());
      const message = 'Still saving. Try again.';
      // An earlier announceAgain must not leave a hidden flip state behind that a later direct set can collide with.
      act(() => result.current.announceAgain(message));
      act(() => result.current.setAnnouncement(message));
      act(() => result.current.announceAgain(message));
      expect(result.current.announcement).not.toBe(message);
      expect(result.current.announcement).toBe(`${message}\u200b`);
      expect(result.current.announcement.charCodeAt(message.length)).toBe(0x200b);
      // A second repeat comes back to the plain text.
      act(() => result.current.announceAgain(message));
      expect(result.current.announcement).toBe(message);
    });
  });
});
