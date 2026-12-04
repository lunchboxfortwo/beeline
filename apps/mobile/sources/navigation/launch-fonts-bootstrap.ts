import { loadLaunchFonts } from './launch-fonts';

/** Start loading the fallback faces while the rest of the bundle initializes. */
export const launchFonts = loadLaunchFonts();
