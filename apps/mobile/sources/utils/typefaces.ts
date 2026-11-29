import { Platform } from 'react-native';

// The metric-adjusted faces are local fallbacks declared by the web shell.
export const bodyTypeface = Platform.OS === 'web'
  ? 'SpaceGrotesk-Regular, SpaceGrotesk-Regular-Fallback, Arial, sans-serif'
  : 'SpaceGrotesk-Regular';

export const strongTypeface = Platform.OS === 'web'
  ? 'SpaceGrotesk-SemiBold, SpaceGrotesk-SemiBold-Fallback, SpaceGrotesk-SemiBold-Roboto-Fallback, Arial, sans-serif'
  : 'SpaceGrotesk-SemiBold';

export const monoTypeface = Platform.OS === 'web'
  ? 'IBMPlexMono-Regular, IBMPlexMono-Fallback, "Courier New", monospace'
  : 'IBMPlexMono-Regular';
