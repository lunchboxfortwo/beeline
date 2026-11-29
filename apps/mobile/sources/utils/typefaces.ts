const isWeb = process.env.EXPO_OS === 'web';

// The metric-adjusted faces are local fallbacks declared by the web shell.
export const bodyTypeface = isWeb
  ? 'SpaceGrotesk-Regular, SpaceGrotesk-Regular-Fallback, Arial, sans-serif'
  : 'SpaceGrotesk-Regular';

export const strongTypeface = isWeb
  ? 'SpaceGrotesk-SemiBold, SpaceGrotesk-SemiBold-Fallback, SpaceGrotesk-SemiBold-Roboto-Fallback, Arial, sans-serif'
  : 'SpaceGrotesk-SemiBold';

export const monoTypeface = isWeb
  ? 'IBMPlexMono-Regular, IBMPlexMono-Fallback, "Courier New", monospace'
  : 'IBMPlexMono-Regular';
