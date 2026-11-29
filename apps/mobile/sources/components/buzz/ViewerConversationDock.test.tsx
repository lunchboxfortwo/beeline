import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'android' }, useWindowDimensions: () => ({ width: 412, height: 860 }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }) }));
vi.mock('react-native-keyboard-controller', () => ({ useKeyboardState: (pick: (state: { height: number }) => number) => pick({ height: 0 }) }));
vi.mock('@/components/buzz/ConversationComposer', () => ({ COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 26, ConversationComposer: () => null }));
vi.mock('@/ui/screens/viewers/TalkDock', () => ({ TalkDock: (props: Record<string, unknown>) => React.createElement('TalkDock', props) }));

import { ViewerConversationDock } from './ViewerConversationDock';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
  // The live browser stacks Talk to agent above its 44 px keyboard button: 12 + 44 + 12.
  ['computer', 24 + 12 + 44 + 12],
  ['artifact', 24 + 12],
] as const)('a closed %s dock sits at its resting height above the home indicator', (kind, bottom) => {
  let tree: any;
  act(() => { tree = create(<ViewerConversationDock kind={kind} title="Checkout" />); });
  expect(tree.root.findByType('TalkDock' as any).props.bottom).toBe(bottom);
  act(() => tree.unmount());
});
