import React, { useEffect, useMemo, useState } from 'react';
import { Platform } from 'react-native';
import { Input, ListItem, ScrollView, Separator, XStack, YStack } from 'tamagui';
import { ChevronDown, ChevronRight, CornerDownRight, Filter, Plus, X } from 'lucide-react-native';
import type {
  NeedsYouActionView,
  WorkBoardView,
  WorkItemView,
} from '@beeline/api-contract/phone';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';
import { Btn, Glyph, HEIGHT, T, TypedView } from '@/ui/grammar';
import { TabHeader, useScrolledUnder } from '@/ui/shell/TabHeader';
import { compactRelativeTime } from '@/buzz/relative-time';
import { NewTaskSheet, type CreateWorkTaskInput } from './NewTaskSheet';
import { WorkAssigneePicker, WorkAvatar } from './WorkAssigneePicker';
import { WorkSheet } from './WorkItemDetail';
import { WorkStateMark } from './WorkMarks';
import { canDragWorkItem, landingIndex, type DropSectionKey, type DropWorkState } from './work-board-dnd';
import {
  DragHandle,
  DragLiveRegion,
  DropSlot,
  LiftedCard,
  MoveToastBar,
  OriginGap,
  SettleWash,
  TargetRule,
  useWorkBoardDrag,
  type WorkBoardDrag,
} from './WorkBoardDrag';

export { WorkAssigneePicker, WorkAvatar } from './WorkAssigneePicker';
export type { CreateWorkTaskInput } from './NewTaskSheet';

