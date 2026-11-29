import * as Fonts from 'expo-font';

export function loadLaunchFonts(): Promise<void> | undefined {
  const embedded = new Set(Fonts.getLoadedFonts());
  const sources = {
    'IBMPlexMono-Regular': () => require('@/assets/fonts/IBMPlexMono-Regular.ttf'),
    'IBMPlexMono-Italic': () => require('@/assets/fonts/IBMPlexMono-Italic.ttf'),
    'IBMPlexMono-SemiBold': () => require('@/assets/fonts/IBMPlexMono-SemiBold.ttf'),
    'SpaceGrotesk-Regular': () => require('@/assets/fonts/SpaceGrotesk-Regular.ttf'),
    'SpaceGrotesk-Medium': () => require('@/assets/fonts/SpaceGrotesk-Medium.ttf'),
    'SpaceGrotesk-SemiBold': () => require('@/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
  };
  const missing = Object.fromEntries(
    Object.entries(sources)
      .filter(([name]) => !embedded.has(name))
      .map(([name, source]) => [name, source()]),
  );
  if (Object.keys(missing).length === 0) return;

  // Older binaries can receive this bundle through an OTA update.
  return Fonts.loadAsync(missing).catch((error) => {
    console.error('Unable to load bundled fonts:', error);
  });
}
