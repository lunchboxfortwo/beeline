import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/sync/transport', () => ({}));
vi.mock('@/buzz/chat-attachment', () => ({ formatAttachmentSize: () => '' }));
vi.mock('@/buzz/agent-display', () => ({ resolveAgentDisplayIdentity: () => ({ name: '' }) }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('tamagui', () => ({ XStack: 'XStack', YStack: 'YStack' }));
vi.mock('@/ui/grammar', () => ({ T: 'T', Motion: 'Motion' }));
vi.mock('./chat-surface-values', () => ({ COMPOSER_MIN_HEIGHT: 26, COMPOSER_MAX_HEIGHT: 120 }));
vi.mock('@/components/buzz/TurnProgressLine', () => ({ TurnBandSlot: () => null, TurnSettledLine: () => null, TurnProgressLine: () => null }));
vi.mock('@/components/buzz/MentionSuggestionMenu', () => ({
  ChannelSuggestionMenu: () => null,
  MentionSuggestionMenu: (props: any) => React.createElement('MentionMenu', props),
}));
vi.mock('@/components/buzz/RepoPicker', () => ({ RepoPicker: () => null }));
vi.mock('@/components/buzz/SlashVerbPicker', () => ({ SlashVerbPicker: () => null }));
vi.mock('@/components/buzz/IndexRow', () => ({ IndexRow: () => null }));
vi.mock('@/components/buzz/ErrorBanner', () => ({ ErrorBanner: () => null }));
vi.mock('@/components/buzz/Button', () => ({ Button: () => null }));
const measurement = vi.hoisted(() => ({ reads: 0 }));
vi.mock('@/components/buzz/ConversationComposer', () => ({
  ConversationComposer: (props: any) => {
    // RN-web TextInput measures in its imperative ref, whose identity depends
    // on onContentSizeChange. Model alternating layout reads during reattach.
    React.useLayoutEffect(() => {
      measurement.reads++;
      props.onContentSizeChange({ nativeEvent: { contentSize: { height: measurement.reads % 2 ? 40 : 60 } } });
    }, [props.onContentSizeChange]);
    return React.createElement('Composer', props);
  },
}));
import { ChatSurfaceComposer } from './ChatSurfaceComposer';

type Props = React.ComponentProps<typeof ChatSurfaceComposer>;
let renderer: ReactTestRenderer | undefined;
afterEach(() => { if (renderer) act(() => renderer!.unmount()); renderer = undefined; });

it('COMPOSER-SIZE-1: settles ref measurements, grows and shrinks, then sends the current draft', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  measurement.reads = 0;
  const sent: string[] = [];
  function Room() {
    const [height, setHeight] = React.useState(26);
    const [text, setText] = React.useState('hello');
    const inputTextRef = React.useRef(text);
    const props = {
      commandController: {}, desktopExperience: false, pendingAttachments: [], pendingAttachmentsRef: { current: [] }, composerTagHandles: new Set(), insertedStarterRef: { current: null },
      voice: {}, composerRoom: { hasAgentMembers: false, canSend: true }, composerInputRevisionRef: { current: 0 },
      composerHeight: height, setComposerHeight: setHeight, inputText: text,
      inputTextRef, setInputText: setText,
      handleSend: async () => { sent.push(text); setText(''); setHeight(26); return true; },
    } as unknown as Props;
    return <ChatSurfaceComposer {...props} />;
  }
  act(() => { renderer = create(<Room />); });
  const composer = () => renderer!.root.findByType('Composer');
  expect(measurement.reads).toBe(1);
  expect(composer().props.height).toBe(40);
  for (const [measured, expected] of [[80.2, 81], [300, 120], [20, 26], [52, 52], [52, 52]]) {
    act(() => composer().props.onContentSizeChange({ nativeEvent: { contentSize: { height: measured } } }));
    expect(composer().props.height).toBe(expected);
  }
  act(() => composer().props.onChangeText('one\ntwo\nthree'));
  act(() => { void composer().props.onSend(); });
  expect(sent).toEqual(['one\ntwo\nthree']);
  expect(composer().props.value).toBe('');
  expect(composer().props.height).toBe(26);
  expect(measurement.reads).toBe(1);
});

// Reproduction R1: over the Android keyboard, the @ list plus an attachment
// needed more height than was left. The rendered chrome and composer row must
// shrink so the list scrolls; the field, attachments and keyboard foot do not.
it.each([false, true])('COMPOSER-KEYBOARD-1: desktop=%s, only the phone chrome lets the list give up height', (desktop) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const props = {
    commandController: {}, desktopExperience: desktop, mentionMenuVisible: true, keyboardOpen: true,
    mentionSuggestions: { matches: [], overflow: 18 }, personProfileByPubkey: new Map(),
    pendingAttachments: [{ uri: 'file:///29819.jpg', name: '29819.jpg', mimeType: 'image/jpeg', size: 1 }],
    pendingAttachmentsRef: { current: [{ uri: 'file:///29819.jpg', name: '29819.jpg', mimeType: 'image/jpeg', size: 1 }] },
    attachmentUploader: { state: () => undefined }, composerTagHandles: new Set(), insertedStarterRef: { current: null },
    voice: {}, composerRoom: { hasAgentMembers: false, canSend: true }, composerInputRevisionRef: { current: 0 },
    composerHeight: 26, setComposerHeight: () => undefined, inputText: '@',
    inputTextRef: { current: '@' }, setInputText: () => undefined,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceComposer {...props} />); });
  const chrome = renderer!.root.find((node: any) => node.type === 'YStack' && node.props.testID === 'room-bottom-chrome');
  const composer = renderer!.root.findByType('Composer');
  // composer.parent is the mocked ConversationComposer; its parent is the row.
  const row = composer.parent!.parent!;
  expect(row.type).toBe('YStack');
  expect(composer.props.attachments).toHaveLength(1);
  const shrink = desktop ? { flexShrink: undefined, minHeight: undefined } : { flexShrink: 1, minHeight: 0 };
  for (const node of [chrome, row]) {
    expect({ flexShrink: node.props.flexShrink, minHeight: node.props.minHeight }).toEqual(shrink);
  }
  // The field (with its attachment strip) and the keyboard foot keep their height.
  expect(composer.props.flexShrink).toBeUndefined();
  expect(row.findByType('Motion').props.flexShrink).toBeUndefined();
  // Once Send owns the files, the transcript holds their loading card.
  act(() => renderer!.update(<ChatSurfaceComposer {...props} sending />));
  expect(renderer!.root.findByType('Composer').props.attachments).toHaveLength(0);
  act(() => renderer!.update(<ChatSurfaceComposer {...props} sending={false} />));
  expect(renderer!.root.findByType('Composer').props.attachments).toHaveLength(1);
});

