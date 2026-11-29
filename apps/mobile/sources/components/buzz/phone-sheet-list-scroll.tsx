import React from 'react';
import { ScrollView, type ScrollViewProps } from 'react-native';
import { PhoneSheetScrollDrag } from './PhoneSheet';

function PhoneSheetListScrollView(props: React.ComponentPropsWithRef<typeof ScrollView>) {
    return <PhoneSheetScrollDrag><ScrollView {...props} /></PhoneSheetScrollDrag>;
}

/** Keep the native scroll view, its ref and the list's own scroll callbacks. */
export function renderPhoneSheetScrollComponent(props: ScrollViewProps) {
    return <PhoneSheetListScrollView {...props} />;
}
