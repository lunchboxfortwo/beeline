// Static shim for react-native-reanimated in Expo Go proof runs where Reanimated
// native worklets mismatch the Expo Go binary. Renders real React Native Views
// with initial static animated styles (e.g., HullLivePulse ring & Spinner arc).
const React = require('react');
const { View, Text, ScrollView } = require('react-native');

const identity = (x) => x;
const layoutAnim = {
  duration() { return this; },
  delay() { return this; },
  reduceMotion() { return this; },
};

const useEvent = () => () => {};
const useHandler = () => ({ context: {}, doDependenciesDiffer: false, useWeb: false });

const Animated = {
  View,
  Text,
  ScrollView,
  createAnimatedComponent: (Comp) => Comp,
  useEvent,
  useHandler,
};

module.exports = {
  __esModule: true,
  default: Animated,
  Animated,
  useEvent,
  useHandler,
  useWorkletCallback: (fn) => fn,
  Easing: {
    linear: identity,
    inOut: () => identity,
    out: () => identity,
    in: () => identity,
    quad: identity,
    cubic: identity,
    sin: identity,
    poly: () => identity,
    bezier: () => identity,
  },
  ReduceMotion: { System: 0, Always: 1, Never: 2 },
  FadeIn: layoutAnim,
  FadeOut: layoutAnim,
  FadeInDown: layoutAnim,
  FadeOutUp: layoutAnim,
  useSharedValue: (initial) => ({ value: initial }),
  useReducedMotion: () => true,
  useAnimatedStyle: (fn) => {
    try { return fn() || {}; } catch { return {}; }
  },
  useAnimatedProps: (fn) => {
    try { return fn() || {}; } catch { return {}; }
  },
  useDerivedValue: (fn) => {
    try { return { value: fn() }; } catch { return { value: 0 }; }
  },
  withRepeat: (val) => val,
  withTiming: (val) => val,
  withDelay: (_delay, val) => val,
  withSpring: (val) => val,
  withSequence: (...vals) => vals[vals.length - 1],
  cancelAnimation: () => {},
  interpolate: (_v, _in, out) => (Array.isArray(out) ? out[0] : 0),
  interpolateColor: (_v, _in, out) => (Array.isArray(out) ? out[0] : '#000'),
  runOnJS: (fn) => fn,
  runOnUI: (fn) => fn,
  useAnimatedReaction: () => {},
};
