import type { StyleProp, ViewStyle } from 'react-native';

function flattenViewStyle(style: unknown): ViewStyle {
  if (!style) return {};
  if (!Array.isArray(style)) return typeof style === 'object' ? (style as ViewStyle) : {};
  const merged: ViewStyle = {};
  for (const entry of style) {
    if (entry) Object.assign(merged, flattenViewStyle(entry));
  }
  return merged;
}

/**
 * Extract horizontal, head (visual top), and tail (visual bottom) padding from
 * ListPad's container style and produce a chronological bottom-anchored or
 * head-aligned FlashList contentContainerStyle.
 */
export function normalizeContentContainerStyle(
  style: StyleProp<ViewStyle>,
  headAligned: boolean,
): { container: ViewStyle; headPad: number; tailPad: number; isHeadAligned: boolean } {
  const flat = flattenViewStyle(style);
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
    flexGrow: 1,
    justifyContent: isHeadAligned ? 'flex-start' : 'flex-end',
  };
  return { container, headPad, tailPad, isHeadAligned };
}
