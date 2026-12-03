import equal from 'fast-deep-equal';
import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ScrollView, XStack, YStack } from 'tamagui';
import { Btn, SheetFrame, SheetRow, T } from '@/ui/grammar';
import { TranscriptRowIdentity, useTranscriptRowState } from '@/buzz/transcript-row-identity';

export type InspectorItem = {
  id: string;
  label: string;
  children?: InspectorItem[];
  body?: React.ReactNode;
  row?: (open: () => void) => React.ReactNode;
};
type InspectorList = {
  title: string;
  items: InspectorItem[];
  root?: (open: (id: string) => void) => React.ReactNode;
  footer?: React.ReactNode;
};

type InspectorRevision = (path: readonly string[]) => unknown;

function activitySource(id: string, initial: () => InspectorList) {
  let build = initial;
  let revision: InspectorRevision | undefined;
  let currentRevision: unknown;
  let path: readonly string[] = [];
  let value: InspectorList | undefined;
  const listeners = new Set<() => void>();
  return {
    id,
    read() {
      if (!value) {
        value = build();
        currentRevision = revision?.(path);
      }
      return value;
    },
    focus(next: readonly string[]) {
      path = next;
      value = undefined;
      listeners.forEach(listener => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(next: () => InspectorList, nextRevision?: InspectorRevision) {
      if (build === next && revision === nextRevision) return;
      build = next;
      revision = nextRevision;
      if (value && listeners.size && revision && equal(currentRevision, revision(path))) return;
      value = undefined;
      listeners.forEach(listener => listener());
    },
  };
}

export type ActivitySelection = { source: ReturnType<typeof activitySource>; path: string[] };
const DesktopActivityOpener = createContext<(selection: ActivitySelection) => boolean>(() => false);

type ActivitySource = ActivitySelection['source'];
const ActiveSource = createContext<React.RefObject<ActivitySource | null> | null>(null);
export const CloseActivityInspector = createContext<() => void>(() => {});

/** Keep the selected run attached when a live transcript cell settles or is recycled. */
export function ActivityInspectorScope({ openDesktop, children }: {
  openDesktop: (selection: ActivitySelection) => boolean; children: React.ReactNode;
}) {
  const active = useRef<ActivitySource | null>(null);
  const [sheet, setSheet] = useState<ActivitySelection | null>(null);
  const open = React.useCallback((selection: ActivitySelection) => {
    active.current = selection.source;
    setSheet(openDesktop(selection) ? null : selection);
    return true;
  }, [openDesktop]);
  return <ActiveSource.Provider value={active}>
    <DesktopActivityOpener.Provider value={open}>{children}</DesktopActivityOpener.Provider>
    {sheet ? <ToolRunInspector selection={sheet} phone onClose={() => setSheet(null)} /> : null}
  </ActiveSource.Provider>;
}

/** Publish updates to the selected run without putting a changing row in the desktop layout state. */
export function useRunInspector(build: () => InspectorList, id: string, revision?: InspectorRevision) {
  const rowId = useContext(TranscriptRowIdentity);
  const active = useContext(ActiveSource);
  const source = useMemo(
    () => active?.current?.id === id ? active.current : activitySource(id, build),
    [active, id, rowId],
  );
  useLayoutEffect(() => { source.update(build, revision); }, [build, revision, source]);
  const openDesktop = useContext(DesktopActivityOpener);
  const [sheet, setSheet] = useTranscriptRowState<ActivitySelection | null>(null);
  return {
    opened: sheet?.source === source,
    close: () => setSheet(null),
    open(path: string[] = []) {
      source.focus(path);
      const selection = { source, path };
      if (!openDesktop(selection)) setSheet(selection);
    },
    sheet: sheet?.source === source
      ? <ToolRunInspector selection={sheet} onClose={() => setSheet(null)} phone />
      : null,
  };
}

export function ToolRunInspector({ selection, phone, onClose }: {
  selection: ActivitySelection; phone?: boolean; onClose: () => void;
}) {
  const list = useSyncExternalStore(selection.source.subscribe, selection.source.read);
  const [navigation, navigate] = useState({ selection, path: selection.path });
  const path = selection === navigation.selection ? navigation.path : selection.path;
  const setPath = (path: string[]) => {
    selection.source.focus(path);
    navigate({ selection, path });
  };
  const crumbs: InspectorItem[] = [];
  let items = list.items;
  let siblings = items;
  for (const id of path) {
    const item = items.find(child => child.id === id);
    if (!item) break;
    crumbs.push(item);
    siblings = items;
    items = item.children ?? [];
  }
  const visiblePath = crumbs.map(item => item.id);
  const current = crumbs.at(-1);
  const parent = visiblePath.slice(0, -1);
  const back = current ? () => setPath(parent) : onClose;
  const index = current ? siblings.indexOf(current) : -1;
  const title = current?.label ?? list.title;
  const content = <>
    <XStack flexWrap="wrap" alignItems="center" justifyContent="space-between" borderBottomWidth={1} borderColor="stroke">
      <XStack flexWrap="wrap" alignItems="center" flexShrink={1} minWidth={0}>
        {[list.title, ...crumbs.map(item => item.label)].map((label, depth) =>
          depth === crumbs.length ? <T key={depth} v="metaStrong" numberOfLines={1} flexShrink={1}>{label}</T> :
            <Btn key={depth} kind="quiet" label={label} onPress={() => setPath(path.slice(0, depth))}>
              <T v="meta" numberOfLines={1}>{label} /</T>
            </Btn>)}
      </XStack>
      {current ? <XStack alignItems="center">
        <Btn kind="quiet" label="Previous sibling" disabled={index === 0}
          onPress={() => setPath([...parent, siblings[index - 1]!.id])}><T v="meta">‹ Prev</T></Btn>
        <T v="code" color="secondary">{index + 1} / {siblings.length}</T>
        <Btn kind="quiet" label="Next sibling" disabled={index === siblings.length - 1}
          onPress={() => setPath([...parent, siblings[index + 1]!.id])}><T v="meta">Next ›</T></Btn>
      </XStack> : null}
    </XStack>
    {current?.body ? <CloseActivityInspector.Provider key={`${selection.source.id}/${current.id}`} value={onClose}>{current.body}</CloseActivityInspector.Provider> :
      <ScrollView key={current?.id ?? 'root'} nestedScrollEnabled flexShrink={1} testID="activity-inspector-list">
        {!current && list.root ? list.root(id => setPath([id])) : items.map(item => {
          const open = () => setPath([...visiblePath, item.id]);
          return <React.Fragment key={item.id}>{item.row ? item.row(open) :
            <SheetRow label={item.label} onPress={open} chevron />}</React.Fragment>;
        })}
        {!current ? list.footer : null}
      </ScrollView>}
  </>;
  if (phone) return <SheetFrame open bodyOwnsScroll title={title} close={back} back={current ? back : undefined}
    testID="activity-inspector">{content}</SheetFrame>;
  return <YStack flex={1} minHeight={0} minWidth={0} padding="4" gap="2">
    <XStack alignItems="center" justifyContent="space-between"><T v="heading" flex={1} numberOfLines={1}>{title}</T><Btn kind="quiet" label="Close inspector" onPress={onClose}>Close</Btn></XStack>
    {content}
  </YStack>;
}
