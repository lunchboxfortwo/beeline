import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Text: 'Text', View: 'View' }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('./Button', () => ({ Button: 'Button' }));
vi.mock('./ErrorBanner', () => ({ ErrorBanner: 'ErrorBanner' }));
vi.mock('./RepositoryMark', () => ({ RepositoryMark: 'RepositoryMark' }));
vi.mock('./IndexRow', async () => ({ IndexRow: 'IndexRow', IndexRowInsetContext: (await import('react')).createContext('inset') }));
vi.mock('./HullActionSheet', () => ({ HullActionSheetRow: 'Row' }));

import { RepositoryChoice } from './RepositoryChoice';
import { HULL_SHEET_ROW_HEIGHT } from '@/buzz/hull-sheet-layout';

const installations = Array.from({ length: 6 }, (_, index) => ({
  installationId: index + 1, accountLogin: `org-${index + 1}`, status: 'active',
})) as unknown as React.ComponentProps<typeof RepositoryChoice>['activeInstallations'];

let tree: ReactTestRenderer | undefined;
beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => { if (tree) act(() => tree!.unmount()); tree = undefined; });

function render(ownerMenuInFlow?: boolean) {
  act(() => {
    tree = create(<RepositoryChoice testIDPrefix="room" busy={false} mode="create" onChooseMode={vi.fn()} loading={false}
      githubConnected linkRepo={null} onOpenList={vi.fn()} activeInstallations={installations}
      selectedInstallation={installations[0]} onSelectInstallation={vi.fn()} ownerMenuOpen setOwnerMenuOpen={vi.fn()}
      createName="room-name" takenRepo={null} onLinkInstead={vi.fn()} onConnect={vi.fn()}
      {...(ownerMenuInFlow === undefined ? {} : { ownerMenuInFlow })} />);
  });
  const byId = (id: string) => tree!.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
  return { menu: byId('room-owner-menu'), owner: byId('room-repo-create'), head: byId('room-repo-head') };
}

it('hangs the owner menu over the switch by default', () => {
  const { menu } = render();
  expect(menu.props).toMatchObject({ position: 'absolute', bottom: '100%', zIndex: 3 });
});

it('lays the Room sheet owner menu out in flow above the owner row, with nothing measured after layout', () => {
  const { menu, owner, head } = render(true);
  expect(menu.props.position).toBeUndefined();
  expect(menu.props.bottom).toBeUndefined();
  expect(menu.props.onLayout).toBeUndefined();
  expect(head.props.onLayout).toBeUndefined();
  expect(tree!.root.findAll((node: any) => node.props.testID === 'room-owner-menu-space')).toHaveLength(0);
  // Same parent, menu first: the owner row moves down in the same layout pass.
  const column = tree!.root.find((node: any) => typeof node.type === 'string' && node.props.zIndex === 2);
  const [first, second] = column.props.children;
  expect(first.props.testID).toBe('room-owner-menu');
  expect(second.props.testID).toBe(owner.props.testID);
  // The long owner list keeps its capped nested scroll.
  const scroll = menu.find((node: any) => node.type === 'ScrollView');
  expect(scroll.props).toMatchObject({ nestedScrollEnabled: true, maxHeight: HULL_SHEET_ROW_HEIGHT * 4 });
  expect(scroll.findAll((node: any) => node.type === 'Row')).toHaveLength(6);
});