// A Room with agent members still uses the thread's field/mic/send row.
it.each([
  { isDirectMessage: false, isCorner: false, agent: true, callable: false },
  { isDirectMessage: false, isCorner: false, agent: false, callable: false },
  { isDirectMessage: false, isCorner: true, agent: true, callable: false },
  { isDirectMessage: true, isCorner: true, agent: true, callable: false },
  { isDirectMessage: true, isCorner: false, agent: false, callable: false },
  { isDirectMessage: true, isCorner: false, agent: true, callable: true },
])('calls are available only in an agent DM: %j', ({ agent, callable, ...location }) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const voice = { join: vi.fn() };
  const props = {
    ...location, commandController: {}, desktopExperience: false, pendingAttachments: [], pendingAttachmentsRef: { current: [] }, composerTagHandles: new Set(), insertedStarterRef: { current: null },
    voice, composerRoom: { name: 'crew', hasAgentMembers: agent, canSend: true },
    composerInputRevisionRef: { current: 0 }, composerHeight: 26, setComposerHeight: () => {},
    inputText: '', inputTextRef: { current: '' }, setInputText: () => {},
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceComposer {...props} />); });
  const composer = renderer!.root.findByType('Composer');
  expect(composer.props.voice).toBe(callable ? voice : undefined);
  if (location.isCorner) expect(composer.props.placeholder).toBe('Reply in thread');
  else if (!location.isDirectMessage) {
    expect(composer.props.placeholder).toBe(agent ? '@agent #chat /skill' : 'Message #crew');
    act(() => renderer!.update(<ChatSurfaceComposer {...props} desktopExperience />));
    expect(renderer!.root.findByType('Composer').props.placeholder).toBe('Message #crew');
  } else expect(composer.props.placeholder).toBeUndefined();
});

