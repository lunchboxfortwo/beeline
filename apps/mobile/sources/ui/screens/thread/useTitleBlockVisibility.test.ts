import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
import { Platform } from 'react-native';
import { createTranscriptPositions } from '@/buzz/transcript-positions';
import { HEADER_SCROLL_THRESHOLD, headerRevealAfterScroll, useTitleBlockVisibility } from './useTitleBlockVisibility';

it('follows direction anywhere, including a scroll up close to the newest message', () => {
  expect(headerRevealAfterScroll(false, 450, 460)).toBe(true);
  expect(headerRevealAfterScroll(true, 460, 400)).toBe(false);
  expect(headerRevealAfterScroll(false, 400, 410)).toBe(true);
  expect(headerRevealAfterScroll(false, 0, 10)).toBe(true);
  expect(headerRevealAfterScroll(true, 10, 0)).toBe(false);
});

it('keeps visibility on the first observation, stationary frames and small reverse moves', () => {
  for (const shown of [false, true]) {
    expect(headerRevealAfterScroll(shown, null, 450)).toBe(shown);
    expect(headerRevealAfterScroll(shown, 450, 450)).toBe(shown);
    expect(headerRevealAfterScroll(shown, 450, 450.5)).toBe(shown);
    expect(headerRevealAfterScroll(shown, 450, 449.5)).toBe(shown);
    expect(headerRevealAfterScroll(shown, 450, 450 + HEADER_SCROLL_THRESHOLD)).toBe(shown);
    expect(headerRevealAfterScroll(shown, 450, 450 - HEADER_SCROLL_THRESHOLD)).toBe(shown);
  }
});

afterEach(() => { vi.unstubAllGlobals(); Platform.OS = 'android'; });

type Frame = (cb: (x: number, y: number, width: number, height: number) => void) => void;

function mount(positions?: Parameters<typeof useTitleBlockVisibility>[1], geometry?: {
  block(expanded: boolean): number; header(expanded: boolean): number;
}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let current!: ReturnType<typeof useTitleBlockVisibility>;
  let renders = 0;
  let top = -200;
  function Header() {
    current = useTitleBlockVisibility(true, positions);
    renders++;
    return null;
  }
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(React.createElement(Header)); });
  // The real title block stays at the oldest end of the transcript.
  const block: Frame = (cb) => cb(0, geometry ? geometry.block(current.expanded) : top, 390, 120);
  const header: Frame = (cb) => cb(0, 0, 390, geometry ? geometry.header(current.expanded) : 50);
  const measureBlock = vi.fn(block);
  const measureBar = vi.fn(header);
  current.blockRef.current = { measureInWindow: measureBlock } as never;
  current.barRef.current = { measureInWindow: measureBar } as never;
  act(() => current.onBarLayout());
  return {
    get current() { return current; },
    get measurements() { return measureBlock.mock.calls.length + measureBar.mock.calls.length; },
    get renders() { return renders; },
    showTop() { top = 50; act(() => current.onBlockLayout()); },
    unmount() { act(() => tree.unmount()); },
  };
}

it.each(['android', 'web'] as const)('%s inverted list: reverses in mid-transcript, ignores anchoring, and never renders for unchanged scroll frames', (platform) => {
  Platform.OS = platform;
  const positions = createTranscriptPositions();
  const header = mount(positions);
  const scroll = (offset: number, reader = true) => act(() => positions.observeScroll({
    contentOffset: { y: offset }, contentSize: { height: 4000 }, layoutMeasurement: { height: 600 },
  }, reader));
  const layoutMeasurements = header.measurements;
  scroll(400);
  expect(header.current.expanded).toBe(false);
  scroll(410);
  expect(header.current.expanded).toBe(true);
  const shownRenders = header.renders;
  for (let offset = 420; offset <= 600; offset += 10) scroll(offset);
  expect(header.renders).toBe(shownRenders);
  scroll(590);
  expect(header.current.expanded).toBe(false);
  const hiddenRenders = header.renders;
  for (let offset = 580; offset >= 400; offset -= 10) scroll(offset);
  expect(header.renders).toBe(hiddenRenders);
  scroll(800, false); // A layout/anchoring move is not a reader gesture.
  expect(header.current.expanded).toBe(false);
  scroll(790);
  expect(header.current.expanded).toBe(false);
  scroll(800);
  expect(header.current.expanded).toBe(true);
  scroll(200, false);
  expect(header.current.expanded).toBe(true);
  expect(header.measurements).toBe(layoutMeasurements);
  header.showTop();
  expect(header.current.collapsed).toBe(false);
  expect(header.current.expanded).toBe(false); // The original title block is visible instead.
  const topRenders = header.renders;
  scroll(210);
  scroll(220);
  expect(header.renders).toBe(topRenders);
  header.unmount();
});

