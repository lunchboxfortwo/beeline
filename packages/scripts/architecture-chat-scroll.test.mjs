import assert from 'node:assert/strict';
import test from 'node:test';
import { checkChatScroll } from './architecture-chat-scroll.mjs';

const file = 'apps/mobile/sources/app/(app)/beeline/chat/Transcript.tsx';
for (const code of [
  'React.useLayoutEffect(render)',
  'import { useLayoutEffect as effect } from "react"; effect(render)',
  'for (const row of rowNodesRef.current.values()) row.getBoundingClientRect()',
  'const rows = rowNodesRef.current; for (const row of rows.values()) row.getBoundingClientRect()',
  'node.scrollTop++',
  '--node.scrollTop',
  'rowNodesRef.current.forEach(row => row.getBoundingClientRect())',
  ...['scrollTo', 'scrollToOffset', 'scrollToIndex', 'scrollToEnd'].map(name => 'list?.' + name + '({})'),
  'node.scrollTop = 0',
  'scrollTo(scroll, 0, offset, false)',
]) test(code, () => assert.equal(checkChatScroll(file, code).length, 1));

test('limits checks to chat owners and permits single-row reads', () => {
  assert.deepEqual(checkChatScroll(file, 'useLayoutEffect(fn, []); row.getBoundingClientRect()'), []);
  assert.deepEqual(checkChatScroll(file, 'const rows = rowNodesRef.current; function measure(rows) { for (const row of rows) row.getBoundingClientRect() }'), []);
  assert.deepEqual(checkChatScroll('apps/mobile/sources/settings.ts', 'node.scrollTo(0)'), []);
  assert.deepEqual(checkChatScroll('apps/mobile/sources/buzz/transcript-scroll-adapters.ts', 'node.scrollTop = 0'), []);
});
