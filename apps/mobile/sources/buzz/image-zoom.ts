export type ImageZoom = { scale: number; x: number; y: number };
export type ImageFrame = {
  width: number;
  height: number;
  imageWidth?: number;
  imageHeight?: number;
};

export const MIN_IMAGE_ZOOM = 1;
export const MAX_IMAGE_ZOOM = 5;

export function clampImageZoom(value: ImageZoom, frame: ImageFrame): ImageZoom {
  const scale = Math.max(MIN_IMAGE_ZOOM, Math.min(MAX_IMAGE_ZOOM, value.scale));
  if (scale === 1) return { scale, x: 0, y: 0 };
  const fit =
    frame.imageWidth && frame.imageHeight
      ? Math.min(frame.width / frame.imageWidth, frame.height / frame.imageHeight)
      : 1;
  const width = frame.imageWidth ? frame.imageWidth * fit : frame.width;
  const height = frame.imageHeight ? frame.imageHeight * fit : frame.height;
  const maxX = Math.max(0, (width * scale - frame.width) / 2);
  const maxY = Math.max(0, (height * scale - frame.height) / 2);
  return {
    scale,
    x: maxX === 0 ? 0 : Math.max(-maxX, Math.min(maxX, value.x)),
    y: maxY === 0 ? 0 : Math.max(-maxY, Math.min(maxY, value.y)),
  };
}

export function zoomImageAt(
  current: ImageZoom,
  nextScale: number,
  focal: { x: number; y: number },
  frame: ImageFrame,
): ImageZoom {
  const scale = Math.max(MIN_IMAGE_ZOOM, Math.min(MAX_IMAGE_ZOOM, nextScale));
  const ratio = scale / current.scale;
  return clampImageZoom(
    {
      scale,
      x: focal.x - (focal.x - current.x) * ratio,
      y: focal.y - (focal.y - current.y) * ratio,
    },
    frame,
  );
}

/** The scale a double-tap zooms a fitted image to. */
export const DOUBLE_TAP_ZOOM = 2;

/**
 * Double-tap on a phone: a fitted image zooms to 2× about the tapped point;
 * a zoomed image returns to fitted.
 */
export function toggleDoubleTapZoom(
  current: ImageZoom,
  focal: { x: number; y: number },
  frame: ImageFrame,
): ImageZoom {
  if (current.scale > MIN_IMAGE_ZOOM) return { scale: MIN_IMAGE_ZOOM, x: 0, y: 0 };
  return zoomImageAt(current, DOUBLE_TAP_ZOOM, focal, frame);
}

type TapPoint = { x: number; y: number; at: number };

/** A tap moves less than this, in points. */
const TAP_SLOP = 10;
/** A tap lifts within this; a long press (450 ms) never counts. */
const TAP_MS = 250;
/** The second tap lands within this of the first lifting. */
const DOUBLE_TAP_GAP_MS = 300;
/** The second tap lands this close to the first, in points. */
const DOUBLE_TAP_DISTANCE = 40;

/**
 * Tells a double-tap from raw touch starts and ends. A second finger, a
 * drag (a swipe or a pan) or a slow press is not a tap, so pinch, swipe to
 * page and long press keep their own meaning.
 */
export function createDoubleTapDetector() {
  let down: TapPoint | null = null;
  let last: TapPoint | null = null;
  return {
    /** The system took the touch: nothing in flight counts as a tap. */
    cancel() {
      down = null;
      last = null;
    },
    start(fingers: number, point: TapPoint) {
      if (fingers > 1) {
        down = null;
        last = null;
        return;
      }
      down = point;
    },
    /** True when this lift completes a double-tap. */
    end(fingersLeft: number, point: TapPoint): boolean {
      const pressed = down;
      if (!pressed || fingersLeft > 0) return false;
      down = null;
      const tap = Math.hypot(point.x - pressed.x, point.y - pressed.y) <= TAP_SLOP &&
        point.at - pressed.at <= TAP_MS;
      if (!tap) {
        last = null;
        return false;
      }
      const previous = last;
      if (previous && point.at - previous.at <= DOUBLE_TAP_GAP_MS &&
        Math.hypot(point.x - previous.x, point.y - previous.y) <= DOUBLE_TAP_DISTANCE) {
        last = null;
        return true;
      }
      last = point;
      return false;
    },
  };
}