it('blocks untouched chip text across Send, dictation, and Enter, but permits manual text', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const template = '@ruby Open a thread to ';
  const insertedStarterRef = { current: template as string | null };
  const inputTextRef = { current: template };
  const handleSend = vi.fn(async () => true);
  const props = {
    commandController: {}, desktopExperience: true, pendingAttachments: [], pendingAttachmentsRef: { current: [] },
    composerTagHandles: new Set(['ruby']), insertedStarterRef,
    voice: {}, composerRoom: { hasAgentMembers: false, canSend: true }, composerInputRevisionRef: { current: 0 },
    composerHeight: 26, setComposerHeight: () => undefined, inputText: template,
    inputTextRef, setInputText: () => undefined, handleSend,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceComposer {...props} />); });
  const composer = () => renderer!.root.findByType('Composer');
  const enter = () => composer().props.onKeyPress({ nativeEvent: { key: 'Enter' }, preventDefault: vi.fn() });
  expect(composer().props.canSend).toBe(false);
  const send = composer().props.onSend;
  const dictated = { cancelled: false, committed: false };
  await act(async () => { await send(); await send(dictated); enter(); });
  expect(handleSend).not.toHaveBeenCalled();
  inputTextRef.current = `${template}fix login`;
  insertedStarterRef.current = null;
  await act(async () => { await send(dictated); });
  expect(handleSend).toHaveBeenLastCalledWith(undefined, dictated);
  act(() => renderer!.update(<ChatSurfaceComposer {...props} inputText={inputTextRef.current} />));
  expect(composer().props.canSend).toBe(true);
  inputTextRef.current = template;
  act(() => renderer!.update(<ChatSurfaceComposer {...props} />));
  expect(composer().props.canSend).toBe(true);
  handleSend.mockClear();
  await act(async () => { await composer().props.onSend(); enter(); });
  expect(handleSend).toHaveBeenCalledTimes(2);
});

it.each([false, true].flatMap((initiallyAttached) =>
  ['Send', 'dictation', 'Enter'].map((action) => ({ initiallyAttached, action })),
))('uses current attachments for $action when initiallyAttached=$initiallyAttached', async ({ initiallyAttached, action }) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const template = '@ruby Open a thread to ';
  const file = { uri: 'file:///photo.jpg', name: 'photo.jpg', mimeType: 'image/jpeg', size: 1 };
  const pendingAttachments = initiallyAttached ? [file] : [];
  const pendingAttachmentsRef = { current: pendingAttachments };
  const sent: { text: string; attachments: typeof pendingAttachments }[] = [];
  const inputTextRef = { current: template };
  const handleSend = vi.fn(async () => {
    sent.push({ text: inputTextRef.current, attachments: pendingAttachmentsRef.current });
    return true;
  });
  const props = {
    commandController: {}, desktopExperience: true, pendingAttachments, pendingAttachmentsRef,
    attachmentUploader: { state: () => undefined },
    composerTagHandles: new Set(['ruby']), insertedStarterRef: { current: template },
    voice: {}, composerRoom: { hasAgentMembers: false, canSend: true }, composerInputRevisionRef: { current: 0 },
    composerHeight: 26, setComposerHeight: () => undefined, inputText: template,
    inputTextRef, setInputText: () => undefined, handleSend,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceComposer {...props} />); });
  const composer = renderer!.root.findByType('Composer');
  expect(composer.props.canSend).toBe(initiallyAttached);
  const onSend = composer.props.onSend;
  const onKeyPress = composer.props.onKeyPress;
  const dictated = { cancelled: false, committed: false };
  let finishSpeech!: (captured: boolean) => void;
  const speechStopped = new Promise<boolean>((resolve) => { finishSpeech = resolve; });
  const dictationSend = action === 'dictation'
    ? speechStopped.then(() => onSend(dictated))
    : undefined;
  pendingAttachmentsRef.current = initiallyAttached ? [] : [file];
  await act(async () => {
    if (action === 'dictation') {
      finishSpeech(false);
      await dictationSend;
    } else if (action === 'Enter') {
      onKeyPress({ nativeEvent: { key: 'Enter' }, preventDefault: vi.fn() });
    } else {
      await onSend();
    }
  });
  expect(sent).toEqual(initiallyAttached ? [] : [{ text: template, attachments: [file] }]);
  if (!initiallyAttached && action === 'dictation')
    expect(handleSend).toHaveBeenCalledWith(undefined, dictated);
});

