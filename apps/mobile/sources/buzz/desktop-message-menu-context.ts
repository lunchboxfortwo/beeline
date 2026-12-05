import { createContext, type ComponentProps } from 'react';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import type { DesktopMessageAction } from '@/components/buzz/DesktopMessageAction';

export type DesktopMessageMenuItem = Pick<ComponentProps<typeof DesktopMessageAction>, 'action' | 'label' | 'tooltip'> & {
  onPress(): void;
};

export type DesktopMessageMenuTarget = {
  toolbar: HTMLElement;
  items: readonly DesktopMessageMenuItem[];
  onReact(emoji: MessageReactionEmoji): void;
  keyboard: boolean;
};

export const DesktopMessageMenuContext = createContext<{
  show(target: DesktopMessageMenuTarget): void;
  hide(toolbar: HTMLElement): void;
} | null>(null);
