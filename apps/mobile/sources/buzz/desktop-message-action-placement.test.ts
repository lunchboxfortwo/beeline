import { expect, it } from 'vitest';
import { findDesktopMessageActionPosition, findPositionOutsideTranscript } from './desktop-message-action-placement';

const viewport = { left: 300, top: 114, right: 1440, bottom: 496 };

it('fits a wrapped toolbar beside a tall fence that fills the viewport vertically', () => {
  const row = { left: 526, top: 117, right: 1214, bottom: 851 };
  const controls = [{ left: 526, top: 117, right: 1214, bottom: 851 }];
  expect(findDesktopMessageActionPosition(row, viewport, controls, { width: 266, height: 46 })).toBeUndefined();
  expect(findDesktopMessageActionPosition(row, viewport, controls, { width: 222, height: 90 }))
    .toEqual({ left: 1214, top: 117 });
});

it('rejects the otherwise clear slot below a short fence when the next fence has Copy there', () => {
  const row = { left: 526, top: 117, right: 1214, bottom: 156 };
  const copy = { left: 1110, top: 125, right: 1210, bottom: 152 };
  const nextCopy = { left: 1161, top: 163, right: 1210, bottom: 190 };
  const size = { width: 266, height: 46 };
  expect(findDesktopMessageActionPosition(row, viewport, [copy], size)).toEqual({ left: 948, top: 152 });
  expect(findDesktopMessageActionPosition(row, viewport, [copy, nextCopy], size)).toEqual({ left: 895, top: 152 });
});

it('finds room above a compact transcript clear of the pane controls', () => {
  const pane = { left: 300, top: 114, right: 1024, bottom: 256 };
  const windowBounds = { left: 0, top: 0, right: 1024, bottom: 360 };
  // DOMRect exposes its coordinates on the prototype.
  const row = Object.create({ left: 318, top: 117, right: 1006, bottom: 851 });
  const controls = [{ left: 960, top: 0, right: 1024, bottom: 114 }];
  expect(findPositionOutsideTranscript(row, pane, windowBounds, controls, { width: 266, height: 46 }))
    .toEqual({ left: 694, top: 68 });
});
