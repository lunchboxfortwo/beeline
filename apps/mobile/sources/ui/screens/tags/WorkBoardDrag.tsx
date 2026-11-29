import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { XStack, YStack } from 'tamagui';
import { ArrowDown, CornerDownRight } from 'lucide-react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import {
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import type { WorkItemView } from '@beeline/api-contract/phone';
import { Button } from '@/components/buzz/Button';
import { Glyph, Motion, T } from '@/ui/grammar';
import {
  announceDragStep,
  dragPickUpTick,
  useWebDocumentKeys,
  useWebTouchScrollLock,
} from '@/ui/shell/drag-platform';
import { WorkAvatar } from './WorkAssigneePicker';
import { WorkStateMark } from './WorkMarks';
import {
  DRAG_HOLD_MS,
  DRAG_MOUSE_SLOP_PX,
  DROP_SECTIONS,
  IDLE,
  SECTION_TITLE,
  applyPendingMoves,
  canDragWorkItem,
  clampScrollOffset,
  dragAnnouncement,
  dragReducer,
  dropTarget,
  edgeAutoScrollDelta,
  grabOffset,
  hitSection,
  itemColumnKey,
  measureWindowRect,
  prunePendingMoves,
  sectionTargetState,
  shouldMoveWorkItem,
  shouldPinSlot,
  type DragEvent,
  type DragSource,
  type DragState,
  type DropSectionKey,
  type DropWorkState,
  type PendingMove,
  type Point,
  type Rect,
} from './work-board-dnd';

/** Settle, slide-back and toast fades stay inside the house confirm duration (240 ms). */
const SETTLE_MS = 240;
const RETURN_MS = 200;
const TOAST_MS = 5000;
const AUTO_SCROLL_INTERVAL_MS = 32;
/** A release right after a drag must not also open the row. */
const PRESS_GUARD_MS = 400;
const AVATAR = 24;
/** Wait for the opened section to lay out, then show its name and first row. */
const REVEAL_MS = 60;
const REVEAL_PX = 100;

type Move = (item: WorkItemView, state: DropWorkState) => Promise<void | boolean>;
type Lift = { id: string; width: number };
export type MoveToast = { id: string; title: string; from: DropSectionKey; to: DropSectionKey };
type ScrollHost = { scrollTo?: (options: { y: number; animated?: boolean }) => void };

/**
 * One drag engine for touch (hold, then drag), mouse (press and move) and keyboard (Space, arrows,
 * Enter or Esc). It measures the list in window coordinates on every move, so the highlighted
 * section and its slot always match what is under the card, however far the list has scrolled.
 */