export type WorkBoardActions = {
  open: (item: WorkItemView) => void;
  reply: (item: WorkItemView, text: string) => Promise<void | boolean>;
  decide: (item: WorkItemView, action: NeedsYouActionView) => Promise<void | boolean>;
  assign: (item: WorkItemView, identityId: string | null) => Promise<void | boolean>;
  move?: (item: WorkItemView, state: DropWorkState) => Promise<void | boolean>;
  create?: (input: CreateWorkTaskInput) => Promise<void | boolean>;
  clear: (item: WorkItemView) => Promise<void | boolean>;
  clearAll: () => Promise<void | boolean>;
};
const stop = (event?: { stopPropagation?: () => void }) => event?.stopPropagation?.();
/** `#chat ↳ thread` for a thread, `#chat` for a chat, `@agent` for a DM. */
function source(item: WorkItemView) {
  if(item.source) return item.source.label;
  if ((item.ask?.roomKind ?? item.roomKind) === 'direct') {
    const agent = item.ask?.author ?? item.openedBy;
    return `@${agent.handle?.replace(/^@/, '') ?? agent.name}`;
  }
  const chat = item.chatName.replace(/^#/, '');
  return (item.ask?.roomKind ?? item.roomKind) === 'corner'
    ? `#${chat} ↳ ${item.threadName.replace(/^.*? ↳ /, '')}`
    : `#${chat}`;
}
/** Each Needs you row owns one question and its answer buttons. */
function AskCard({ item, actions, now, desktop }: { item: WorkItemView; actions: WorkBoardActions; now: number; desktop: boolean }) {
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const ask = item.ask!;
  const choices = ask.approval?.actions?.filter((action) => action.kind !== 'skip-choice') ?? [];
  const count = item.askIds?.length ?? 1;
  const run = async (action: () => Promise<void | boolean>) => {
    if (busy) return;
    setBusy(true);
    try {
      if ((await action()) !== false) setReply('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <YStack
      marginHorizontal="3"
      marginVertical="1"
      padding="3"
      gap="2"
      backgroundColor="raised"
      borderWidth={1}
      borderColor="stroke"
      borderRadius="md"
      onPress={() => actions.open(item)}
      accessibilityRole="button"
      aria-label={`Open ${source(item)}`}
      testID={`work-ask-${item.id}`}
    >
      <XStack gap="2" alignItems="center">
        <WorkAvatar person={ask.author ?? item.openedBy} />
        <T v="metaStrong" flexShrink={1} numberOfLines={1}>
          {(ask.author ?? item.openedBy).name}
        </T>
        <T v="meta" color="secondary" flex={1} minWidth={desktop ? 56 : undefined} numberOfLines={1}>
          {source(item)}
        </T>
        <T v="meta" color="secondary">{compactRelativeTime(ask.createdAt, now)}</T>
        {count > 1 ? (
          <YStack borderWidth={1} borderColor="stroke" borderRadius="full" paddingHorizontal="2">
            <T v="meta" color="secondary">{`${count} asks`}</T>
          </YStack>
        ) : null}
        <Btn
          kind="quiet"
          label={`Clear ${source(item)}`}
          minHeight={0}
          padding="0"
          hitSlop={12}
          disabled={busy}
          onPress={(event) => {
            stop(event);
            void run(() => actions.clear(item));
          }}
          testID={`work-clear-${item.id}`}
        >
          <Glyph icon={X} size={14} />
        </Btn>
      </XStack>
      {item.brief && (!ask.approval || ask.approval.kind === 'choice') ? (
        // Question and brief are enough to decide; the full message is one tap away.
        <YStack gap="1">
          <T v="heading">{ask.approval?.subject ?? ask.text}</T>
          <T>{item.brief}</T>
        </YStack>
      ) : (
        <>
          <TypedView view={MonoMarkdown} markdown={ask.text} />
          {ask.approval?.kind === 'choice' && !ask.text.includes(ask.approval.subject) ? (
            <T>{ask.approval.subject}</T>
          ) : null}
        </>
      )}
      {choices.length ? (
        <XStack gap="2" alignItems="stretch" flexWrap="wrap">
          {choices.map((action, index) => (
            <Btn
              key={index}
              label={action.label}
              disabled={busy}
              kind="secondary"
              flexGrow={1}
              flexBasis="auto"
              paddingHorizontal="3"
              onPress={(event) => {
                stop(event);
                void run(() => actions.decide(item, action));
              }}
            >
              <T
                v="meta"
                textAlign="center"
                color="ink"
              >
                {action.label}
              </T>
            </Btn>
          ))}
        </XStack>
      ) : !ask.approval || ask.approval.kind === 'choice' ? (
        <XStack gap="2" alignItems="center" onPress={stop}>
          <Input
            flex={1}
            minWidth={0}
            minHeight={44}
            placeholder="Reply…"
            aria-label={`Reply ${item.id}`}
            value={reply}
            onChangeText={setReply}
            onSubmitEditing={() => {
              if (reply.trim()) void run(() => actions.reply(item, reply));
            }}
          />
          <Btn
            kind="quiet"
            label={`Send ${item.id}`}
            paddingHorizontal="2"
            disabled={busy || !reply.trim()}
            onPress={(event) => {
              stop(event);
              void run(() => actions.reply(item, reply));
            }}
          >
            <T v="metaStrong">Send</T>
          </Btn>
        </XStack>
      ) : null}
    </YStack>
  );
}
/** The assignee column, held open when a task has none so every state mark stays in one column. */
const AVATAR = 24;
/**
 * A Backlog, In progress or Done row: ↳ and the name, then its state mark in the board's mark
 * column, then the assignee. The mark opens the task sheet, where the state changes.
 */
function WorkRow({
  item,
  onPress,
  onState,
  canDrag,
  desktop,
  drag,
}: {
  item: WorkItemView;
  onPress: () => void;
  onState: () => void;
  canDrag: boolean;
  desktop: boolean;
  drag: WorkBoardDrag;
}) {
  // A lifted row leaves a dashed gap of its own height behind.
  const shown = drag.ghostId === item.id ? 0 : 1;
  return (
    <DragHandle item={item} drag={drag} desktop={desktop} enabled={canDrag}>
      <YStack>
        <XStack
          ref={drag.bind.row(item.id)}
          alignItems="center"
          paddingLeft="4"
          paddingRight="4"
          gap="2"
          position="relative"
          testID={`work-row-${item.id}`}
        >
          {drag.settling === item.id ? <SettleWash /> : null}
          {shown ? null : <OriginGap />}
          <ListItem
            flex={1}
            minWidth={0}
            minHeight={44}
            padding="0"
            paddingVertical="2"
            gap="3"
            opacity={shown}
            backgroundColor="transparent"
            // ListItem renders a list item on web; the role and tab stop let a keyboard reach the
            // row. Enter opens it; Space picks it up to move (or opens it when it cannot move).
            role="button"
            tabIndex={0}
            onKeyDown={(event: { key: string; timeStamp?: number; nativeEvent?: { timeStamp?: number }; preventDefault: () => void }) => {
              if (drag.rowKey(item, event)) return event.preventDefault();
              if (drag.pressBlocked() || (event.key !== 'Enter' && event.key !== ' ')) return;
              event.preventDefault();
              onPress();
            }}
            onPress={onPress}
            accessibilityRole="button"
            aria-label={item.title}
            testID={`work-item-${item.id}`}
          >
            <Glyph icon={CornerDownRight} size={16} alignTo="meta" />
            <T v="meta" flex={1} numberOfLines={1}>
              {item.title}
            </T>
          </ListItem>
          <Btn kind="icon" label={`Change state of ${item.title}`} onPress={onState} opacity={shown} testID={`work-state-mark-${item.id}`}>
            <WorkStateMark state={item.state} idle={item.idle} />
          </Btn>
          <YStack width={AVATAR} height={AVATAR} flexShrink={0} opacity={shown}>
            {item.assignee ? <WorkAvatar person={item.assignee} size={AVATAR} /> : null}
          </YStack>
        </XStack>
      </YStack>
    </DragHandle>
  );
}
function SectionHead({
  title,
  count,
  note,
  open,
  onToggle,
  right,
  testID,
  hostRef,
  pinned = false,
}: {
  title: string;
  count: number;
  note?: string;
  open?: boolean;
  onToggle?: () => void;
  right?: React.ReactNode;
  testID: string;
  hostRef?: (node: unknown) => void;
  /** The copy pinned above the list during a drag: no gap above, an opaque fill. */
  pinned?: boolean;
}) {
  return (
    <ListItem
      ref={hostRef as never}
      minHeight={44}
      marginTop={pinned ? '0' : '3'}
      paddingHorizontal="4"
      paddingVertical="0"
      gap="2"
      backgroundColor={pinned ? 'highlight' : 'transparent'}
      onPress={onToggle}
      accessibilityRole={onToggle ? 'button' : undefined}
      aria-expanded={onToggle ? open : undefined}
      aria-label={`${title} ${count}`}
      testID={testID}
    >
      {/* An empty phone section keeps the chevron's width, so the titles stay in line. */}
      {onToggle ? <Glyph icon={open ? ChevronDown : ChevronRight} size={14} /> : open !== undefined ? <YStack width={14} /> : null}
      <T v="metaStrong">
        {title}
      </T>
      {right ? (
        <>
          <T v="meta" color="secondary" flex={1}>
            {note ? `${count} · ${note}` : count}
          </T>
          {right}
        </>
      ) : (
        <>
          {/* A list section's count sits in its rows' state-mark column. */}
          <T v="meta" color="secondary" flex={1}>
            {note ?? ''}
          </T>
          <XStack width={HEIGHT.control} justifyContent="center" testID={`${testID}-count`}>
            <T v="meta" color="secondary">{String(count)}</T>
          </XStack>
          <YStack width={AVATAR} />
        </>
      )}
    </ListItem>
  );
}
type Menu = null | 'filter' | 'chat' | 'assignee';
/** A thread's own row opens that thread unless parked in Backlog; Backlog and stored tasks open the sheet. */
const hasThread = (item: WorkItemView) => item.roomKind === 'corner' && item.id === item.roomId;
/** The Tasks screen: only what needs you on top, then the work in flight. On a
 * phone the other sections start collapsed; desktop columns always stay open. */
export function WorkBoard({
  board,
  desktop,
  actions,
  now = Date.now(),
  initialChatId,
}: {
  board: WorkBoardView;
  desktop: boolean;
  actions: WorkBoardActions;
  now?: number;
  initialChatId?: string;
}) {
  const [open, setOpen] = useState({
    progress: false,
    backlog: Boolean(initialChatId),
    done: false,
  });
  const [menu, setMenu] = useState<Menu>(null);
  const [chat, setChat] = useState<string | null>(initialChatId ?? null);
  const [assignee, setAssignee] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkItemView | null>(null);
  const [creating, setCreating] = useState(false);
  const { scrolled, scrollProps } = useScrolledUnder();
  const drag = useWorkBoardDrag({
    items: board.items,
    desktop,
    move: actions.move,
    openSection: (key) => setOpen((current) => (current[key] ? current : { ...current, [key]: true })),
  });

  useEffect(() => {
    if (!initialChatId) return;
    setChat(initialChatId);
    setOpen((current) => (current.backlog ? current : { ...current, backlog: true }));
  }, [initialChatId]);

  const canMove = Boolean(actions.move);
  const dragged = drag.drag.phase === 'dragging' ? drag.drag.id : null;
  const draggedItem = dragged ? drag.items.find((item) => item.id === dragged) ?? null : null;
  const lifted = drag.lift?.id;
  const liftItem = lifted ? drag.items.find((item) => item.id === lifted) ?? null : null;
  const visible = drag.items.filter(
    (item) =>
      (!chat || item.chatId === chat || item.roomId === chat) &&
      (!assignee || item.assignee?.pubkey === assignee),
  );
  const needs = visible.filter((item) => item.ask);
  const progress = visible.filter(
    (item) =>
      !item.ask &&
      (item.state === 'in-progress' || item.state === 'in-review' || item.state === 'needs-you'),
  );
  const backlog = visible.filter((item) => item.state === 'backlog');
  const done = visible.filter((item) => item.state === 'done');
  const canCreate = Boolean(actions.create) && board.chats.length > 0;
  const headerActions = useMemo(
    () => (
      <XStack gap="1" alignItems="center">
        {canCreate ? (
          desktop ? (
            <Btn
              kind="secondary"
              label="New task"
              paddingHorizontal="3"
              onPress={() => setCreating(true)}
              testID="work-new-task"
            >
              <Glyph icon={Plus} size={16} color="ink" />
              <T v="meta">New task</T>
            </Btn>
          ) : (
            <Btn
              kind="icon"
              label="New task"
              onPress={() => setCreating(true)}
              testID="work-new-task"
            >
              <Glyph icon={Plus} />
            </Btn>
          )
        ) : null}
        <Btn
          kind="icon"
          label="Filter"
          onPress={() => setMenu((current) => (current ? null : 'filter'))}
          testID="work-filter"
        >
          <Glyph icon={Filter} />
        </Btn>
      </XStack>
    ),
    [canCreate, desktop],
  );
  const choose = (
    title: string,
    options: { id: string; name: string }[],
    onPick: (id: string) => void,
  ) => (
    <YStack
      borderWidth={1}
      borderColor="strongStroke"
      borderRadius="md"
      padding="3"
      backgroundColor="raised"
      gap="1"
    >
      <T v="heading">{title}</T>
      {options.map((option) => (
        <ListItem
          key={option.id}
          minHeight={44}
          padding="0"
          backgroundColor="transparent"
          onPress={() => onPick(option.id)}
          aria-label={`${title} ${option.name}`}
        >
          <T>{option.name}</T>
        </ListItem>
      ))}
    </YStack>
  );
  const chip = (label: string, remove: () => void) => (
    <Btn kind="secondary" label={`Remove ${label} filter`} onPress={remove} paddingHorizontal="2">
      <T v="meta">{label}</T>
      <Glyph icon={X} size={14} />
    </Btn>
  );
  const rows = (list: WorkItemView[], key: DropSectionKey) => {
    const sectionRows = list.map((item) => (
      <WorkRow
        key={item.id}
        item={item}
        onPress={() => {
          if (drag.pressBlocked()) return;
          if (hasThread(item) && item.state !== 'backlog') actions.open(item);
          else setDetail(item);
        }}
        onState={() => setDetail(item)}
        canDrag={canDragWorkItem(item, canMove)}
        desktop={desktop}
        drag={drag}
      />
    ));
    // The slot sits where the board will list the task: under the name for a newest-first section.
    if (drag.inlineSlot === key && draggedItem) {
      sectionRows.splice(landingIndex(list, draggedItem, Math.floor(Date.now() / 1000)), 0, <DropSlot key="drop-slot" section={key} />);
    }
    return sectionRows;
  };
  const sections = [
    { key: 'progress', title: 'In progress', list: progress, testID: 'work-section-in-progress' },
    { key: 'backlog', title: 'Backlog', list: backlog, testID: 'work-section-backlog' },
    { key: 'done', title: 'Done', list: done, note: 'last 7 days', testID: 'work-section-done' },
  ] as const;
  const needsHead = (
    <SectionHead
      title="Needs you"
      count={needs.length}
      testID="work-section-needs-you"
      right={
        needs.length ? (
          <Btn
            kind="quiet"
            label="Clear all"
            minHeight={0}
            padding="0"
            hitSlop={12}
            onPress={() => void actions.clearAll()}
            testID="work-clear-all"
          >
            <T v="meta">Clear all</T>
          </Btn>
        ) : undefined
      }
    />
  );
  const needsBody = needs.length ? (
    needs.map((item) => <AskCard key={item.id} item={item} actions={actions} now={now} desktop={desktop} />)
  ) : (
    <YStack paddingHorizontal="6" paddingTop="8" paddingBottom="5" gap="1" alignItems="center" testID="work-calm">
      {/* A no-break space keeps "now" off a line of its own in a narrow column. */}
      <T v="heading" textAlign="center">
        {'Nothing needs you\u00a0now'}
      </T>
      <T color="secondary" textAlign="center">
        Go do something else.
      </T>
    </YStack>
  );
  const desktopColumns = (
    <XStack width="100%" minWidth={1160} gap="4" padding="4" alignItems="flex-start" testID="work-sections">
      <YStack flex={1} minWidth={300} testID="work-column-needs-you">
        {needsHead}
        {needsBody}
      </YStack>
      {sections.map((section) => {
        const highlighted = drag.target === section.key;
        return (
          <YStack
            key={section.key}
            ref={drag.bind.section(section.key) as never}
            flex={1}
            minWidth={260}
            position="relative"
            backgroundColor={highlighted ? 'highlight' : undefined}
            testID={`work-column-${section.key}`}
          >
            {highlighted ? <TargetRule /> : null}
            <SectionHead
              title={section.title}
              count={section.list.length}
              note={'note' in section ? section.note : undefined}
              hostRef={drag.bind.head(section.key)}
              testID={section.testID}
            />
            {rows(section.list, section.key)}
          </YStack>
        );
      })}
    </XStack>
  );
  /** While its name is scrolled off, the target's name and slot stay at the top of the list. */
  const pinnedSlot = () => {
    const key = drag.target;
    const { sections: boxes, viewport, wrapper } = drag.rects.current;
    const box = key ? boxes[key] : undefined;
    const section = sections.find((entry) => entry.key === key);
    if (!drag.pinned || !key || !box || !viewport || !wrapper || !section) return null;
    return (
      <YStack
        position="absolute"
        top={viewport.y - wrapper.y}
        left={box.x - wrapper.x}
        width={box.width}
        zIndex={30}
        backgroundColor="highlight"
        pointerEvents="none"
        testID="work-pinned-slot"
      >
        <TargetRule />
        <SectionHead
          pinned
          title={section.title}
          count={section.list.length}
          note={'note' in section ? section.note : undefined}
          open={desktop ? undefined : open[key]}
          testID="work-pinned-head"
        />
        <DropSlot section={key} />
      </YStack>
    );
  };
  return (
    <YStack flex={1} minHeight={0} testID="work-board">
      {desktop ? (
        <>
          <XStack height={HEIGHT.tabBar} alignItems="center" paddingHorizontal="4" testID="work-board-header">
            <T v="title" flex={1}>Tasks</T>
            {headerActions}
          </XStack>
          <Separator borderColor="stroke" />
        </>
      ) : (
        <TabHeader workspaceName={board.workspaceName} scrolled={scrolled} actions={headerActions} />
      )}
      {chat || assignee ? (
        <XStack gap="2" paddingHorizontal="4" paddingTop="2" flexWrap="wrap">
          {chat
            ? chip(`#${board.chats.find((c) => c.id === chat)?.name ?? ''}`, () => setChat(null))
            : null}
          {assignee
            ? chip(
                assignee === board.viewerId
                  ? 'Me'
                  : (board.people.find((p) => p.pubkey === assignee)?.name ?? assignee),
                () => setAssignee(null),
              )
            : null}
        </XStack>
      ) : null}
      <YStack flex={1} minHeight={0} position="relative" ref={drag.bind.wrapper as never} testID="work-board-body">
        {desktop ? (
          Platform.OS === 'web' ? (
            <YStack ref={drag.bind.viewport as never} flex={1} minHeight={0} overflowX="auto" overflowY="auto" testID="work-board-scroll">
              {desktopColumns}
            </YStack>
          ) : (
            <ScrollView ref={drag.bind.viewport as never} flex={1} minHeight={0} keyboardShouldPersistTaps="handled" testID="work-board-viewport" scrollEnabled={drag.scrollProps.scrollEnabled} {...scrollProps}>
              <ScrollView horizontal keyboardShouldPersistTaps="handled" scrollEnabled={drag.scrollProps.scrollEnabled} testID="work-board-scroll">
                {desktopColumns}
              </ScrollView>
            </ScrollView>
          )
        ) : (
          <ScrollView
            ref={drag.bind.viewport as never}
            flex={1}
            minHeight={0}
            keyboardShouldPersistTaps="handled"
            testID="work-phone-scroll"
            {...scrollProps}
            scrollEnabled={drag.scrollProps.scrollEnabled}
            onContentSizeChange={drag.scrollProps.onContentSizeChange}
            onScroll={(event: { nativeEvent?: { contentOffset?: { y?: number } } }) => {
              scrollProps.onScroll?.(event as never);
              drag.scrollProps.onScroll(event);
            }}
          >
            <YStack width="100%" maxWidth={720} alignSelf="center" paddingBottom="8" testID="work-sections">
              {needs.length ? needsHead : null}
              {needsBody}
              {sections.map((section) => {
                const highlighted = drag.target === section.key;
                return (
                  <YStack
                    key={section.key}
                    ref={drag.bind.section(section.key) as never}
                    position="relative"
                    backgroundColor={highlighted ? 'highlight' : undefined}
                    testID={`work-drop-${section.key}`}
                  >
                    {highlighted ? <TargetRule /> : null}
                    <SectionHead
                      title={section.title}
                      count={section.list.length}
                      note={'note' in section ? section.note : undefined}
                      open={open[section.key]}
                      // An empty section has nothing to show, so it does not open.
                      onToggle={
                        section.list.length
                          ? () => setOpen((current) => ({ ...current, [section.key]: !current[section.key] }))
                          : undefined
                      }
                      hostRef={drag.bind.head(section.key)}
                      testID={section.testID}
                    />
                    {/* A closed section shows its slot without opening. */}
                    {open[section.key]
                      ? rows(section.list, section.key)
                      : drag.inlineSlot === section.key
                        ? <DropSlot section={section.key} />
                        : null}
                  </YStack>
                );
              })}
            </YStack>
          </ScrollView>
        )}
        {pinnedSlot()}
        {drag.lift && liftItem ? <LiftedCard drag={drag} item={liftItem} /> : null}
      </YStack>
      {drag.toast ? <MoveToastBar toast={drag.toast} desktop={desktop} onUndo={drag.undo} /> : null}
      <DragLiveRegion text={drag.announcement} />
      {menu ? (
        <YStack
          width={280}
          maxWidth="100%"
          position="absolute"
          top={HEIGHT.control + 24}
          right={16}
          zIndex={100}
        >
          {menu === 'filter'
            ? choose(
                'Filter',
                [
                  { id: 'chat', name: 'Chat' },
                  { id: 'assignee', name: 'Assignee' },
                ],
                (id) => setMenu(id as Menu),
              )
            : menu === 'chat'
              ? choose(
                  'Filter chat',
                  [
                    { id: '', name: 'All chats' },
                    ...board.chats.map((c) => ({ id: c.id, name: `#${c.name}` })),
                  ],
                  (id) => {
                    setChat(id || null);
                    setMenu(null);
                  },
                )
              : choose(
                  'Filter assignee',
                  [
                    { id: '', name: 'Anyone' },
                    ...board.people.map((p) => ({
                      id: p.pubkey,
                      name: p.pubkey === board.viewerId ? 'Me' : p.name,
                    })),
                  ],
                  (id) => {
                    setAssignee(id || null);
                    setMenu(null);
                  },
                )}
        </YStack>
      ) : null}
      <WorkSheet
        item={detail ? board.items.find(item => item.id === detail.id) ?? detail : null}
        workspaceId={board.workspaceId}
        viewerId={board.viewerId}
        desktop={desktop}
        now={now}
        people={board.people}
        onAssign={actions.assign}
        onOpenThread={(target) => {
          setDetail(null);
          actions.open(target);
        }}
        close={() => setDetail(null)}
      />
      {actions.create ? (
        <NewTaskSheet
          open={creating}
          close={() => setCreating(false)}
          chats={board.chats}
          people={board.people}
          defaultChatId={chat}
          onCreate={actions.create}
        />
      ) : null}
    </YStack>
  );
}
