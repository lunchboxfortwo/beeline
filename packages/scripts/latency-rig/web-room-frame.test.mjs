import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeRoomFrame } from './web-room-frame.mjs';
function fixture() {
  const element = (textContent = '') => ({ textContent, parentElement: null, hidden: false,
    getBoundingClientRect: () => ({ left: 10, right: 110, top: 10, bottom: 110, width: 100, height: 100 }),
    matches: () => true, closest: () => null, getAttribute: () => null, contains: (hit) => hit === answer || hit === composer });
  const answer = element('streamed answer '.repeat(640).trimEnd());
  const composer = element();
  const document = {
    defaultView: { innerWidth: 800, innerHeight: 600,
      getComputedStyle: e => ({ display: 'block', visibility: e.hidden ? 'hidden' : 'visible', opacity: '1' }) },
    elementFromPoint: () => answer,
    querySelectorAll: selector => selector.includes('chat-input') ? [composer] : selector.includes('chat-title') ? [{...answer, textContent: 'Rig room 001'}] : /loader|room-read-only/.test(selector) ? [] : [answer],
  };
  return { document, answer, composer };
}
test('accepts the complete visible fixture only', () => {
  const {document, answer, composer} = fixture();
  assert.equal(completeRoomFrame(document, 'large'), true);
  composer.disabled = true;
  assert.equal(completeRoomFrame(document, 'large'), false);
  composer.disabled = false;
  answer.textContent = 'streamed answer';
  assert.equal(completeRoomFrame(document, 'large'), false);
  answer.textContent = 'streamed answer '.repeat(640).trimEnd();
  answer.hidden = true;
  assert.equal(completeRoomFrame(document, 'large'), false);
  answer.hidden = false; composer.hidden = true;
  assert.equal(completeRoomFrame(document, 'large'), false);
});
test('rejects offscreen, covered and aria-hidden Rooms despite nonzero layout', () => {
  for (const kind of ['offscreen', 'covered', 'hiddenParent']) {
    const {document, answer} = fixture();
    if (kind === 'offscreen') answer.getBoundingClientRect = () => ({left:10,right:110,top:700,bottom:800,width:100,height:100});
    if (kind === 'covered') document.elementFromPoint = () => ({});
    if (kind === 'hiddenParent') answer.parentElement = { parentElement:null, getAttribute: () => 'true' };
    assert.equal(completeRoomFrame(document, 'large'), false, kind);
  }
});

test('Chrome rejects a disabled composer and accepts an explicitly archived Room', async () => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<main data-testid="room-frame-test"><h1 data-testid="chat-title">Rig room 001</h1>' +
      '<div data-testid="chat-message-text-large">' + 'streamed answer '.repeat(640).trimEnd() +
      '</div><textarea data-testid="chat-input" disabled></textarea></main>');
    await page.addStyleTag({content: 'h1 {position:fixed;top:0;background:white} textarea {position:fixed;bottom:0}'});
    const check = () => page.evaluate(`(${completeRoomFrame})(document, "large")`);
    assert.equal(await check(), false);
    await page.locator('textarea').evaluate(input => input.disabled = false);
    assert.equal(await check(), true);
    await page.locator('textarea').evaluate(input => input.outerHTML = '<footer data-testid="room-read-only">Room archived (read-only)</footer>');
    await page.locator('footer').scrollIntoViewIfNeeded();
    assert.equal(await check(), true);
    const target = page.getByTestId('chat-message-text-large');
    const inspect = () => page.evaluate(`(${completeRoomFrame})(document, "large", true)`);
    await target.evaluate(row => row.textContent = 'partial');
    assert.deepEqual(await inspect(), { blank: false, wrongRoom: false, staleTail: true, missingTarget: false, disabledInput: false });
    await target.evaluate(row => row.dataset.testid = 'chat-message-text-other');
    assert.deepEqual(await inspect(), { blank: false, wrongRoom: false, staleTail: false, missingTarget: true, disabledInput: false });
    await page.getByTestId('chat-message-text-other').evaluate(row => {
      row.dataset.testid = 'chat-message-text-large';
      row.textContent = 'streamed answer '.repeat(640).trimEnd();
    });
    await page.locator('h1').evaluate(title => title.textContent = 'Rig room 002');
    assert.equal(await check(), false);
  } finally {
    await browser.close();
  }
});