export function useWorkBoardDrag({
  items: boardItems,
  desktop,
  move,
  openSection,
}: {
  items: readonly WorkItemView[];
  desktop: boolean;
  move?: Move;
  openSection: (key: DropSectionKey) => void;
}) {
  const [pending, setPending] = useState<Record<string, PendingMove>>({});
  const items = useMemo(() => applyPendingMoves(boardItems, pending), [boardItems, pending]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const boardItemsRef = useRef(boardItems);
  const [drag, setDrag] = useState<DragState>(IDLE);
  const dragRef = useRef<DragState>(IDLE);
  const [pinned, setPinned] = useState(false);
  const [inlineSlot, setInlineSlot] = useState<DropSectionKey | null>(null);
  const [lift, setLift] = useState<Lift | null>(null);
  const [returning, setReturning] = useState<string | null>(null);
  const [settling, setSettling] = useState<string | null>(null);
  const [toast, setToast] = useState<MoveToast | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const reducedMotion = useReducedMotion();
  const liftX = useSharedValue(0);
  const liftY = useSharedValue(0);
  const grab = useRef<Point>({ x: 0, y: 0 });
  const point = useRef<Point | null>(null);
  const lastDragEnd = useRef(0);
  /** The key event that picked a row up, so the same Space does not also drop it. */
  const pickKey = useRef<number | null>(null);
  const nodes = useRef<{
    wrapper: unknown;
    viewport: unknown;
    sections: Partial<Record<DropSectionKey, unknown>>;
    heads: Partial<Record<DropSectionKey, unknown>>;
    rows: Record<string, unknown>;
  }>({ wrapper: null, viewport: null, sections: {}, heads: {}, rows: {} });
  const rects = useRef<{
    wrapper: Rect | null;
    viewport: Rect | null;
    sections: Partial<Record<DropSectionKey, Rect>>;
    heads: Partial<Record<DropSectionKey, Rect>>;
  }>({ wrapper: null, viewport: null, sections: {}, heads: {} });
  const scroll = useRef<{ host: ScrollHost | null; y: number; contentHeight: number }>({
    host: null,
    y: 0,
    contentHeight: 0,
  });
  const autoScroll = useRef<ReturnType<typeof setInterval> | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinnedRef = useRef(false);
  const inlineRef = useRef<DropSectionKey | null>(null);

  const later = (fn: () => void, ms: number) => {
    timers.current.push(setTimeout(fn, ms));
  };
  useEffect(
    () => () => {
      timers.current.forEach(clearTimeout);
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (autoScroll.current) clearInterval(autoScroll.current);
    },
    [],
  );

  // The board is the authority: a pending move ends once the board shows it.
  useEffect(() => {
    boardItemsRef.current = boardItems;
    setPending((current) =>
      Object.keys(current).length ? prunePendingMoves(boardItems, current, true) : current,
    );
  }, [boardItems]);

  const announce = useCallback((line: string) => {
    setAnnouncement(line);
    announceDragStep(line);
  }, []);

  const measure = () => {
    const n = nodes.current;
    measureWindowRect(n.wrapper, (rect) => (rects.current.wrapper = rect));
    measureWindowRect(n.viewport, (rect) => (rects.current.viewport = rect));
    for (const key of DROP_SECTIONS) {
      measureWindowRect(n.sections[key], (rect) => (rects.current.sections[key] = rect));
      measureWindowRect(n.heads[key], (rect) => (rects.current.heads[key] = rect));
    }
  };

  const dispatch = (event: DragEvent) => {
    const before = dragRef.current;
    const next = dragReducer(before, event);
    if (next === before) return next;
    dragRef.current = next;
    setDrag(next);
    if (
      next.phase === 'dragging' &&
      next.over !== (before.phase === 'dragging' ? before.over : null)
    ) {
      if (next.over && next.over !== next.from) announce(dragAnnouncement.over(next.over));
    }
    return next;
  };

  /** Recompute the target, pinning and inline slot from the latest measurements. */
  const evaluate = () => {
    const state = dragRef.current;
    if (state.phase !== 'dragging') return;
    const r = rects.current;
    let current = state;
    if (state.source !== 'keyboard' && point.current) {
      current = dispatch({
        type: 'over',
        section: hitSection(r.sections, r.viewport, point.current, desktop),
      }) as typeof state;
    }
    const target = dropTarget(current);
    const pin = target ? shouldPinSlot(r.heads[target], r.sections[target], r.viewport) : false;
    // Once a slot is shown under a section name it stays while that section is the target, so
    // the rows under the finger never jump when the name scrolls off.
    const inline = !target ? null : !pin || inlineRef.current === target ? target : null;
    if (pin !== pinnedRef.current) {
      pinnedRef.current = pin;
      setPinned(pin);
    }
    if (inline !== inlineRef.current) {
      inlineRef.current = inline;
      setInlineSlot(inline);
    }
  };

  const refresh = () => {
    measure();
    evaluate();
  };

  const positionLift = (at: Point) => {
    const wrapper = rects.current.wrapper;
    liftX.value = at.x - grab.current.x - (wrapper?.x ?? 0);
    liftY.value = at.y - grab.current.y - (wrapper?.y ?? 0);
  };

  const stopAutoScroll = () => {
    if (autoScroll.current !== null) {
      clearInterval(autoScroll.current);
      autoScroll.current = null;
    }
  };

  const stepAutoScroll = () => {
    const viewport = rects.current.viewport;
    const delta =
      dragRef.current.phase === 'dragging'
        ? edgeAutoScrollDelta({ pageY: point.current?.y, viewport })
        : 0;
    if (!delta || !viewport) return stopAutoScroll();
    const next = clampScrollOffset(
      scroll.current.y + delta,
      scroll.current.contentHeight,
      viewport.height,
    );
    if (next === scroll.current.y) return stopAutoScroll();
    scroll.current.y = next;
    scroll.current.host?.scrollTo?.({ y: next, animated: false });
    refresh();
  };

  const syncAutoScroll = () => {
    // Desktop columns are tall enough to scroll with the wheel; the phone list follows the finger.
    if (desktop) return;
    if (!edgeAutoScrollDelta({ pageY: point.current?.y, viewport: rects.current.viewport })) {
      return stopAutoScroll();
    }
    if (autoScroll.current === null) {
      stepAutoScroll();
      if (dragRef.current.phase === 'dragging') {
        autoScroll.current = setInterval(stepAutoScroll, AUTO_SCROLL_INTERVAL_MS);
      }
    }
  };

  const pick = (item: WorkItemView, source: DragSource, at?: Point) => {
    if (dragRef.current.phase !== 'idle' || !canDragWorkItem(item, Boolean(move))) return false;
    measure();
    if (at && source !== 'keyboard') {
      point.current = at;
      measureWindowRect(nodes.current.rows[item.id], (row) => {
        grab.current = grabOffset(source, at, row);
        positionLift(point.current ?? at);
        setLift({ id: item.id, width: row.width });
      });
      if (source === 'touch') dragPickUpTick();
    }
    dispatch({ type: 'pick', id: item.id, from: itemColumnKey(item), source });
    announce(dragAnnouncement.pick(item.title, source));
    evaluate();
    return true;
  };

  const pointerMove = (at: Point) => {
    if (dragRef.current.phase !== 'dragging') return;
    point.current = at;
    positionLift(at);
    refresh();
    syncAutoScroll();
  };

  const clearDrag = () => {
    stopAutoScroll();
    point.current = null;
    lastDragEnd.current = Date.now();
    dragRef.current = IDLE;
    setDrag(IDLE);
    pinnedRef.current = false;
    setPinned(false);
    inlineRef.current = null;
    setInlineSlot(null);
  };

  /** After a drop the phone list brings the task's new place into view. */
  const reveal = (key: DropSectionKey) => {
    measure();
    const box = rects.current.sections[key];
    const viewport = rects.current.viewport;
    if (!box || !viewport) return;
    const top = Math.min(box.y + box.height, box.y + REVEAL_PX);
    const shift =
      box.y < viewport.y
        ? box.y - viewport.y
        : top > viewport.y + viewport.height
          ? top - viewport.y - viewport.height
          : 0;
    if (!shift) return;
    scroll.current.y = Math.max(0, scroll.current.y + shift);
    scroll.current.host?.scrollTo?.({ y: scroll.current.y, animated: !reducedMotion });
  };

  const commit = (item: WorkItemView, to: DropSectionKey, undoing: boolean) => {
    if (!move) return;
    const from = itemColumnKey(item);
    setPending((current) => ({
      ...current,
      [item.id]: { to: sectionTargetState(to), at: Math.floor(Date.now() / 1000), settled: false },
    }));
    if (!desktop) {
      openSection(to);
      later(() => reveal(to), REVEAL_MS);
    }
    setSettling(item.id);
    later(() => setSettling((current) => (current === item.id ? null : current)), SETTLE_MS);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    if (undoing) {
      setToast(null);
      announce(dragAnnouncement.undone(to));
    } else {
      setToast({ id: item.id, title: item.title, from, to });
      toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
      announce(dragAnnouncement.moved(item.title, to));
    }
    const rollback = () => {
      // The caller already shows the failure; the task goes back where the board lists it.
      setPending((current) => {
        const { [item.id]: _dropped, ...rest } = current;
        return rest;
      });
      setToast((current) => (current?.id === item.id ? null : current));
    };
    let request: Promise<void | boolean>;
    try {
      request = Promise.resolve(move(item, sectionTargetState(to)));
    } catch (cause) {
      request = Promise.reject(cause);
    }
    request.then((result) => {
      if (result === false) return rollback();
      setPending((current) => {
        const entry = current[item.id];
        if (!entry) return current;
        return prunePendingMoves(
          boardItemsRef.current,
          { ...current, [item.id]: { ...entry, settled: true } },
          false,
        );
      });
    }, rollback);
  };

  /** Ends a pointer or keyboard drag; a drop on another section moves the task at once. */
  const finish = (cancel: boolean, id?: string) => {
    const state = dragRef.current;
    if (state.phase !== 'dragging' || (id !== undefined && id !== state.id)) return;
    const target = cancel ? null : dropTarget(state);
    const item = itemsRef.current.find((entry) => entry.id === state.id);
    clearDrag();
    if (target && item && shouldMoveWorkItem(item, target)) {
      setLift(null);
      commit(item, target, false);
      return;
    }
    if (cancel || state.source === 'keyboard') announce(dragAnnouncement.cancelled);
    // The card slides back to its row, then the gap closes.
    const row = nodes.current.rows[state.id];
    setReturning(state.id);
    measureWindowRect(row, (rect) => {
      const wrapper = rects.current.wrapper;
      const options = { duration: RETURN_MS, reduceMotion: ReduceMotion.System };
      liftX.value = withTiming(rect.x - (wrapper?.x ?? 0), options);
      liftY.value = withTiming(rect.y - (wrapper?.y ?? 0), options);
    });
    later(() => {
      setLift((current) => (current?.id === state.id ? null : current));
      setReturning((current) => (current === state.id ? null : current));
    }, RETURN_MS + 20);
  };

  const undo = () => {
    const last = toast;
    if (!last) return;
    const item = itemsRef.current.find((entry) => entry.id === last.id);
    if (item) commit(item, last.from, true);
  };

  // Web keyboard moves and Esc. Native screen readers change state from the item sheet.
  const onKeyDown = (event: KeyboardEvent) => {
    const state = dragRef.current;
    if (pickKey.current !== null && event.key === ' ' && event.timeStamp === pickKey.current) return;
    if (state.phase === 'dragging') {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(true);
      } else if (state.source === 'keyboard') {
        if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
          event.preventDefault();
          measure();
          dispatch({ type: 'step', delta: 1 });
          evaluate();
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
          event.preventDefault();
          measure();
          dispatch({ type: 'step', delta: -1 });
          evaluate();
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          finish(false);
        }
      }
    }
  };
  // Space would also scroll the page on release.
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === ' ' && dragRef.current.phase === 'dragging') event.preventDefault();
  };
  useWebDocumentKeys(Boolean(move), onKeyDown, onKeyUp);
  useWebTouchScrollLock(drag.phase === 'dragging' && drag.source === 'touch');

  const released = () => {
    lastDragEnd.current = Date.now();
  };
  const handlers = useRef({ pick, pointerMove, finish, released });
  handlers.current = { pick, pointerMove, finish, released };

  const target = dropTarget(drag);
  return {
    items,
    drag,
    target,
    pinned,
    inlineSlot,
    lift,
    liftX,
    liftY,
    ghostId: drag.phase === 'dragging' ? drag.id : returning,
    settling,
    toast,
    undo,
    announcement,
    rects,
    handlers,
    /** Suppresses the row's own press when a drag just ended on it. */
    pressBlocked: () =>
      dragRef.current.phase !== 'idle' || Date.now() - lastDragEnd.current < PRESS_GUARD_MS,
    bind: {
      wrapper: (node: unknown) => {
        nodes.current.wrapper = node;
      },
      viewport: (node: unknown) => {
        nodes.current.viewport = node;
        scroll.current.host = node as ScrollHost | null;
      },
      section: (key: DropSectionKey) => (node: unknown) => {
        nodes.current.sections[key] = node;
      },
      head: (key: DropSectionKey) => (node: unknown) => {
        nodes.current.heads[key] = node;
      },
      row: (id: string) => (node: unknown) => {
        if (node) nodes.current.rows[id] = node;
        else delete nodes.current.rows[id];
      },
    },
    scrollProps: {
      scrollEnabled: drag.phase === 'idle',
      onContentSizeChange: (_width: number, height: number) => {
        scroll.current.contentHeight = height;
      },
      onScroll: (event: { nativeEvent?: { contentOffset?: { y?: number } } }) => {
        // While auto-scroll owns the offset, late native echoes must not rewind it.
        if (autoScroll.current !== null) return;
        const y = event?.nativeEvent?.contentOffset?.y;
        if (typeof y === 'number') scroll.current.y = y;
        if (dragRef.current.phase === 'dragging') refresh();
      },
    },
    /** A focused row's own keys: Space picks it up to move. Returns whether it did. */
    rowKey: (item: WorkItemView, event: { key: string; timeStamp?: number; nativeEvent?: { timeStamp?: number } }) => {
      if (event.key !== ' ' || dragRef.current.phase !== 'idle') return false;
      if (!pick(item, 'keyboard')) return false;
      pickKey.current = event.nativeEvent?.timeStamp ?? event.timeStamp ?? null;
      return true;
    },
  };
}

