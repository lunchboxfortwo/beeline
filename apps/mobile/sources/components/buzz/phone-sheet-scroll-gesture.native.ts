import { Gesture, type PanGesture } from 'react-native-gesture-handler';

// Give the native ScrollView the touch as soon as the sheet pan fails.
export function sheetScrollGesture(pan: PanGesture) {
    return Gesture.Exclusive(pan, Gesture.Native());
}
