import { Fragment, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { MoreHorizontal } from 'lucide-react-native';
import type { TamaguiElement } from 'tamagui';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import type { DesktopMessageAction } from '@/components/buzz/DesktopMessageAction';
import { HullActionSheet } from '@/components/buzz/HullActionSheet';
import { HullModal } from '@/components/buzz/HullDialog';
import { MessageReactionStrip } from '@/components/buzz/MessageReactionStrip';
import { positionCompactMessageAction } from '@/buzz/desktop-message-action-placement';
import { Btn, Glyph, T } from '@/ui/grammar';

export type DesktopMessageMenuItem = Pick<ComponentProps<typeof DesktopMessageAction>, 'action' | 'label' | 'tooltip'> & {
  onPress(): void;
};

export function DesktopMessageActionMenu({ focus, items, onReact, testID }: {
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
    const trigger = triggerRef.current as HTMLElement | null;
    const row = trigger?.closest('.transcript-pointer-row');
    if (!trigger || !row) return;
    const listeners = new AbortController();
    const { signal } = listeners;
    const place = () => positionCompactMessageAction(trigger);
    const placeWhileActive = () => {
      if (row.matches(':hover') || trigger.matches(':focus, [aria-expanded="true"]')) place();
    };
    place();
    trigger.addEventListener('focus', place, { signal });
    row.addEventListener('pointerenter', place, { signal });
    row.closest('[data-testid="chat-messages"]')?.addEventListener('scroll', placeWhileActive, { signal, passive: true });
    window.addEventListener('resize', placeWhileActive, { signal });
    return () => listeners.abort();
  }, []);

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
      <Btn ref={triggerRef} className="transcript-compact-actions" kind="quiet" label="Message actions"
        aria-haspopup="dialog" aria-expanded={open} backgroundColor="canvas"
        height="auto" minHeight={0} paddingHorizontal="2" paddingVertical={0}
        onPress={() => setOpen(true)} testID={testID}>
        <Glyph icon={MoreHorizontal} size={16} />
      </Btn>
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
