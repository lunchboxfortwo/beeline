import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ active: true, width: 1280, stored: undefined as number | undefined, save: vi.fn(), pan: null as any }));
vi.mock('./buzz/ToolRunInspector', () => ({ ToolRunInspector: 'ToolRunInspector' }));
vi.mock('@/ui/grammar-root', () => ({ PaneResizer: 'PaneResizer' }));
vi.mock('tamagui', async () => { const R = await import('react'); return { YStack: (p: any) => R.createElement('YStack', p, p.children) }; });
vi.mock('react-native', () => ({ Platform: { OS: 'web' }, PanResponder: { create: (handlers: any) => { fixture.pan = handlers; return { panHandlers: handlers }; } } }));
vi.mock('@/buzz/desktop-layout-state', () => ({ useDesktopLayout: () => ({ availableWidth: fixture.width }) }));
vi.mock('@/buzz/use-surface-focus', () => ({ useSurfaceFocus: () => fixture.active }));
vi.mock('@/buzz/desktop-workbench-state', async original => ({ ...await original<object>(), initialViewerWidth: () => fixture.stored, saveDesktopViewerWidth: async (n: number) => { fixture.stored = n; fixture.save(n); } }));
vi.mock('@/components/buzz/DesktopArtifactPane', async () => { const R = await import('react'); return { DesktopArtifactPane: (p: any) => R.createElement('ArtifactViewer', p) }; });
vi.mock('@/components/buzz/ComputerSession', async () => { const R = await import('react'); return { ComputerSessionViewer: (p: any) => R.createElement('BrowserViewer', p) }; });
import { DesktopRoomInspector } from './DesktopRoomInspector';
import type { DesktopWorkPaneContent } from '@/buzz/desktop-workbench-state';
const roomId = 'room';
const artifact = { kind: 'artifact', artifact: { attachment: { id: 'file', name: 'report.html', mimeType: 'text/html', size: 1, url: '/file' } } } as DesktopWorkPaneContent;
const image = { kind: 'artifact', artifact: { attachment: { id: 'image', name: 'photo.png', mimeType: 'image/png', size: 1, url: '/image' } } } as DesktopWorkPaneContent;
const computer = { kind: 'computer', session: { id: 'browser', agentHandle: 'agent' } } as DesktopWorkPaneContent;
let tree: ReactTestRenderer;
async function render(content = artifact) { await act(async () => { tree = create(<DesktopRoomInspector roomId={roomId} content={content} onClose={vi.fn()} />); }); }
const pane = () => tree.root.findByProps({ testID: 'desktop-inspector' });
beforeEach(() => { fixture.width = 1280; fixture.stored = undefined; fixture.active = true; fixture.save.mockClear(); });
afterEach(async () => { if (tree) await act(async () => tree.unmount()); });
describe('artifact/browser-only desktop pane', () => {
  it('opens activity with a resizable document well at its initial share', async () => {
    const selection = { path: [], source: { id: 'run', focus: vi.fn(), read: vi.fn(), subscribe: vi.fn(), update: vi.fn() } };
    await render({ kind: 'activity', selection });
    expect(tree.root.findByType('ToolRunInspector').props.selection).toBe(selection);
    expect(pane().props.width).toBe(fixture.width * 0.55);
  });
  it('renders an artifact with the original metadata and close action', async () => {
    const close = vi.fn();
    await act(async () => { tree = create(<DesktopRoomInspector roomId={roomId} content={artifact} onClose={close} />); });
    const viewer = tree.root.findByType('ArtifactViewer');
    expect(viewer.props.attachment.id).toBe('file');
    expect(viewer.props.roomId).toBe('room');
    viewer.props.onClose(); expect(close).toHaveBeenCalledOnce();
    expect(tree.root.findAllByProps({ testID: 'desktop-work-corner-transcript' })).toHaveLength(0);
  });
  it('keeps live browser focus, desktop mode, and session access intact', async () => {
    await render(computer);
    expect(tree.root.findByType('BrowserViewer').props.active).toBe(true);
    expect(tree.root.findByType('BrowserViewer').props.desktop).toBe(true);
    fixture.active = false;
    await act(async () => tree.update(<DesktopRoomInspector roomId={roomId} content={computer} onClose={vi.fn()} />));
    expect(tree.root.findByType('BrowserViewer').props.active).toBe(false);
  });
  it('drags the transparent LEFT hairline divider, highlights on hover/drag, saves widths above 480, and restores on remount', async () => {
    await render();
    expect(pane().props.width).toBeCloseTo(614.4);
    expect(pane().props.borderLeftWidth).toBe(1);
    expect(pane().props.borderLeftColor).toBe('stroke');
    const handle = () => tree.root.findByProps({ testID: 'desktop-inspector-resizer' });
    const rule = () => tree.root.findByProps({ testID: 'desktop-inspector-resizer-rule' });
    expect(handle().type).toBe('PaneResizer');
    expect(handle().props.edge).toBe(0);
    expect(rule().props.width).toBe(0);
    expect(rule().props.backgroundColor).toBe('transparent');
    act(() => handle().props.onPointerEnter());
    expect(rule().props.width).toBe(2);
    expect(rule().props.backgroundColor).toBe('strongStroke');
    act(() => handle().props.onPointerLeave());
    expect(rule().props.width).toBe(0);
    const pan = fixture.pan;
    act(() => handle().props.onPanResponderGrant());
    expect(rule().props.width).toBe(2);
    expect(rule().props.backgroundColor).toBe('strongStroke');
    act(() => pan.onPanResponderMove(null, { dx: -100 }));
    expect(pane().props.width).toBeCloseTo(714.4);
    await act(async () => pan.onPanResponderRelease(null, { dx: -100 }));
    expect(rule().props.width).toBe(0);
    expect(fixture.save).toHaveBeenCalledWith(714.4);
    expect(fixture.pan).toBe(pan);
    await act(async () => tree.unmount()); await render();
    expect(pane().props.width).toBe(714.4);
  });
  it('clamps both drag directions and refits to the window without losing the saved preference', async () => {
    fixture.stored = 900;
    await render(computer);
    expect(pane().props.width).toBe(840);
    const pan = fixture.pan;
    act(() => pan.onPanResponderGrant());
    act(() => pan.onPanResponderMove(null, { dx: 2000 }));
    expect(pane().props.width).toBe(320);
    act(() => pan.onPanResponderMove(null, { dx: -2000 }));
    expect(pane().props.width).toBe(840);
    fixture.width = 980;
    await act(async () => tree.update(<DesktopRoomInspector roomId={roomId} content={computer} onClose={vi.fn()} />));
    expect(pane().props.width).toBe(540);
    expect(fixture.save).not.toHaveBeenCalled();
  });
  it('opens an image at 400 px and limits its drag and resize beside the chat', async () => {
    fixture.width = 1140;
    await render(image);
    expect(pane().props.width).toBe(400);
    const pan = fixture.pan;
    act(() => pan.onPanResponderGrant());
    await act(async () => pan.onPanResponderRelease(null, { dx: -200 }));
    expect(pane().props.width).toBe(480);
    expect(fixture.save).toHaveBeenCalledWith(480);
    fixture.width = 900;
    await act(async () => tree.update(<DesktopRoomInspector roomId={roomId} content={image} onClose={vi.fn()} />));
    expect(pane().props.width).toBe(450);
    fixture.width = 760;
    await act(async () => tree.update(<DesktopRoomInspector roomId={roomId} content={image} onClose={vi.fn()} />));
    expect(pane().props.width).toBe(320);
    expect(fixture.save).toHaveBeenCalledTimes(1);
  });
});
// Compile-time regression: a corner can never be supplied as pane content.
// @ts-expect-error threads are not viewer content
const forbiddenThread: DesktopWorkPaneContent = { kind: 'corner', cornerId: 'thread' };
void forbiddenThread;
