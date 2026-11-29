import { HULL_SHEET_INSET as sheetInset } from '@/buzz/hull-sheet-layout';
export const HULL_SHEET_INSET = sheetInset;
import { Button } from './Button';
import React from 'react';
import { Keyboard, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { YStack } from 'tamagui';
import { HEIGHT, T } from '@/ui/grammar';
import { useIsDesktop } from '@/utils/responsive';
import { HullFloatingSurface, HullModal } from './HullDialog';
import { IndexRow } from './IndexRow';
import { PhoneSheetHeader, PhoneSheetScrollView, phoneSheetMaxHeight } from './PhoneSheet';

type HullActionSheetProps = {
  desktop?: boolean;
  children: React.ReactNode;
  /** Pinned under the title: cannot scroll away with the sheet body. */
  sticky?: React.ReactNode;
  /** Navigation shown between the grip and title. */
  navigation?: React.ReactNode;
  /** Pinned under the body (Cancel). Stays on-screen while the body scrolls. */
  footer?: React.ReactNode;
  /** A virtualized child list owns scrolling for this sheet body. */
  scrollBody?: boolean;
  grip?: boolean;
  /** Clears the device's bottom inset, then leaves the sheet's bottom gap. */
  bottomInset?: boolean;
  subtitle?: string;
  testID?: string;
  title?: string;
  /** Allow long sheet titles (such as full tool subjects) to wrap cleanly. */
  wrapTitle?: boolean;
  /** Makes the title a button, e.g. a Room's name that opens its rename editor. */
  onTitlePress?: () => void;
  titleAccessibilityLabel?: string;
  titleTestID?: string;
};

/**
 * Bottom-sheet member of the Hull family. The surface is the same textured
 * HullSurface used by centered dialogs; a grip and hairlines carry structure.
 */
const DESKTOP_SHEET_MAX_HEIGHT_FRACTION = 0.82;
const SHEET_GRIP_HEIGHT = 18;
const SHEET_TITLE_BLOCK = 56;
const SHEET_SUBTITLE_BLOCK = 32;
const SHEET_STICKY_BLOCK = 96;
const SHEET_FOOTER_BLOCK = 54;
const SHEET_BODY_MIN_HEIGHT = 140;
/** Space between the sheet's last control and the navigation bar (or screen edge). */
const SHEET_BOTTOM_GAP = 12;

/** The sheet draws behind the navigation bar, so clear the bar and then leave a gap. */
export function sheetBottomPadding(bottomInset: number): number {
  return bottomInset + SHEET_BOTTOM_GAP;
}

function useVisualKeyboardHeight(enabled: boolean): number {
  const [height, setHeight] = React.useState(0);
  React.useEffect(() => {
    if (!enabled || typeof Keyboard?.addListener !== 'function') return undefined;
    const shown = Keyboard.addListener('keyboardDidShow', (event) => {
      setHeight(event.endCoordinates?.height ?? 0);
    });
    const hidden = Keyboard.addListener('keyboardDidHide', () => setHeight(0));
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, [enabled]);
  return height;
}

export function HullActionSheet({
  children,
  desktop = false,
  footer,
  scrollBody = true,
  grip = true,
  navigation,
  onTitlePress,
  sticky,
  bottomInset = false,
  subtitle,
  testID,
  title,
  wrapTitle = false,
  titleAccessibilityLabel,
  titleTestID,
}: HullActionSheetProps) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const keyboardHeight = useVisualKeyboardHeight(desktop);
  const bodyMaxHeight = desktop
    ? Math.max(
        SHEET_BODY_MIN_HEIGHT,
        Math.round(windowHeight * DESKTOP_SHEET_MAX_HEIGHT_FRACTION) -
          (grip ? SHEET_GRIP_HEIGHT : 0) -
          (title ? SHEET_TITLE_BLOCK : 0) -
          (subtitle ? SHEET_SUBTITLE_BLOCK : 0) -
          (sticky != null ? SHEET_STICKY_BLOCK : 0) -
          (footer != null ? SHEET_FOOTER_BLOCK : 0) -
          sheetBottomPadding(insets.bottom) -
          Math.max(keyboardHeight, 0),
      )
    : undefined;
  const body =
    scrollBody ? (
      <PhoneSheetScrollView
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        flexGrow={0}
        flexShrink={1}
        minHeight={0}
        maxHeight={bodyMaxHeight}
        testID={testID ? `${testID}-body` : undefined}
      >
        {children}
      </PhoneSheetScrollView>
    ) : (
      <YStack flexGrow={0} flexShrink={1} minHeight={0} maxHeight={bodyMaxHeight}>
        {children}
      </YStack>
    );
  // Without a grip or navigation above it, the title clears the surface's top edge itself.
  const clearsTop = !grip && navigation == null;
  return (
    <HullFloatingSurface
      width="100%"
      {...(!desktop ? { maxHeight: phoneSheetMaxHeight(windowHeight), flexShrink: 1, minHeight: 0 } : null)}
      borderRadius={desktop ? 'house' : undefined}
      borderTopLeftRadius={desktop ? 'house' : 'viewer'}
      borderTopRightRadius={desktop ? 'house' : 'viewer'}
      borderBottomLeftRadius={desktop ? 'house' : 0}
      borderBottomRightRadius={desktop ? 'house' : 0}
      testID={testID}
    >
      <PhoneSheetHeader>
        {grip ? (
          <YStack
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            height={SHEET_GRIP_HEIGHT}
            alignItems="center"
            justifyContent="center"
          >
            <YStack width={34} height={3} borderRadius="house" backgroundColor="secondary" opacity={0.55} />
          </YStack>
        ) : null}
        {navigation}
        {title && onTitlePress ? (
          <YStack
            accessibilityLabel={titleAccessibilityLabel}
            accessibilityRole="button"
            onPress={onTitlePress}
            testID={titleTestID}
          >
            <T v="heading" numberOfLines={wrapTitle ? undefined : 1} paddingHorizontal="6" paddingTop={clearsTop ? '5' : '1'} paddingBottom="2">{title}</T>
          </YStack>
        ) : title ? (
          <T
            v="heading"
            accessibilityRole="header"
            numberOfLines={wrapTitle ? undefined : 1}
            paddingHorizontal="6"
            paddingTop={clearsTop ? '5' : '1'}
            paddingBottom="2"
            testID={titleTestID}
          >
            {title}
          </T>
        ) : null}
        {subtitle ? (
          <T v="meta" color="secondary" numberOfLines={2} paddingHorizontal="6" paddingBottom="2">
            {subtitle}
          </T>
        ) : null}
      </PhoneSheetHeader>
      {sticky}
      {body}
      {footer == null || desktop ? footer : <YStack flexShrink={0}>{footer}</YStack>}
      {bottomInset ? <YStack flexShrink={0} height={sheetBottomPadding(insets.bottom)} /> : null}
    </HullFloatingSurface>
  );
}

/**
 * The sheet row's trailing column is a closed vocabulary, and every form ends
 * on the SAME axis — the sheet's own trailing inset:
 *
 *   - `metadata`  the row's current value (a setting's state, a source name);
 *   - `toggle`    a switch, for a row that flips something on the spot;
 *   - `chevron`   for a row that opens something — `'right'` to leave for it,
 *                 `'down'` while it stands open beneath this row;
 *   - nothing     for a plain action, which acts the moment it is pressed.
 *
 * A row never invents a fifth mark, and it never wears a box: the sheet is a
 * list, so rows are parted by one hairline and nothing else (docs/DESIGN.md → Shape).
 */
export type HullActionSheetAction = {
  accessibilityLabel?: string;
  /** The trailing chevron of a row that opens something. */
  chevron?: 'right' | 'down';
  /** The quiet line beneath the label. A full sentence never shares the
   *  label's line, so it wraps here rather than ellipsizing beside it. */
  description?: string;
  destructive?: boolean;
  disabled?: boolean;
  label: string;
  /** Keep long labels readable as the row grows to fit their lines. */
  wrap?: boolean;
  leading?: React.ReactNode;
  /** The row's current value, on the trailing axis. Never in the label. */
  metadata?: string;
  /** A row with no `onPress` and no `toggle` is a fact, not a control. */
  onPress?: () => void;
  selected?: boolean;
  testID?: string;
  /** The trailing switch of a row that toggles. Excludes `chevron`. */
  toggle?: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onValueChange: (next: boolean) => void;
    value: boolean;
  };
};

