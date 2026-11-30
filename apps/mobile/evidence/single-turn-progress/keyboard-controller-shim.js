// Minimal Expo Go stub for react-native-keyboard-controller (unavailable in Expo Go).
const React = require('react');
const { View, ScrollView } = require('react-native');

module.exports = {
  __esModule: true,
  KeyboardProvider: ({ children }) => children,
  KeyboardAvoidingView: View,
  KeyboardAwareScrollView: ScrollView,
  KeyboardStickyView: View,
  KeyboardController: {
    dismiss: async () => {},
    setFocusTo: () => {},
    isVisible: () => false,
    state: () => ({ height: 0, progress: 0 }),
  },
  KeyboardEvents: {
    addListener: () => ({ remove() {} }),
  },
  useKeyboardHandler: () => {},
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
  useGradualAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
  useKeyboardState: () => ({ isVisible: false, height: 0 }),
  useKeyboardController: () => ({ setEnabled: () => {}, enabled: false }),
};
