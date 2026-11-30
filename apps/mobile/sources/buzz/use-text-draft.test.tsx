import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  getItem: vi.fn(async (_key: string): Promise<string | null> => null),
  setItem: vi.fn(async () => undefined),
  removeItem: vi.fn(async () => undefined),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: storage }));
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock('./draft-identity', () => ({ useDraftIdentity: (identity: string) => identity }));
import { useTextDraft } from './use-text-draft';
import { resetClientState } from '@/sync/client-reset';

it('opens an empty composer once and keeps edits and a replacement Room reactive', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const frames: string[] = [];
  let change!: (text: string) => void;
  function Composer({ room, initialEdit }: { room: string; initialEdit?: string }) {
    const [text, setText] = useTextDraft(room, '', 'viewer');
    React.useLayoutEffect(() => { if (initialEdit) setText(initialEdit); }, [initialEdit]);
    frames.push(text);
    change = setText;
    return null;
  }
  let tree!: ReturnType<typeof create>;
  try {
    await act(async () => { tree = create(<Composer room="first" />); });
    expect(frames).toEqual(['']);
    act(() => change('draft'));
    expect(frames.at(-1)).toBe('draft');
    storage.getItem.mockImplementation(async key => key.endsWith(':second') ? JSON.stringify('saved') : null);
    await act(async () => { tree.update(<Composer room="second" />); });
    expect(frames.at(-1)).toBe('saved');
    act(() => change('edited'));
    expect(frames.at(-1)).toBe('edited');
    await act(async () => { tree.update(<Composer key="replacement" room="third" initialEdit="typed during mount" />); });
    expect(frames.at(-1)).toBe('typed during mount');
  } finally {
    act(() => tree.unmount());
  }
});

function Field({ room, identity = 'viewer', frames, onChange }: {
  room: string; identity?: string; frames: string[]; onChange?: (set: (text: string) => void, send: () => () => boolean) => void;
}) {
  const [text, setText, draft] = useTextDraft(room, '', identity);
  frames.push(text);
  onChange?.(setText, draft.captureMessage);
  return null;
}

it('paints a warm draft on the first frame of a reopened field without a storage read replacing it', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  storage.getItem.mockReset().mockImplementation(async () => null);
  let set!: (text: string) => void;
  let tree!: ReturnType<typeof create>;
  const first: string[] = [];
  await act(async () => { tree = create(<Field room="warm-room" frames={first} onChange={(change) => { set = change; }} />); });
  act(() => set('half a thought'));
  act(() => tree.unmount());
  // Storage still holds an older value while the newest save is in flight.
  storage.getItem.mockImplementation(async () => JSON.stringify('older'));
  const reopened: string[] = [];
  await act(async () => { tree = create(<Field room="warm-room" frames={reopened} onChange={(change) => { set = change; }} />); });
  expect(reopened[0]).toBe('half a thought');
  expect(reopened.at(-1)).toBe('half a thought');
  // Typing right after the reopen is never overwritten.
  act(() => set('half a thought, finished'));
  await act(async () => { await Promise.resolve(); });
  expect(reopened.at(-1)).toBe('half a thought, finished');
  act(() => tree.unmount());
  // Another account's key never sees it.
  const other: string[] = [];
  storage.getItem.mockImplementation(async () => null);
  await act(async () => { tree = create(<Field room="warm-room" identity="someone-else" frames={other} />); });
  expect(other).toEqual(['']);
  act(() => tree.unmount());
});

it('forgets a warm draft once it is sent, cleared, or the account signs out with no field mounted', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  storage.getItem.mockReset().mockImplementation(async () => null);
  let set!: (text: string) => void;
  let send!: () => () => boolean;
  let tree!: ReturnType<typeof create>;
  const open = async (room: string) => {
    const frames: string[] = [];
    await act(async () => { tree = create(<Field room={room} frames={frames} onChange={(change, capture) => { set = change; send = capture; }} />); });
    return frames;
  };
  // Sent.
  await open('sent-room');
  act(() => set('sent text'));
  const settle = send();
  act(() => { settle(); });
  act(() => tree.unmount());
  expect((await open('sent-room'))[0]).toBe('');
  act(() => tree.unmount());
  // Edit, unmount, sign out, reopen with the same identity.
  await open('signout-room');
  act(() => set('private words'));
  act(() => tree.unmount());
  resetClientState();
  expect((await open('signout-room'))[0]).toBe('');
  act(() => tree.unmount());
  // A second sign-out still clears: the reset is not tied to a mounted field.
  await open('signout-room');
  act(() => set('again'));
  act(() => tree.unmount());
  resetClientState();
  expect((await open('signout-room'))[0]).toBe('');
  act(() => tree.unmount());
  // A storage read that resolves after sign-out, before its field unmounts.
  let resolveRead!: (raw: string) => void;
  storage.getItem.mockImplementationOnce(() => new Promise<string | null>((resolve) => { resolveRead = resolve; }));
  await open('pending-room');
  resetClientState();
  await act(async () => { resolveRead(JSON.stringify('old account words')); });
  act(() => tree.unmount());
  expect((await open('pending-room'))[0]).toBe('');
  act(() => tree.unmount());
});