/** The sheet preset of the one index row (`IndexRow`). */
export function HullActionSheetRow({
  description,
  destructive = false,
  label,
  metadata,
  ...props
}: HullActionSheetAction) {
  return (
    <IndexRow
      {...props}
      density="sheet"
      description={description}
      inset="sheet"
      title={label}
      tone={destructive ? 'destructive' : undefined}
      value={metadata}
    />
  );
}

export function HullActionSheetCancel({
  disabled = false,
  label = 'Cancel',
  onPress,
  testID,
}: {
  disabled?: boolean;
  label?: string;
  onPress: () => void;
  testID?: string;
}) {
  // Cancel is one more row: the sheet row's height on the sheet's edge.
  return (
    <YStack
      minHeight={HEIGHT.tabBar}
      paddingHorizontal="6"
      alignItems="center"
      justifyContent="center"
      borderTopWidth={0.5}
      borderTopColor="stroke"
    >
      <Button
        label={label}
        variant="quiet"
        fullWidth
        disabled={disabled}
        onPress={onPress}
        testID={testID}
      />
    </YStack>
  );
}

type HullActionSheetModalProps = {
  children: React.ReactNode;
  accessibilityLabel?: string;
  /** Widens the centred desktop sheet past the dialog cap. Only a sheet whose
   *  body is sized by its content — machine output — asks for this. */
  contentMaxWidth?: number;
  /** Held false while a row's inline editor has unsaved work in flight. */
  dismissOnBackdrop?: boolean;
  /** Pinned under the title. */
  sticky?: React.ReactNode;
  navigation?: React.ReactNode;
  /** Pinned under the scrolling body. */
  footer?: React.ReactNode;
  scrollBody?: boolean;
  modalTestID?: string;
  onClose: () => void;
  onDismiss?: () => void;
  scrimTestID?: string;
  testID?: string;
  title?: string;
  wrapTitle?: boolean;
  onTitlePress?: () => void;
  titleAccessibilityLabel?: string;
  titleTestID?: string;
  subtitle?: string;
  visible: boolean;
  withinScreen?: boolean;
};