export type WorkBoardDrag = ReturnType<typeof useWorkBoardDrag>;

/** Hold (touch) or press and move (mouse) lifts the row; a quick swipe still scrolls the list. */
export function DragHandle({
  item,
  drag,
  desktop,
  enabled,
  children,
}: {
  item: WorkItemView;
  drag: WorkBoardDrag;
  desktop: boolean;
  enabled: boolean;
  children: React.ReactNode;
}) {
  const handlers = drag.handlers;
  const gesture = useMemo(() => {
    const pan = Gesture.Pan().enabled(enabled).runOnJS(true).shouldCancelWhenOutside(false);
    const activated = desktop
      ? pan.minDistance(DRAG_MOUSE_SLOP_PX)
      : pan.activateAfterLongPress(DRAG_HOLD_MS);
    // Only a gesture that lifted this row may end the drag; a keyboard move ignores pointers.
    let lifted = false;
    return activated
      .onStart((event: { absoluteX: number; absoluteY: number }) => {
        lifted = handlers.current.pick(item, desktop ? 'mouse' : 'touch', {
          x: event.absoluteX,
          y: event.absoluteY,
        });
      })
      .onUpdate((event: { absoluteX: number; absoluteY: number }) => {
        handlers.current.pointerMove({ x: event.absoluteX, y: event.absoluteY });
      })
      .onEnd((_event: unknown, success: boolean) => {
        if (!lifted) return;
        // The release that ends a lifted row (even after Esc) must not also press it.
        handlers.current.released();
        handlers.current.finish(!success, item.id);
      })
      .onFinalize(() => {
        if (lifted) handlers.current.finish(true, item.id);
        lifted = false;
      });
  }, [desktop, enabled, handlers, item]);
  return (
    <GestureDetector gesture={gesture} touchAction={desktop ? undefined : 'pan-y'}>
      {children}
    </GestureDetector>
  );
}

