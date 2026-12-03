import type React from 'react';

export type AndroidFooterDriver = {
    View: React.ComponentType<any>;
    style: readonly [Record<string, unknown>, Record<string, unknown>];
};

// Non-Android platforms (and Vitest, which cannot parse react-native's Flow source)
// use Reanimated in `NativeChatFooter`. Android Metro resolves `.android.ts`.
export function useAndroidFooterDriver(_keyboardOffset: number): AndroidFooterDriver | null {
    return null;
}
