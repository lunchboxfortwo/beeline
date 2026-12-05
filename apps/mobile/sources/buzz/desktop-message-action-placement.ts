type Bounds = Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>;
type Size = Pick<DOMRectReadOnly, 'width' | 'height'>;
type Position = { left: number; top: number };

let openPopover: { toolbar: HTMLElement; close: () => void } | undefined;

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

function visibleControls(viewport: Bounds, trigger?: HTMLElement, previewRow?: HTMLElement) {
  const controls: Bounds[] = [];
  for (const control of document.body.querySelectorAll(CONTROL_SELECTOR)) {
    if (control.closest('.transcript-pointer-actions') || control.matches('[data-testid^="copy-message-"]')) continue;
    if (control === trigger || (control.matches('.transcript-compact-actions') && getComputedStyle(control).pointerEvents === 'none')) continue;
    // In a packed pane the compact button can sit on the preview. Keep its
    // Open label and the surrounding controls clear.
    const openLabel = previewRow?.contains(control) && control.matches('[data-testid="code-open"]')
      ? control.querySelector('.transcript-code-open-label')
      : null;
    const box = (openLabel ?? control).getBoundingClientRect();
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

function transcriptViewport(row: HTMLElement) {
  const bounds = row.closest('[data-testid="chat-messages"]')?.getBoundingClientRect();
  return {
    left: Math.max(0, bounds?.left ?? 0),
    top: Math.max(0, bounds?.top ?? 0),
    right: Math.min(window.innerWidth, bounds?.right ?? window.innerWidth),
    bottom: Math.min(window.innerHeight, bounds?.bottom ?? window.innerHeight),
  };
}

export function positionCompactMessageAction(trigger: HTMLElement) {
  const row = trigger.closest<HTMLElement>('.transcript-pointer-row');
  if (!row) return;
  const bounds = row.getBoundingClientRect();
  const viewport = transcriptViewport(row);
  const visibleRow = {
    left: Math.max(bounds.left, viewport.left),
    top: Math.max(bounds.top, viewport.top),
    right: Math.min(bounds.right, viewport.right),
    bottom: Math.min(bounds.bottom, viewport.bottom),
  };
  const size = trigger.getBoundingClientRect();
  const text = [...row.querySelectorAll('[data-testid="code-short-body"], [data-testid="code-inscription"]')]
    .map(node => node.getBoundingClientRect());
  const position = findDesktopMessageActionPosition(bounds, visibleRow, [...visibleControls(viewport, trigger), ...text], size)
    ?? findDesktopMessageActionPosition(bounds, visibleRow, visibleControls(viewport, trigger, row), size);
  trigger.toggleAttribute('data-transcript-compact-placed', Boolean(position));
  if (!position) return;
  trigger.style.top = `${position.top - bounds.top}px`;
  trigger.style.right = `${bounds.right - position.left - size.width}px`;
}

/** Look in the desktop chrome when the scroll viewport cannot hold the toolbar. */
export function findPositionOutsideTranscript(
  row: Bounds, viewport: Bounds, windowBounds: Bounds, controls: readonly Bounds[], size: Size,
) {
  const rowBounds = { left: row.left, top: row.top, right: row.right, bottom: row.bottom };
  const above = { left: viewport.left, right: viewport.right, top: windowBounds.top, bottom: viewport.top };
  const below = { left: viewport.left, right: viewport.right, top: viewport.bottom, bottom: windowBounds.bottom };
  const left = { ...windowBounds, right: viewport.left };
  const right = { ...windowBounds, left: viewport.right };
  const aboveAnchor = { ...rowBounds, top: viewport.top - size.height, bottom: viewport.top };
  const belowAnchor = { ...rowBounds, top: viewport.bottom, bottom: viewport.bottom + size.height };
  const leftAnchor = { ...rowBounds, left: viewport.left - size.width, right: viewport.left };
  const rightAnchor = { ...rowBounds, left: viewport.right, right: viewport.right + size.width };
  return findDesktopMessageActionPosition(aboveAnchor, above, controls, size)
    ?? findDesktopMessageActionPosition(belowAnchor, below, controls, size)
    ?? findDesktopMessageActionPosition(leftAnchor, left, controls, size)
    ?? findDesktopMessageActionPosition(rightAnchor, right, controls, size);
}

export function closeDesktopMessageActionPopover(toolbar: HTMLElement | null) {
  if (!openPopover || openPopover.toolbar !== toolbar) return;
  const { close } = openPopover;
  openPopover = undefined;
  close();
}

function showDesktopMessageActionPopover(
  toolbar: HTMLElement, row: HTMLElement, viewport: Bounds, size: Size, showCompact: () => void,
) {
  const windowBounds = { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
  const bounds = row.getBoundingClientRect();
  const controls = visibleControls(windowBounds);
  const position = findPositionOutsideTranscript(bounds, viewport, windowBounds, controls, size);
  if (!position) return false;

  if (openPopover) closeDesktopMessageActionPopover(openPopover.toolbar);
  const listeners = new AbortController();
  const { signal } = listeners;
  const close = () => closeDesktopMessageActionPopover(toolbar);
  openPopover = {
    toolbar,
    close: () => {
      listeners.abort();
      toolbar.removeAttribute('popover');
      delete toolbar.dataset.transcriptActionsPopover;
      toolbar.dataset.transcriptActionsDismissed = '';
      toolbar.style.removeProperty('--transcript-actions-top');
      toolbar.style.removeProperty('--transcript-actions-right');
      toolbar.style.removeProperty('--transcript-actions-width');
    },
  };

  const focus = document.activeElement;
  toolbar.style.setProperty('--transcript-actions-top', `${position.top}px`);
  toolbar.style.setProperty('--transcript-actions-right', `${window.innerWidth - position.left - size.width}px`);
  toolbar.style.setProperty('--transcript-actions-width', `${size.width}px`);
  toolbar.dataset.transcriptActionsPopover = '';
  if (typeof toolbar.showPopover === 'function') {
    // The same buttons move to the browser's top layer without being remounted.
    toolbar.setAttribute('popover', 'manual');
    toolbar.showPopover();
  }
  if (focus instanceof HTMLElement && toolbar.contains(focus) && document.activeElement !== focus) {
    focus.focus({ preventScroll: true });
  }

  const inToolbar = (target: EventTarget | null) => target instanceof Node && toolbar.contains(target);
  const inRow = (target: EventTarget | null) => target instanceof Node && row.contains(target);
  const bridgeLeft = Math.min(position.left, bounds.left);
  const bridgeRight = Math.max(position.left + size.width, bounds.right);
  const bridgeTop = Math.min(position.top, Math.max(bounds.top, viewport.top));
  const bridgeBottom = Math.max(position.top + size.height, Math.min(bounds.bottom, viewport.bottom));
  document.addEventListener('pointermove', event => {
    if (inRow(event.target) || toolbar.querySelector(':focus-visible')) return;
    const crossing = event.clientX >= bridgeLeft && event.clientX <= bridgeRight
      && event.clientY >= bridgeTop && event.clientY <= bridgeBottom;
    if (!crossing) close();
  }, { signal, passive: true });
  document.addEventListener('pointerdown', event => {
    if (!inRow(event.target)) close();
  }, { signal });
  toolbar.addEventListener('focusout', event => {
    if (!inToolbar(event.relatedTarget) && (!inRow(event.relatedTarget) || !row.matches(':hover'))) close();
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (inToolbar(document.activeElement)) {
      const controls = [...row.querySelectorAll<HTMLElement>('.transcript-code-fence [tabindex="0"]')];
      const visible = controls.find(control => intersects(control.getBoundingClientRect(), viewport));
      (visible ?? controls[0])?.focus({ preventScroll: Boolean(visible) });
    }
    close();
  }, { signal });
  document.addEventListener('scroll', () => {
    if (!inToolbar(document.activeElement)) close();
  }, { signal, capture: true });
  window.addEventListener('resize', () => {
    const focused = document.activeElement;
    close();
    if (focused instanceof HTMLElement && toolbar.contains(focused)
      && placeDesktopMessageActions(toolbar, showCompact)) {
      focused.focus({ preventScroll: true });
    }
  }, { signal });
  return true;
}

/** Place the active toolbar without using any space in the message layout. */
export function placeDesktopMessageActions(
  toolbar: HTMLElement, showCompact: () => void,
) {
  const row = toolbar?.parentElement;
  if (!row || openPopover?.toolbar === toolbar) return true;
  toolbar.style.removeProperty('--transcript-actions-top');
  toolbar.style.removeProperty('--transcript-actions-right');
  toolbar.style.removeProperty('--transcript-actions-width');
  delete toolbar.dataset.transcriptActionsDismissed;
  if (!row.querySelector('.transcript-code-fence')) return true;

  const bounds = row.getBoundingClientRect();
  const viewport = transcriptViewport(row);
  const controls = visibleControls(viewport);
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
    if (showDesktopMessageActionPopover(toolbar, row, viewport, natural, showCompact)) return true;
    toolbar.dataset.transcriptActionsCompact = '';
    showCompact();
    return false;
  }
  toolbar.style.setProperty('--transcript-actions-top', `${position.top - bounds.top}px`);
  toolbar.style.setProperty('--transcript-actions-right', `${bounds.right - position.left - width}px`);
  if (width !== natural.width) toolbar.style.setProperty('--transcript-actions-width', `${width}px`);
  return true;
}
