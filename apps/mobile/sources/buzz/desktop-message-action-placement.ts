type Bounds = Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>;
type Size = Pick<DOMRectReadOnly, 'width' | 'height'>;
type Position = { left: number; top: number };

function intersects(a: Bounds, b: Bounds) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/** Try the usual corner first, then slide along the viewport and control edges. */
export function findDesktopMessageActionPosition(
  row: Bounds, viewport: Bounds, controls: readonly Bounds[], { width, height }: Size,
): Position | undefined {
  const minLeft = Math.max(viewport.left, row.left - width);
  const maxLeft = Math.min(viewport.right - width, row.right);
  const minTop = Math.max(viewport.top, row.top - height);
  const maxTop = Math.min(viewport.bottom - height, row.bottom);
  if (minLeft > maxLeft || minTop > maxTop) return;

  const preferredLeft = row.right - width;
  const preferredTop = row.top;
  const lefts = new Set([minLeft, maxLeft, Math.min(maxLeft, Math.max(minLeft, preferredLeft))]);
  const tops = new Set([minTop, maxTop, Math.min(maxTop, Math.max(minTop, preferredTop))]);
  for (const control of controls) {
    if (control.left - width >= minLeft && control.left - width <= maxLeft) lefts.add(control.left - width);
    if (control.right >= minLeft && control.right <= maxLeft) lefts.add(control.right);
    if (control.top - height >= minTop && control.top - height <= maxTop) tops.add(control.top - height);
    if (control.bottom >= minTop && control.bottom <= maxTop) tops.add(control.bottom);
  }

  let best: Position | undefined;
  let bestDistance = Infinity;
  for (const left of lefts) {
    for (const top of tops) {
      const distance = Math.abs(left - preferredLeft) + Math.abs(top - preferredTop);
      if (distance >= bestDistance) continue;
      const box = { left, top, right: left + width, bottom: top + height };
      // Sharing an edge keeps the toolbar reachable when the pointer leaves the text.
      const besideRow = box.right <= row.left || box.left >= row.right;
      const outsideRow = box.bottom <= row.top || box.top >= row.bottom;
      if ((besideRow && outsideRow) || controls.some(control => intersects(box, control))) continue;
      best = { left, top };
      bestDistance = distance;
    }
  }
  return best;
}

const CONTROL_SELECTOR = 'button, [role="button"], a[href], [role="link"], input, textarea, select, [tabindex="0"]';
const FOCUS_OUTLINE_SPACE = 4;

function visibleControls(root: Element, viewport: Bounds) {
  const controls: Bounds[] = [];
  for (const control of root.querySelectorAll(CONTROL_SELECTOR)) {
    if (control.closest('.transcript-pointer-actions') || control.matches('[data-testid^="copy-message-"]')) continue;
    const box = control.getBoundingClientRect();
    if (!box.width || !box.height || !intersects(box, viewport)) continue;
    controls.push({
      left: box.left - FOCUS_OUTLINE_SPACE,
      top: box.top - FOCUS_OUTLINE_SPACE,
      right: box.right + FOCUS_OUTLINE_SPACE,
      bottom: box.bottom + FOCUS_OUTLINE_SPACE,
    });
  }
  return controls;
}

/** Place the active toolbar without using any space in the message layout. */
export function placeDesktopMessageActions(toolbar: HTMLElement | null) {
  const row = toolbar?.parentElement;
  if (!toolbar || !row) return;
  toolbar.style.removeProperty('--transcript-actions-top');
  toolbar.style.removeProperty('--transcript-actions-right');
  toolbar.style.removeProperty('--transcript-actions-width');
  delete toolbar.dataset.transcriptActionsOccluded;
  if (!row.querySelector('.transcript-code-fence')) return;

  const bounds = row.getBoundingClientRect();
  const scroller = row.closest('[data-testid="chat-messages"]');
  const windowBounds = scroller?.getBoundingClientRect();
  const viewport = {
    left: Math.max(0, windowBounds?.left ?? 0),
    top: Math.max(0, windowBounds?.top ?? 0),
    right: Math.min(window.innerWidth, windowBounds?.right ?? window.innerWidth),
    bottom: Math.min(window.innerHeight, windowBounds?.bottom ?? window.innerHeight),
  };
  const controls = visibleControls(scroller ?? row, viewport);
  const natural = toolbar.getBoundingClientRect();
  let width = natural.width;
  let position = findDesktopMessageActionPosition(bounds, viewport, controls, natural);
  const button = toolbar.firstElementChild?.getBoundingClientRect();
  if (!position && button?.width && button.height) {
    const bordersX = toolbar.offsetWidth - toolbar.clientWidth;
    const bordersY = toolbar.offsetHeight - toolbar.clientHeight;
    const columns = Math.max(1, Math.round((natural.width - bordersX) / button.width));
    for (let count = columns - 1; count > 0 && !position; count--) {
      width = count * button.width + bordersX;
      const height = Math.ceil(toolbar.childElementCount / count) * button.height + bordersY;
      position = findDesktopMessageActionPosition(bounds, viewport, controls, { width, height });
    }
  }
  if (!position) {
    toolbar.dataset.transcriptActionsOccluded = '';
    return;
  }
  toolbar.style.setProperty('--transcript-actions-top', `${position.top - bounds.top}px`);
  toolbar.style.setProperty('--transcript-actions-right', `${bounds.right - position.left - width}px`);
  if (width !== natural.width) toolbar.style.setProperty('--transcript-actions-width', `${width}px`);
}