it.each([
  { name: '#general', expectedPlaceholder: 'Message #general', expectedPlace: '#general' },
  { name: '##general', expectedPlaceholder: 'Message #general', expectedPlace: '#general' },
  { name: '  #general  ', expectedPlaceholder: 'Message #general', expectedPlace: '#general' },
  { name: 'general', expectedPlaceholder: 'Message #general', expectedPlace: '#general' },
  { name: '###', expectedPlaceholder: undefined, expectedPlace: undefined },
])('MATH-32188: strips leading # from room name $name for composer placeholder and mention place', ({ name, expectedPlaceholder, expectedPlace }) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const props = {
    isDirectMessage: false,
    isCorner: false,
    mentionMenuVisible: true,
    mentionSuggestions: { matches: [], overflow: 0 },
    personProfileByPubkey: new Map(),
    commandController: {},
    desktopExperience: false,
    pendingAttachments: [],
    pendingAttachmentsRef: { current: [] },
    composerTagHandles: new Set(),
    insertedStarterRef: { current: null },
    voice: {},
    composerRoom: { name, hasAgentMembers: false, canSend: true },
    composerInputRevisionRef: { current: 0 },
    composerHeight: 26,
    setComposerHeight: () => {},
    inputText: '',
    inputTextRef: { current: '' },
    setInputText: () => {},
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceComposer {...props} />); });
  expect(renderer!.root.findByType('Composer').props.placeholder).toBe(expectedPlaceholder);
  expect(renderer!.root.findByType('MentionMenu').props.place).toBe(expectedPlace);
});

it('reserves the same desktop row for delivery, working and settled status', () => {
  const props = {
    commandController: {}, desktopExperience: true, pendingAttachments: [],
    pendingAttachmentsRef: { current: [] }, composerTagHandles: new Set(), insertedStarterRef: { current: null },
    voice: {}, composerRoom: { hasAgentMembers: false, canSend: true }, composerInputRevisionRef: { current: 0 },
    composerHeight: 26, setComposerHeight: () => undefined, inputText: '', inputTextRef: { current: '' },
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceComposer {...props} />); });
  const slot = () => renderer!.root.findByProps({ testID: 'desktop-message-status' });
  const height = slot().props.height;
  expect(height).toBeGreaterThan(0);
  for (const status of [
    { desktopDeliveryState: 'sending' },
    { desktopDeliveryState: 'delivered' },
    { composerAck: { label: 'working', live: true } },
    { settledTurn: { line: 'finished' } },
    {},
  ] as Partial<Props>[]) {
    act(() => renderer!.update(<ChatSurfaceComposer {...props} {...status} />));
    expect(slot().props.height).toBe(height);
    expect(slot().props.flexShrink).toBe(0);
  }
});

it('collapses composer height when emptied and ignores stale oversized reports on an empty draft', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  function Room() {
    const [height, setHeight] = React.useState(96);
    const [text, setText] = React.useState('line 1\nline 2\nline 3');
    const inputTextRef = React.useRef(text);
    const props = {
      commandController: {}, desktopExperience: false, pendingAttachments: [], pendingAttachmentsRef: { current: [] },
      composerTagHandles: new Set(), insertedStarterRef: { current: null }, voice: {},
      composerRoom: { hasAgentMembers: false, canSend: true }, composerInputRevisionRef: { current: 0 },
      composerHeight: height, setComposerHeight: setHeight, inputText: text, inputTextRef, setInputText: setText,
    } as unknown as Props;
    return <ChatSurfaceComposer {...props} />;
  }
  act(() => { renderer = create(<Room />); });
  const composer = () => renderer!.root.findByType('Composer');
  act(() => composer().props.onContentSizeChange({ nativeEvent: { contentSize: { height: 96 } } }));
  expect(composer().props.height).toBe(96);

  // Clearing text immediately resets height to single-line minimum.
  act(() => composer().props.onChangeText(''));
  expect(composer().props.height).toBe(26);

  // A stale native contentSize report from the cleared multiline draft cannot re-expand the empty box.
  act(() => composer().props.onContentSizeChange({ nativeEvent: { contentSize: { height: 96 } } }));
  expect(composer().props.height).toBe(26);
});
