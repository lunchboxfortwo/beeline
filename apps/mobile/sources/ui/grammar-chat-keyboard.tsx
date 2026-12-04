import { Platform } from 'react-native';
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
export { KeyboardChatScrollView as ChatKeyboardScrollView } from 'react-native-keyboard-controller';

