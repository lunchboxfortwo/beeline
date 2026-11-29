import React from 'react';
import { YStack } from 'tamagui';
import type { RiseProps } from './Rise';

/** Browser animation stays in layout flow so the scroll view reflows on resize. */
export function Rise({ order = 0, children }: RiseProps) {
    return <YStack className={`onboarding-rise onboarding-rise-${order}`}>{children}</YStack>;
}
