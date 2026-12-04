import type { ReactNode } from 'react';
import { Platform, type ViewProps } from 'react-native';
import { KeyboardChatScrollView, KeyboardStickyView } from 'react-native-keyboard-controller';
import { transcriptKeyboardDismissMode } from '@/buzz/composer-keyboard';

/** Each platform owns keyboard dismissal natively: iOS tracks drags, Android drops on drag. */
export function chatKeyboardPlatform() {
    const os = Platform.OS;
    return {
        os,
        native: os !== 'web',
        interactiveDismiss: false,
        dismissMode: transcriptKeyboardDismissMode(os),
    };
}

/**
 * The transcript's scroll view: the library's chat scroll view pads the list
 * by the keyboard height less `offset`, the same lift the composer's sticky
 * view gets, so the newest message stays on the composer.
 */
export const ChatKeyboardScrollView = KeyboardChatScrollView;

/**
 * Rides above the keyboard on phones: the composer, and the floating controls
 * over the transcript. `keyboardOffset` is the space under the composer that
 * the keyboard covers. Web has no software keyboard, so it renders the
 * children as they are.
 */
export function ChatKeyboardSticky({ native, keyboardOffset = 0, children, ...props }: ViewProps & {
    native: boolean;
    keyboardOffset?: number;
    children: ReactNode;
}) {
    if (!native) return <>{children}</>;
    return (
        <KeyboardStickyView {...props} offset={{ closed: 0, opened: keyboardOffset }}>
            {children}
        </KeyboardStickyView>
    );
}
