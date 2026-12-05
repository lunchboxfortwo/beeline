import { Fragment, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react-native';
import type { TamaguiElement } from 'tamagui';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import type { DesktopMessageAction } from '@/components/buzz/DesktopMessageAction';
import { HullActionSheet } from '@/components/buzz/HullActionSheet';
import { HullModal } from '@/components/buzz/HullDialog';
import { MessageReactionStrip } from '@/components/buzz/MessageReactionStrip';
import { Btn, Glyph, T } from '@/ui/grammar';

export type DesktopMessageMenuItem = Pick<ComponentProps<typeof DesktopMessageAction>, 'action' | 'label' | 'tooltip'> & {
  onPress(): void;
};

/** Use the fence's existing control line when the floating toolbar cannot fit. */
export function DesktopMessageActionMenu({ anchor, focus, items, onReact, testID }: {
  anchor: HTMLElement;
  focus: boolean;
  items: readonly DesktopMessageMenuItem[];
  onReact(emoji: MessageReactionEmoji): void;
  testID: string;
}) {
  const triggerRef = useRef<TamaguiElement>(null);
  const restoreFocus = useRef(focus);
  const [open, setOpen] = useState(false);
  const [showReactions, setShowReactions] = useState(false);

  useLayoutEffect(() => {
    if (open || !restoreFocus.current) return;
    restoreFocus.current = false;
    (triggerRef.current as HTMLElement | null)?.focus();
  }, [open]);

  const close = (returnFocus: boolean) => {
    restoreFocus.current = returnFocus;
    setOpen(false);
    setShowReactions(false);
  };
  const run = (action: () => void, returnFocus = false) => {
    close(returnFocus);
    action();
  };
  return (
    <>
      {createPortal(
        <Btn ref={triggerRef} kind="quiet" label="Message actions" aria-haspopup="dialog" aria-expanded={open}
          height="auto" minHeight={0} paddingHorizontal="2" paddingVertical={0}
          onPress={() => setOpen(true)} testID={testID}>
          <Glyph icon={MoreHorizontal} size={16} />
        </Btn>,
        anchor,
      )}
      {open ? (
        <HullModal visible animationType="none" accessibilityLabel="Close message actions menu"
          onRequestClose={() => close(true)}>
          <HullActionSheet desktop grip={false} title="Message actions" testID="desktop-message-menu">
            {items.map(item => (
              <Fragment key={item.action}>
                <Btn kind="quiet" label={item.label} justifyContent="flex-start" paddingHorizontal="6"
                  aria-expanded={item.action === 'react' ? showReactions : undefined}
                  testID={`desktop-message-menu-${item.action}`}
                  onPress={() => item.action === 'react' ? setShowReactions(value => !value) : run(item.onPress, item.action === 'copy')}>
                  <T v="body">{item.tooltip}</T>
                </Btn>
                {item.action === 'react' && showReactions
                  ? <MessageReactionStrip onReact={emoji => run(() => onReact(emoji), true)} /> : null}
              </Fragment>
            ))}
            <Btn kind="quiet" label="Cancel" onPress={() => close(true)} testID="desktop-message-menu-close">Cancel</Btn>
          </HullActionSheet>
        </HullModal>
      ) : null}
    </>
  );
}
