import type { PanGesture } from 'react-native-gesture-handler';

// Browser scrolling is coordinated by the detector's touch-action.
export function sheetScrollGesture(pan: PanGesture) {
    return pan;
}
