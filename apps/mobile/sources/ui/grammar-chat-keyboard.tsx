import { Platform } from 'react-native';
import { transcriptKeyboardDismissMode } from '@/buzz/composer-keyboard';

/** The Android gesture area handles dismissal itself on API 30 and later. */
export function chatKeyboardPlatform() {
    const os = Platform.OS;
    const interactiveDismiss = os === 'android' && Number(Platform.Version) >= 30;
    return {
        os,
        native: os !== 'web',
        interactiveDismiss,
        dismissMode: interactiveDismiss ? 'none' as const : transcriptKeyboardDismissMode(os),
    };
}
