import { describe, expect, it } from 'vitest';

import { createDoubleTapDetector, toggleDoubleTapZoom } from './image-zoom';

const frame = { width: 400, height: 300 };
const at = (x: number, y: number, time: number) => ({ x, y, at: time });

describe('double-tap zoom', () => {
  it('zooms a fitted image to 2x about the tapped point and returns to fitted', () => {
    const zoomed = toggleDoubleTapZoom({ scale: 1, x: 0, y: 0 }, { x: 100, y: 0 }, frame);
    // The tapped point, 100 right of centre, stays under the finger.
    expect(zoomed).toEqual({ scale: 2, x: -100, y: 0 });
    expect(toggleDoubleTapZoom(zoomed, { x: 0, y: 0 }, frame)).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it('counts two quick taps in one spot, and only those', () => {
    const tap = (detector: ReturnType<typeof createDoubleTapDetector>, x: number, time: number, hold = 50, move = 0) => {
      detector.start(1, at(x, 100, time));
      return detector.end(0, at(x + move, 100, time + hold));
    };
    const quick = createDoubleTapDetector();
    expect(tap(quick, 100, 0)).toBe(false);
    expect(tap(quick, 105, 150)).toBe(true);
    // A third tap starts a new pair.
    expect(tap(quick, 105, 300)).toBe(false);

    const slowGap = createDoubleTapDetector();
    tap(slowGap, 100, 0);
    expect(tap(slowGap, 100, 600)).toBe(false);

    const farApart = createDoubleTapDetector();
    tap(farApart, 100, 0);
    expect(tap(farApart, 200, 150)).toBe(false);

    // A long press and a swipe are not taps.
    const press = createDoubleTapDetector();
    tap(press, 100, 0);
    expect(tap(press, 100, 150, 500)).toBe(false);
    const drag = createDoubleTapDetector();
    tap(drag, 100, 0);
    expect(tap(drag, 100, 150, 50, 60)).toBe(false);
  });

  it('never fires during a pinch or after the system cancels the touch', () => {
    const pinch = createDoubleTapDetector();
    pinch.start(1, at(100, 100, 0));
    pinch.end(0, at(100, 100, 50));
    pinch.start(1, at(100, 100, 150));
    pinch.start(2, at(100, 100, 160));
    expect(pinch.end(1, at(100, 100, 200))).toBe(false);
    expect(pinch.end(0, at(100, 100, 210))).toBe(false);

    const cancelled = createDoubleTapDetector();
    cancelled.start(1, at(100, 100, 0));
    cancelled.end(0, at(100, 100, 50));
    cancelled.cancel();
    cancelled.start(1, at(100, 100, 150));
    expect(cancelled.end(0, at(100, 100, 200))).toBe(false);
  });
});
