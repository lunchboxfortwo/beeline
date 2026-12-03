import type React from 'react';

export type AndroidFooterDriver = {
    View: React.ComponentType<any>;
    style: readonly [Record<string, unknown>, Record<string, unknown>];
};

// A browser keeps its sheets above the on-screen keyboard; nothing to lower.
export const lowerKeyboard = () => undefined;

// Non-native platforms (and Vitest, which cannot parse react-native's Flow source)
// use Reanimated in `NativeChatFooter`. Metro resolves `.native.ts` on iOS/Android.
export function useAndroidFooterDriver(_keyboardOffset: number): AndroidFooterDriver | null {
    return null;
}
