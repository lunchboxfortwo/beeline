import React from 'react';
import type { ScrollViewProps } from 'react-native';
import { NativeListScroll } from '@/ui/grammar-root';
import { PhoneSheetScrollDrag } from './PhoneSheet';

function PhoneSheetListScrollView(props: React.ComponentProps<typeof NativeListScroll>) {
    return <PhoneSheetScrollDrag><NativeListScroll {...props} /></PhoneSheetScrollDrag>;
}

/** Keep the native scroll view, its ref and the list's own scroll callbacks. */
export function renderPhoneSheetScrollComponent(props: ScrollViewProps) {
    return <PhoneSheetListScrollView {...props} />;
}