it.each(['android', 'web'] as const)('%s: one slow scroll changes the header once each way, though the full header moves the block and the viewport', (platform) => {
  Platform.OS = platform;
  const positions = createTranscriptPositions();
  const full = 120; // The full header's height under the bar.
  let reader = 0; // How far the reader has scrolled toward older messages.
  // The block sits just above the bar's bottom edge. The full header grows
  // the header and pushes the transcript, block included, down by its height.
  const header = mount(positions, {
    block: (expanded) => -150 + reader + (expanded ? full : 0),
    header: (expanded) => 50 + (expanded ? full : 0),
  });
  const changes = { expanded: 0, collapsed: 0 };
  let seen = { expanded: header.current.expanded, collapsed: header.current.collapsed };
  const frame = () => {
    // The shrunken viewport moves the tail offset by the full header's height.
    const expanded = header.current.expanded;
    act(() => positions.observeScroll({
      contentOffset: { y: 1000 + reader + (expanded ? full : 0) },
      contentSize: { height: 4000 }, layoutMeasurement: { height: expanded ? 600 - full : 600 },
    }));
    if (header.current.expanded !== seen.expanded) changes.expanded++;
    if (header.current.collapsed !== seen.collapsed) changes.collapsed++;
    seen = { expanded: header.current.expanded, collapsed: header.current.collapsed };
  };
  frame();
  expect(header.current.collapsed).toBe(true);
  // A slow scroll toward older messages, with the small reverse moves of a fling.
  for (let step = 1; step <= 50; step++) {
    reader += step % 5 === 0 ? -4 : 2;
    frame();
  }
  expect(header.current.expanded).toBe(true);
  expect(changes).toEqual({ expanded: 1, collapsed: 0 });
  for (let step = 1; step <= 50; step++) {
    reader += step % 5 === 0 ? 4 : -2;
    frame();
  }
  expect(header.current.expanded).toBe(false);
  expect(changes).toEqual({ expanded: 2, collapsed: 0 });
  header.unmount();
});

it.each(['android', 'web'] as const)('%s: a full header that re-pins the list to its newest message does not read as a scroll back', (platform) => {
  Platform.OS = platform;
  const positions = createTranscriptPositions();
  let reader = 0; // How far the reader has scrolled from the newest message.
  const header = mount(positions, { block: () => -5000, header: (expanded) => 50 + (expanded ? 72 : 0) });
  let shown = header.current.expanded;
  let changes = 0;
  const frame = () => {
    act(() => positions.observeScroll({
      contentOffset: { y: reader }, contentSize: { height: 9000 },
      layoutMeasurement: { height: header.current.expanded ? 528 : 600 },
    }));
    if (header.current.expanded !== shown) {
      changes++;
      shown = header.current.expanded;
      // The resized list keeps its newest message in place: offset back to 0.
      reader = 0;
      frame();
    }
  };
  frame();
  for (let step = 1; step <= 30; step++) {
    reader += 3;
    frame();
  }
  expect(header.current.expanded).toBe(true);
  expect(changes).toBe(1);
  header.unmount();
});

it.each(['android', 'web'] as const)('%s: sustained subpixel scrolling adds up and changes the header each way', (platform) => {
  Platform.OS = platform;
  const positions = createTranscriptPositions();
  const header = mount(positions);
  let offset = 400;
  const scroll = () => act(() => positions.observeScroll({
    contentOffset: { y: offset }, contentSize: { height: 4000 }, layoutMeasurement: { height: 600 },
  }));
  scroll();
  // Half-point steps: the scrubber's position only moves every few frames.
  for (let step = 0; step < 40; step++) { offset += 0.5; scroll(); }
  expect(header.current.expanded).toBe(true);
  for (let step = 0; step < 40; step++) { offset -= 0.5; scroll(); }
  expect(header.current.expanded).toBe(false);
  header.unmount();
});

it.each(['android', 'web'] as const)('%s: an older page landing, and the offset correction after it, do not read as a scroll back', (platform) => {
  Platform.OS = platform;
  const positions = createTranscriptPositions();
  const header = mount(positions);
  let content = 9400;
  let offset = 8400;
  const scroll = () => act(() => positions.observeScroll({
    contentOffset: { y: offset }, contentSize: { height: content }, layoutMeasurement: { height: 600 },
  }));
  scroll();
  for (let step = 0; step < 5; step++) { offset += 6; scroll(); }
  expect(header.current.expanded).toBe(true);
  content = 11200; // The page lands; the list settles its offset a frame later.
  scroll();
  offset -= 136;
  scroll();
  expect(header.current.expanded).toBe(true);
  offset += 6;
  scroll();
  expect(header.current.expanded).toBe(true);
  header.unmount();
});

it('web: captured transcript scrolls reverse immediately, taps expand, and listeners clean up', () => {
  Platform.OS = 'web';
  const listeners = new Set<(event: Event) => void>();
  vi.stubGlobal('window', {
    addEventListener: (_type: string, listener: (event: Event) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: Event) => void) => listeners.delete(listener),
  });
  const header = mount();
  const node = { scrollHeight: 4000, clientHeight: 600, scrollTop: 2500,
    getAttribute: () => 'chat-messages' };
  const scroll = (top: number) => act(() => {
    node.scrollTop = top;
    listeners.forEach(listener => listener({ target: node } as unknown as Event));
  });
  scroll(2500);
  scroll(2490);
  expect(header.current.expanded).toBe(true);
  const shownRenders = header.renders;
  for (let top = 2480; top >= 2300; top -= 10) scroll(top);
  expect(header.renders).toBe(shownRenders);
  // Expanding the header shrinks the viewport; arriving history grows content.
  // Neither is reader movement, even on the first downward scroll afterward.
  node.clientHeight = 400;
  node.scrollHeight = 4400;
  scroll(2310);
  expect(header.current.expanded).toBe(false);
  act(() => header.current.expand());
  expect(header.current.expanded).toBe(true);
  scroll(2320);
  expect(header.current.expanded).toBe(false);
  header.showTop();
  expect(header.current.collapsed).toBe(false);
  header.unmount();
  expect(listeners.size).toBe(0);
});
