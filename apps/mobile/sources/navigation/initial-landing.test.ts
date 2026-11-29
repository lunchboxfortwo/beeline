import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { afterContentReady } from './initial-landing';

const frames = new Map<number, () => void>();
let nextFrame = 0;

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (draw: () => void) => {
    frames.set(++nextFrame, draw);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
});

afterEach(() => {
  frames.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function drawFrames() {
  for (const [id, draw] of [...frames]) {
    frames.delete(id);
    draw();
  }
}

it.each(['loaded', 'failed'])('reveals first content after fonts have %s and the frame is drawn', async (result) => {
  let settle!: () => void;
  const fonts = new Promise<void>((resolve, reject) => {
    settle = result === 'loaded' ? resolve : () => reject(new Error('Unable to load font'));
  });
  const reveal = vi.fn();
  afterContentReady(reveal, fonts);
  drawFrames();
  drawFrames();
  expect(reveal).not.toHaveBeenCalled();

  settle();
  await Promise.resolve();
  expect(reveal).toHaveBeenCalledOnce();
});

it('still waits for the content frame when fonts are ready first', async () => {
  const reveal = vi.fn();
  afterContentReady(reveal, Promise.resolve());
  await Promise.resolve();
  expect(reveal).not.toHaveBeenCalled();
  drawFrames();
  drawFrames();
  expect(reveal).toHaveBeenCalledOnce();
});

it('cancels the pending reveal when the root unmounts', async () => {
  const reveal = vi.fn();
  const cancel = afterContentReady(reveal, Promise.resolve());
  cancel();
  await Promise.resolve();
  drawFrames();
  drawFrames();
  expect(reveal).not.toHaveBeenCalled();
});

it('keeps the existing first frame behavior when there is no font gate', () => {
  const reveal = vi.fn();
  afterContentReady(reveal);
  drawFrames();
  drawFrames();
  expect(reveal).toHaveBeenCalledOnce();
});

it('reveals after a bounded wait and ignores a late font load', async () => {
  vi.useFakeTimers();
  let settle!: () => void;
  const fonts = new Promise<void>((resolve) => { settle = resolve; });
  const reveal = vi.fn();
  afterContentReady(reveal, fonts);
  drawFrames();
  drawFrames();
  expect(reveal).not.toHaveBeenCalled();

  vi.advanceTimersByTime(1500);
  expect(reveal).toHaveBeenCalledOnce();
  settle();
  await Promise.resolve();
  expect(reveal).toHaveBeenCalledOnce();
});

it('keeps waiting for the first draw if the font wait expires first', () => {
  vi.useFakeTimers();
  const reveal = vi.fn();
  afterContentReady(reveal, new Promise(() => {}));
  vi.advanceTimersByTime(1500);
  expect(reveal).not.toHaveBeenCalled();
  drawFrames();
  drawFrames();
  expect(reveal).toHaveBeenCalledOnce();
});

it('cancels the font timeout even if content has drawn', () => {
  vi.useFakeTimers();
  const reveal = vi.fn();
  const cancel = afterContentReady(reveal, new Promise(() => {}));
  drawFrames();
  drawFrames();
  cancel();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(1500);
  expect(reveal).not.toHaveBeenCalled();
});
