import equal from 'fast-deep-equal';
import { ArrowLeft } from 'lucide-react-native';
import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { ScrollView, XStack, YStack } from 'tamagui';
import { Btn, Glyph, SheetFrame, T, TYPE_PRESETS, useTextSize } from '@/ui/grammar';
import { middleTruncate } from '@/buzz/tool-call-row';
import { TranscriptRowIdentity, useTranscriptRowState } from '@/buzz/transcript-row-identity';
import { CloseButton } from './CloseGlyph';

export type InspectorItem = {
  id: string;
  label: string;
  children?: InspectorItem[];
  body?: React.ReactNode;
  row: (open: () => void, divider: boolean) => React.ReactNode;
};
type InspectorList = {
  title: string;
  items: InspectorItem[];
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

function fitWebTitle(title: string, width: number, font: string): string {
  const canvas = typeof document === 'undefined' ? undefined : document.createElement('canvas').getContext('2d');
  if (!canvas) return title;
  canvas.font = font;
  if (canvas.measureText(title).width <= width) return title;
  let fits = 1;
  let exceeds = title.length;
  while (fits + 1 < exceeds) {
    const limit = Math.floor((fits + exceeds) / 2);
    if (canvas.measureText(middleTruncate(title, limit)).width <= width) fits = limit;
    else exceeds = limit;
  }
  return fits > 1 ? middleTruncate(title, fits) : '…';
}

export function ToolRunInspector({ selection, phone, onClose }: {
  selection: ActivitySelection; phone?: boolean; onClose: () => void;
}) {
  const list = useSyncExternalStore(selection.source.subscribe, selection.source.read);
  const [navigation, navigate] = useState({ selection, path: selection.path });
  const [titleWidth, setTitleWidth] = useState(0);
  const titleType = TYPE_PRESETS[useTextSize()].title;
  const path = selection === navigation.selection ? navigation.path : selection.path;
  const setPath = (path: string[]) => {
    selection.source.focus(path);
    navigate({ selection, path });
  };
  const visiblePath: string[] = [];
  let items = list.items;
  let current: InspectorItem | undefined;
  for (const id of path) {
    const item = items.find(child => child.id === id);
    if (!item) break;
    visiblePath.push(id);
    current = item;
    items = item.children ?? [];
  }
  const back = current ? () => setPath(visiblePath.slice(0, -1)) : onClose;
  const title = (current?.label ?? list.title).replace(/\s+/g, ' ').trim();
  const singleLine = Boolean(current) || !phone;
  const webSingleLine = Platform.OS === 'web' && singleLine;
  // React Native Web only draws tail ellipses. Measure the same title font for middle truncation.
  const visibleTitle = useMemo(() => webSingleLine && titleWidth > 0
    ? fitWebTitle(title, titleWidth, `${titleType.size}px ${titleType.face}`)
    : title, [webSingleLine, titleWidth, titleType, title]);
  const heading = <T v="title" numberOfLines={singleLine ? 1 : undefined}
    ellipsizeMode={singleLine ? 'middle' : undefined} accessibilityLabel={title}
    testID="activity-inspector-title"
    onLayout={webSingleLine ? event => setTitleWidth(event.nativeEvent.layout.width) : undefined}>
    {visibleTitle}
  </T>;
  const content = <>
    {current?.body ? <CloseActivityInspector.Provider key={`${selection.source.id}/${current.id}`} value={onClose}>{current.body}</CloseActivityInspector.Provider> :
      <ScrollView key={current?.id ?? 'root'} nestedScrollEnabled flexShrink={1} testID="activity-inspector-list">
        {items.map((item, index) => <React.Fragment key={item.id}>
          {item.row(() => setPath([...visiblePath, item.id]), index > 0)}
        </React.Fragment>)}
        {!current ? list.footer : null}
      </ScrollView>}
  </>;
  if (phone) return <SheetFrame open bodyOwnsScroll title={title} heading={heading} close={back} back={current ? back : undefined}
    testID="activity-inspector">{content}</SheetFrame>;
  return <YStack flex={1} minHeight={0} minWidth={0} padding="4" gap="2">
    <XStack alignItems="center" gap="2">
      {current ? <Btn kind="icon" label="Back" onPress={back}><Glyph icon={ArrowLeft} /></Btn> : null}
      <YStack flex={1} minWidth={0}>{heading}</YStack>
      <CloseButton accessibilityLabel="Close inspector" onPress={onClose} />
    </XStack>
    {content}
  </YStack>;
}
