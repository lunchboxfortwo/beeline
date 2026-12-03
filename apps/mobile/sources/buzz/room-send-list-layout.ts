import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';

/**
 * Extract horizontal, head (visual top), and tail (visual bottom) padding from
 * ListPad's container style and produce a chronological bottom-anchored or
 * head-aligned FlashList contentContainerStyle.
 */
export function normalizeContentContainerStyle(
  style: StyleProp<ViewStyle>,
  headAligned: boolean,
  empty = false,
): { container: ViewStyle; headPad: number; tailPad: number; isHeadAligned: boolean } {
  const flat = StyleSheet.flatten(style) ?? {};
  // ListPad consumes its own `headAligned` prop and encodes it as
  // `justifyContent: 'flex-end'` (for legacy callers). Detect both that marker
  // and an explicit `headAligned` prop.
  const isHeadAligned = headAligned || flat.justifyContent === 'flex-end';
  const headPad = typeof flat.paddingVertical === 'number' ? flat.paddingVertical : 0;
  const tailPad = typeof flat.paddingTop === 'number' ? flat.paddingTop : headPad;
  const container: ViewStyle = {
    ...(flat.paddingHorizontal !== undefined ? { paddingHorizontal: flat.paddingHorizontal } : null),
    paddingTop: headPad,
    paddingBottom: tailPad,
    ...(empty && { flexGrow: 1 }),
    justifyContent: 'flex-start',
  };
  return { container, headPad, tailPad, isHeadAligned };
}