/** Where the task will land: only a downward arrow, named for screen readers. */
export function DropSlot({ section }: { section: DropSectionKey }) {
  return (
    <YStack
      minHeight={44}
      marginLeft="4"
      marginRight="2"
      marginBottom="2"
      borderWidth={1}
      borderStyle="dashed"
      borderColor="needsYou"
      borderRadius="house"
      backgroundColor="highlight"
      alignItems="center"
      justifyContent="center"
      accessible
      aria-label={`Drop in ${SECTION_TITLE[section]}`}
      testID={`work-drop-slot-${section}`}
    >
      <Glyph icon={ArrowDown} size={20} accent />
    </YStack>
  );
}

/** The target's 1 px accent rule; the fill is on the section itself, so nothing shifts. */
export function TargetRule() {
  return (
    <YStack
      position="absolute"
      top={0}
      bottom={0}
      left={0}
      width={1}
      backgroundColor="needsYou"
      pointerEvents="none"
    />
  );
}

/** The dashed gap a lifted row leaves behind. */
export function OriginGap() {
  return (
    <YStack
      position="absolute"
      top="1"
      bottom="1"
      left="2"
      right="2"
      borderWidth={1}
      borderStyle="dashed"
      borderColor="strongStroke"
      borderRadius="house"
      pointerEvents="none"
      testID="work-origin-gap"
    />
  );
}