export function HullActionSheetModal({
  accessibilityLabel,
  children,
  contentMaxWidth,
  dismissOnBackdrop,
  footer,
  scrollBody,
  modalTestID,
  navigation,
  onClose,
  onDismiss,
  onTitlePress,
  scrimTestID,
  sticky,
  subtitle,
  testID,
  title,
  wrapTitle,
  titleAccessibilityLabel,
  titleTestID,
  visible,
  withinScreen,
}: HullActionSheetModalProps) {
  const isDesktop = useIsDesktop();
  const { height: windowHeight } = useWindowDimensions();
  return (
    <HullModal
      accessibilityLabel={accessibilityLabel ?? 'Close action sheet'}
      contentMaxWidth={contentMaxWidth ?? (isDesktop ? 560 : undefined)}
      contentMaxHeight={isDesktop ? windowHeight * DESKTOP_SHEET_MAX_HEIGHT_FRACTION : undefined}
      dismissOnBackdrop={dismissOnBackdrop}
      onDismiss={onDismiss}
      onRequestClose={onClose}
      placement={isDesktop ? 'center' : 'bottom'}
      scrimTestID={scrimTestID}
      testID={modalTestID}
      visible={visible}
      withinScreen={withinScreen}
    >
      <HullActionSheet
        desktop={isDesktop}
        footer={footer}
        scrollBody={scrollBody}
        grip={!isDesktop}
        navigation={navigation}
        sticky={sticky}
        bottomInset
        subtitle={subtitle}
        testID={testID}
        onTitlePress={onTitlePress}
        title={title}
        wrapTitle={wrapTitle}
        titleAccessibilityLabel={titleAccessibilityLabel}
        titleTestID={titleTestID}
      >
        {children}
      </HullActionSheet>
    </HullModal>
  );
}
