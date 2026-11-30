import { it, expect } from 'vitest';
import { roomOpenLandsOnTail, scrollFollowOnArrival } from './room-scroll-follow';

it.each([null, 'previous'])('holds an unpinned opening or arrival (%s)', previousNewestId => {
  expect(scrollFollowOnArrival({ previousNewestId, nextNewestId: 'newest', isPinnedToTail: false,
    isUserDragging: false, openLandsOnTail: false })).toBe('hold');
});

it('requests a tail scroll on cold open for both phone and desktop chronological transcripts', () => {
  expect(roomOpenLandsOnTail({ desktopTranscript: false })).toBe(false);
  expect(roomOpenLandsOnTail({ desktopTranscript: true })).toBe(false);
  expect(scrollFollowOnArrival({
    previousNewestId: null,
    nextNewestId: 'newest',
    isPinnedToTail: true,
    isUserDragging: false,
    openLandsOnTail: roomOpenLandsOnTail({ desktopTranscript: false }),
  })).toBe('scroll');
});
