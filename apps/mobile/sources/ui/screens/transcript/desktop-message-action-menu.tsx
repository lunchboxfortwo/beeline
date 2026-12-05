import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react-native';
import type { TamaguiElement } from 'tamagui';
import { HullActionSheet } from '@/components/buzz/HullActionSheet';
import { HullModal } from '@/components/buzz/HullDialog';
import { MessageReactionStrip } from '@/components/buzz/MessageReactionStrip';
import { Btn, Glyph, T } from '@/ui/grammar';
import type { DesktopMessageMenuTarget } from '@/buzz/desktop-message-menu-context';

/** The pane header has its own space when no floating strip fits. */
export function useDesktopMessageMenu() {
  const current = useRef<DesktopMessageMenuTarget | null>(null);
  const triggerRef = useRef<TamaguiElement>(null);
  const focusTrigger = useRef(false);
  const [target, setTarget] = useState<DesktopMessageMenuTarget | null>(null);
  const [open, setOpen] = useState(false);
  const [showReactions, setShowReactions] = useState(false);

  const show = useCallback((next: DesktopMessageMenuTarget) => {
    if (current.current?.toolbar !== next.toolbar) {
      if (current.current) current.current.toolbar.inert = false;
      setOpen(false);
      setShowReactions(false);
    }
    if (next.keyboard) focusTrigger.current = true;
    current.current = next;
    setTarget(next);
  }, []);
  const hide = useCallback((toolbar: HTMLElement) => {
    if (current.current?.toolbar !== toolbar) return;
    toolbar.inert = false;
    current.current = null;
    focusTrigger.current = false;
    setTarget(null);
    setOpen(false);
    setShowReactions(false);
  }, []);
  const context = useMemo(() => ({ show, hide }), [show, hide]);

  useLayoutEffect(() => {
    if (!target || open || !focusTrigger.current) return;
    focusTrigger.current = false;
    (triggerRef.current as HTMLElement | null)?.focus({ preventScroll: true });
  }, [open, target]);

  const cancel = useCallback(() => {
    focusTrigger.current = true;
    setOpen(false);
    setShowReactions(false);
  }, []);
  const run = (action: () => void, keepTrigger = false) => {
    if (keepTrigger) cancel();
    else if (target) hide(target.toolbar);
    action();
  };
  const trigger = target ? (
    <Btn ref={triggerRef} kind="icon" label="Message actions" aria-haspopup="dialog" aria-expanded={open}
      onFocus={() => { target.toolbar.inert = true; }} onPress={() => setOpen(true)}
      testID="desktop-message-menu-trigger">
      <Glyph icon={MoreHorizontal} />
    </Btn>
  ) : null;
  const sheet = target && open ? (
    <HullModal
      visible
      animationType="none"
      accessibilityLabel="Close message actions menu"
      onRequestClose={cancel}
    >
      <HullActionSheet desktop grip={false} title="Message actions" testID="desktop-message-menu">
        {target.items.map(item => (
          <Fragment key={item.action}>
            <Btn kind="quiet" label={item.label} justifyContent="flex-start" paddingHorizontal="6"
              aria-expanded={item.action === 'react' ? showReactions : undefined}
              testID={`desktop-message-menu-${item.action}`}
              onPress={() => item.action === 'react' ? setShowReactions(value => !value) : run(item.onPress, item.action === 'copy')}>
              <T v="body">{item.tooltip}</T>
            </Btn>
            {item.action === 'react' && showReactions
              ? <MessageReactionStrip onReact={emoji => run(() => target.onReact(emoji), true)} /> : null}
          </Fragment>
        ))}
        <Btn kind="quiet" label="Cancel" onPress={cancel} testID="desktop-message-menu-close">Cancel</Btn>
      </HullActionSheet>
    </HullModal>
  ) : null;
  return { context, trigger, sheet };
}
