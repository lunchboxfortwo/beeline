// Browser-only completion for the deterministic busy Room fixture.
export function completeRoomFrame(document, largeId, inspect = false, title = 'Rig room 001', text = 'streamed answer '.repeat(640).trimEnd()) {
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = document.defaultView.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || node.getAttribute('aria-hidden') === 'true') return false;
    }
    const x = (Math.max(0, rect.left) + Math.min(rect.right, document.defaultView.innerWidth)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(rect.bottom, document.defaultView.innerHeight)) / 2;
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return false;
    const hit = document.elementFromPoint(x, y);
    return hit === element || element.contains(hit);
  };
  const targetSelector = `[data-testid="chat-message-text-${largeId}"]`;
  const target = [...document.querySelectorAll(targetSelector)].find(visible);
  const scope = target?.closest('[data-testid^="room-frame-"]') ?? document;
  const shown = selector => [...scope.querySelectorAll(selector)].filter(visible);
  const header = shown('[data-testid="chat-title"], [data-testid="thread-title"], [data-testid="thread-bar-name"]');
  const bodies = shown('[data-testid^="chat-message-text-"]');
  const inputs = shown('[data-testid="chat-input"]');
  const readOnly = shown('[data-testid="room-read-only"]').length > 0;
  const enabled = inputs.some(input => (input.matches('input, textarea') || input.isContentEditable) && !input.disabled && !input.readOnly &&
    !input.closest(':disabled, [aria-disabled="true"], [aria-readonly="true"], [inert]'));
  const failures = {
    blank: !bodies.length || bodies.some(body => !body.textContent.trim()) ||
      shown('[data-testid="room-surface-loader"], [data-testid="room-hydration-error"]').length > 0,
    wrongRoom: !header.some(node => node.textContent.trim().replace(/^#/, '') === title ||
      node.getAttribute('aria-label') === title),
    staleTail: bodies.length > 0 && target?.textContent !== text,
    missingTarget: !target,
    disabledInput: !enabled && !readOnly,
  };
  return inspect ? failures : !Object.values(failures).some(Boolean);
}