/** A short highlight that fades where a dropped task lands. */
export function SettleWash() {
  const fade = useSharedValue(1);
  useEffect(() => {
    fade.value = withTiming(0, { duration: SETTLE_MS, reduceMotion: ReduceMotion.System });
  }, [fade]);
  const style = useAnimatedStyle(() => ({ opacity: fade.value }));
  return (
    <Motion overlay motion={style} pointerEvents="none" testID="work-settle">
      <YStack flex={1} backgroundColor="highlight" />
    </Motion>
  );
}

/** The lifted copy that follows the finger or cursor. Flat: a raised fill and a hairline, no shadow. */
export function LiftedCard({ drag, item }: { drag: WorkBoardDrag; item: WorkItemView }) {
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: drag.liftX.value }, { translateY: drag.liftY.value }],
  }));
  const state: WorkItemView['state'] = drag.target ? sectionTargetState(drag.target) : item.state;
  return (
    <YStack
      position="absolute"
      top={0}
      left={0}
      width={drag.lift?.width}
      zIndex={50}
      pointerEvents="none"
      testID="work-lift"
    >
      <Motion motion={style}>
        <XStack
          minHeight={44}
          alignItems="center"
          gap="2"
          paddingLeft="4"
          paddingRight="4"
          backgroundColor="raised"
          borderWidth={1}
          borderColor="strongStroke"
          borderRadius="house"
        >
          <XStack flex={1} minWidth={0} gap="3" alignItems="center">
            <Glyph icon={CornerDownRight} size={16} alignTo="meta" />
            <T v="meta" flex={1} numberOfLines={1}>
              {item.title}
            </T>
          </XStack>
          <XStack width={44} justifyContent="center" testID="work-lift-mark">
            <WorkStateMark state={state} idle={drag.target ? false : item.idle} />
          </XStack>
          <YStack width={AVATAR} height={AVATAR}>
            {item.assignee ? <WorkAvatar person={item.assignee} size={AVATAR} /> : null}
          </YStack>
        </XStack>
      </Motion>
    </YStack>
  );
}

/** "Moved to <section>" with an inline Undo: flat on `raised` with a hairline. */
export function MoveToastBar({
  toast,
  desktop,
  onUndo,
}: {
  toast: MoveToast;
  desktop: boolean;
  onUndo: () => void;
}) {
  return (
    <XStack
      position="absolute"
      bottom="4"
      right="4"
      left={desktop ? undefined : '4'}
      width={desktop ? 340 : undefined}
      zIndex={40}
      minHeight={44}
      alignItems="center"
      gap="4"
      paddingHorizontal="4"
      backgroundColor="raised"
      borderWidth={1}
      borderColor="stroke"
      borderRadius="house"
      testID="work-move-toast"
    >
      <T v="meta" flex={1}>{`Moved to ${SECTION_TITLE[toast.to]}`}</T>
      {/* An inline action sits at the top of its own box; this box centres it on the line. */}
      <XStack alignItems="center">
        <Button size="inline" label="Undo" onPress={onUndo} testID="work-move-undo" />
      </XStack>
    </XStack>
  );
}

/** Web screen readers hear each step here; native ones get the same line announced. */
export function DragLiveRegion({ text }: { text: string }) {
  return (
    <YStack
      position="absolute"
      width={1}
      height={1}
      overflow="hidden"
      opacity={0}
      pointerEvents="none"
    >
      <T v="meta" accessibilityLiveRegion="assertive" testID="work-drag-live">
        {text}
      </T>
    </YStack>
  );
}
