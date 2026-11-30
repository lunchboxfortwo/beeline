#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { fixture } from '../../../packages/scripts/latency-rig/web-fixtures.mjs';
import { fixtureSignIn } from '../../../packages/scripts/latency-rig/web-signin.mjs';
import { summarizeJitterFrames } from './chat-jitter-analyzer.mjs';

const { workspaceId } = fixture('open-corner');
const listRoute = `/beeline/channels?communityId=${workspaceId}`;
const settleFrames = 12;
const timeout = 15_000;
const singleLineDraft = 'Wrap this sentence';
const multiLine = 'A message that grows\nacross several lines\nwhile the transcript follows.';

const usage = `Usage: node apps/mobile/scripts/measure-chat-jitter-web.mjs --mode mobile|desktop --scheme dark|light --out DIR [--strict]

Use the database fixture created by run-chat-jitter-web.sh. Set CHAT_JITTER_WEB_ORIGIN,
CHAT_JITTER_BACKEND and BEELINE_REVIEW_SECRET for an already running local fixture.
Set CHROME to use a system Chromium instead of the Playwright-managed browser.`;

function loopbackOrigin(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.href !== url.origin + '/'
  )
    throw new Error('Expected a loopback HTTP origin');
  return url;
}

function installFrameRecorder({ room, desktop }) {
  const frames = [];
  const nodes = new WeakMap();
  let nextNode = 1;
  let anchorId = null;
  let messageMarker = null;
  let acceptBadge = false;
  let frameIndex = 0;
  let chatListBackCount = 0;
  const isChatList = () => location.pathname.replace(/\/$/, '') === '/beeline/channels';
  if (desktop) {
    addEventListener('popstate', () => {
      if (isChatList()) chatListBackCount++;
    });
  }
  const box = (element) => {
    if (!element?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
    const { top, right, bottom, left, width, height } = element.getBoundingClientRect();
    return width && height ? { top, right, bottom, left, width, height } : null;
  };
  const byId = (id) => Array.from(document.querySelectorAll(`[data-testid="${id}"]`)).find(box);
  const rows = (transcript) =>
    Array.from(transcript.querySelectorAll('[data-testid^="chat-message-"]')).flatMap((element) => {
      const rect = box(element);
      return rect ? [{ id: element.dataset.testid, rect, element }] : [];
    });
  const visibleRows = (transcriptRows, bounds) =>
    transcriptRows.filter(
      ({ rect }) => bounds && rect.top < bounds.bottom && rect.bottom > bounds.top,
    );
  const alpha = (color) => {
    if (color === 'transparent') return 0;
    const rgba = color.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/);
    const modern = color.match(/\/\s*([\d.]+)(%)?\s*\)$/);
    if (rgba) return Number(rgba[1]);
    if (modern) return Number(modern[1]) / (modern[2] ? 100 : 1);
    return 1;
  };
  const position = (node) => {
    const layers = [];
    let translateY = 0;
    for (
      let current = node;
      current && current !== document.body;
      current = current.parentElement
    ) {
      const transform = getComputedStyle(current).transform;
      if (transform === 'none') continue;
      const offset = new DOMMatrixReadOnly(transform).m42;
      translateY += offset;
      if (offset) layers.push({ id: current.dataset.testid ?? null, y: offset });
    }
    return { translateY: node ? translateY : null, transformLayers: layers };
  };
  const headerState = () => {
    const node = byId('shared-tab-header');
    if (!node) return null;
    // The wrapper positions the shared header. A child may paint its full background.
    const rect = box(node);
    const backgroundColor = getComputedStyle(node).backgroundColor;
    const coversHeader = (child) => {
      const bounds = box(child);
      return (
        bounds &&
        bounds.top <= rect.top + 1 &&
        bounds.bottom >= rect.bottom - 1 &&
        bounds.left <= rect.left + 1 &&
        bounds.right >= rect.right - 1
      );
    };
    const layers = [node, ...Array.from(node.querySelectorAll('*')).filter(coversHeader)];
    const opacity = layers.reduce((combined, layer) => {
      const style = getComputedStyle(layer);
      const painted = alpha(style.backgroundColor) * Number(style.opacity);
      return 1 - (1 - combined) * (1 - painted);
    }, 0);
    return { ...rect, backgroundColor, alpha: opacity };
  };

  function sample(tMs) {
    const inputNode = byId('chat-input');
    const composerNode = byId('composer-box');
    const transcript = byId('chat-messages');
    const transcriptRect = box(transcript);
    const transcriptRows = transcript ? rows(transcript) : [];
    const visible = visibleRows(transcriptRows, transcriptRect);
    const tail = transcriptRows.reduce(
      (lowest, row) => (!lowest || row.rect.bottom > lowest.bottom ? row.rect : lowest),
      null,
    );
    const composer = box(composerNode);
    const header = headerState();
    const chatRow = box(byId(`room-${room}`));
    const badge = byId('newest-jump-badge');
    let scroll = null;
    if (transcript) {
      const inverted =
        getComputedStyle(transcript).transform !== 'none' &&
        new DOMMatrixReadOnly(getComputedStyle(transcript).transform).m22 < 0;
      const { scrollTop, scrollHeight, clientHeight } = transcript;
      scroll = {
        inverted,
        top: scrollTop,
        height: scrollHeight,
        clientHeight,
        bottomGap: Math.max(0, inverted ? scrollTop : scrollHeight - clientHeight - scrollTop),
        visibleRows: visible.length,
      };
    }

    if (inputNode && !nodes.has(inputNode)) nodes.set(inputNode, nextNode++);
    frames.push({
      index: frameIndex++,
      tMs,
      viewport: {
        width: innerWidth,
        height: innerHeight,
        visualHeight: visualViewport?.height ?? null,
      },
      onChatList: isChatList(),
      chatListBackCount,
      chatListMounted: Boolean(
        byId('room-list-idle') ?? byId('room-list-refreshing') ?? byId('rooms-loader-gate'),
      ),
      title: box(byId('chat-title') ?? byId('chat-title-skeleton')),
      header,
      chatRow,
      headerRowOverlap:
        header && chatRow && chatRow.left < header.right && header.left < chatRow.right
          ? Math.max(0, Math.min(header.bottom, chatRow.bottom) - Math.max(header.top, chatRow.top))
          : 0,
      composer,
      input: inputNode
        ? {
            ...box(inputNode),
            nodeId: nodes.get(inputNode),
            focused: document.activeElement === inputNode,
            length: inputNode.value.length,
          }
        : null,
      ...position(composerNode),
      transcript: transcriptRect,
      scroll,
      transcriptGap: composer && transcriptRect ? composer.top - transcriptRect.bottom : null,
      tailGap: composer && tail ? composer.top - tail.bottom : null,
      anchor: anchorId ? (transcriptRows.find(({ id }) => id === anchorId)?.rect ?? null) : null,
      messagePresent:
        Boolean(
          messageMarker &&
          transcriptRows.some(({ element }) => element.textContent.includes(messageMarker)),
        ) || Boolean(acceptBadge && badge),
      threadsOpen: byId('threads-dropdown-trigger')?.getAttribute('aria-expanded') === 'true',
    });
    if (frames.length > 2400) frames.shift();
    requestAnimationFrame(sample);
  }

  window.chatJitter = {
    frames,
    trackMessage(text, useBadge) {
      messageMarker = text;
      acceptBadge = useBadge;
    },
    trackAnchor() {
      const transcript = byId('chat-messages');
      const bounds = box(transcript);
      const fullyVisible = visibleRows(rows(transcript), bounds)
        .filter(({ rect }) => rect.top >= bounds.top && rect.bottom <= bounds.bottom)
        .sort((a, b) => a.rect.top - b.rect.top);
      anchorId = fullyVisible[0]?.id ?? null;
      return anchorId;
    },
  };
  requestAnimationFrame(sample);
}

function visible(page, id) {
  return page.getByTestId(id).filter({ visible: true }).first();
}

async function session(browser, options, storageState) {
  const { mode, scheme, origin, backend } = options;
  const mobile = mode === 'mobile';
  const context = await browser.newContext({
    baseURL: origin.origin,
    colorScheme: scheme,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: mobile ? 2 : 1,
    serviceWorkers: 'block',
    storageState,
  });
  context.setDefaultTimeout(timeout);
  context.setDefaultNavigationTimeout(timeout);
  await context.route('**/*', (route) => {
    const { origin: target } = new URL(route.request().url());
    return target === origin.origin || target === backend.origin ? route.continue() : route.abort();
  });
  await context.routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url());
    if (url.protocol === 'ws:' && url.host === backend.host) socket.connectToServer();
    else socket.close();
  });
  return context;
}

async function senderState({ origin, backend }) {
  const response = await fetch(new URL('/v1/auth/github/exchange', backend), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ oidcToken: 'local:chat-jitter-sender' }),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`Local sender sign-in failed (${response.status})`);
  const { identityId, accessToken, accessExpiresAt, refreshToken } = await response.json();
  return {
    cookies: [],
    origins: [
      {
        origin: origin.origin,
        localStorage: [
          { name: 'buzzy.monolith.identity.v1', value: identityId },
          { name: 'buzzy.monolith.refresh.v1', value: refreshToken },
          {
            name: 'buzzy.monolith.access.v1',
            value: JSON.stringify({
              identityId,
              token: accessToken,
              expiresAt: accessExpiresAt,
              server: backend.origin,
            }),
          },
          { name: `@beeline/community/active/${identityId}`, value: workspaceId },
        ],
      },
    ],
  };
}

function useWorkspace(state, origin) {
  const storage = state.origins.find((entry) => entry.origin === origin.origin)?.localStorage;
  const identity = storage?.find(({ name }) => name === 'buzzy.monolith.identity.v1')?.value;
  if (!identity) throw new Error('Review sign-in did not create a local session');
  storage.push({ name: `@beeline/community/active/${identity}`, value: workspaceId });
  return state;
}

function waitForSample(page, field, expected) {
  return page.waitForFunction(
    ([key, value]) => window.chatJitter?.frames.at(-1)?.[key] === value,
    [field, expected],
  );
}

async function waitFrames(page, count = settleFrames) {
  const index = await page.evaluate(() => window.chatJitter.frames.at(-1)?.index ?? -1);
  await page.waitForFunction(
    (target) => window.chatJitter.frames.at(-1)?.index >= target,
    index + count,
  );
}

function waitChat(page) {
  return Promise.all([
    visible(page, 'chat-input').waitFor(),
    page.waitForFunction(() => window.chatJitter.frames.at(-1)?.scroll?.visibleRows > 0),
  ]);
}

async function send(page, text) {
  const input = visible(page, 'chat-input');
  await input.fill(text);
  await visible(page, 'chat-send').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="chat-input"]')?.value === '',
  );
  await visible(page, 'chat-messages')
    .getByText(text.split('\n')[0], { exact: text.indexOf('\n') < 0 })
    .waitFor();
}

async function capture(browser, options, state) {
  const { mode, out, roomId } = options;
  const chatRoute = `/beeline/chat/${roomId}?communityId=${workspaceId}`;
  const context = await session(browser, options, state);
  await context.addInitScript(installFrameRecorder, { room: roomId, desktop: mode === 'desktop' });
  const page = await context.newPage();
  const scenarios = [];
  let singleLineHeight;
  const room =
    mode === 'desktop'
      ? visible(page, 'desktop-chat-tree').getByTestId(`room-${roomId}`)
      : visible(page, `room-${roomId}`);
  const back = async () => {
    if (mode === 'mobile') {
      await visible(page, 'chat-back').click();
      await waitForSample(page, 'onChatList', true);
      await visible(page, 'shared-tab-header').waitFor();
    } else {
      // The desktop sidebar stays mounted while the center opens a Chat.
      // Give the browser a known same-document Chats entry even on a deep
      // link or when the desktop's first-Chat redirect replaced its entry.
      const before = await page.evaluate((path) => {
        const { state } = history;
        const current = location.href;
        history.replaceState(null, '', path);
        history.pushState(state, '', current);
        const frame = window.chatJitter.frames.at(-1);
        return { index: frame.index, count: frame.chatListBackCount, nodeId: frame.input?.nodeId };
      }, listRoute);
      await page.goBack({ waitUntil: 'commit' });
      // Desktop can replace the Chats route with its first Chat before the
      // next paint. Observe the Back event and the center pane's response.
      await page.waitForFunction(
        ({ index, count, nodeId }) =>
          window.chatJitter.frames.some(
            (frame) =>
              frame.index > index &&
              frame.chatListBackCount > count &&
              (frame.chatListMounted || frame.input?.nodeId !== nodeId),
          ),
        before,
      );
    }
    await room.waitFor();
  };
  const record = async (id, action, { navigation = false } = {}) => {
    try {
      if (!navigation) await waitFrames(page, 2);
      const start = navigation
        ? null
        : await page.evaluate(() => ({
            index: window.chatJitter.frames.at(-1).index,
            timeOrigin: performance.timeOrigin,
          }));
      await action();
      await waitFrames(page);
      const frames = await page.evaluate((baseline) => {
        if (baseline && performance.timeOrigin !== baseline.timeOrigin) {
          throw new Error('Interaction replaced the recorder document');
        }
        return window.chatJitter.frames.filter(({ index }) => index >= (baseline?.index ?? 0));
      }, start);
      if (frames.length <= settleFrames || frames[0].index !== (start?.index ?? 0))
        throw new Error('Incomplete frame window');
      const summary = summarizeJitterFrames(id, frames, { singleLineHeight });
      scenarios.push({ id, entry: navigation ? 'document' : 'interaction', ...summary, frames });
      const kinds = Object.entries(summary.counts)
        .map(([kind, count]) => `${kind} (${count})`)
        .join(', ');
      console.log(`${id} (${summary.frameCount} frames) ${kinds || 'clean'}`);
    } catch (error) {
      throw new Error(`${id} capture failed: ${error.message}`, { cause: error });
    }
  };
  try {
    // The init script starts at document creation so the first transcript
    // paint is sampled even when navigation resolves before a recorder call.
    await record(
      'A1',
      async () => {
        await page.goto(chatRoute, { waitUntil: 'domcontentloaded' });
        await waitChat(page);
      },
      { navigation: true },
    );
    await record('B1', back);
    if (mode === 'desktop' && new URL(page.url()).pathname === `/beeline/chat/${roomId}`) {
      // When Chats auto-opens the same Room, select another row before the
      // measured sidebar tap so the warm open changes the active Chat.
      const otherRoom = fixture('open-corner').roomId;
      await visible(page, 'desktop-chat-tree').getByTestId(`room-${otherRoom}`).click();
      await page.waitForURL(`**/beeline/chat/${otherRoom}**`);
    }
    await record('A2', async () => {
      await room.click();
      await page.waitForURL(`**/beeline/chat/${roomId}**`);
      await waitChat(page);
    });
    await record('B2', back);
    await room.click();
    await waitChat(page);
    const input = visible(page, 'chat-input');
    await input.focus();
    await waitFrames(page);
    singleLineHeight = await page.evaluate(() => window.chatJitter.frames.at(-1).composer.height);
    await page.waitForFunction(() => window.chatJitter.frames.at(-1)?.scroll?.bottomGap <= 8);

    await record('C1', async () => {
      // Long words with spaces exercise actual line wrapping in addition to
      // explicit line breaks. insertText preserves ordinary browser input events.
      await page.keyboard.insertText(
        `${singleLineDraft} across the composer width. `.repeat(5).trimEnd(),
      );
      await page.keyboard.insertText('\nAnother line');
      await page.waitForFunction(
        (height) => window.chatJitter.frames.at(-1)?.composer?.height > height + 4,
        singleLineHeight,
      );
    });
    await record('C2', async () => {
      await input.evaluate((node, prefix) => {
        node.setSelectionRange(prefix.length, node.value.length);
      }, singleLineDraft);
      await input.press('Backspace');
      await page.waitForFunction(
        (length) => window.chatJitter.frames.at(-1)?.input?.length === length,
        singleLineDraft.length,
      );
      if ((await input.inputValue()) !== singleLineDraft)
        throw new Error('Expected the single-line draft');
    });

    const fullViewport = page.viewportSize();
    await record('D1', async () => {
      await page.setViewportSize({ ...fullViewport, height: fullViewport.height - 280 });
      await page.waitForFunction(
        (height) => window.chatJitter.frames.at(-1)?.viewport.height === height,
        fullViewport.height - 280,
      );
    });
    await record('D2', async () => {
      await page.setViewportSize(fullViewport);
      await page.waitForFunction(
        (height) => window.chatJitter.frames.at(-1)?.viewport.height === height,
        fullViewport.height,
      );
    });

    const tag = randomUUID().slice(0, 8);
    for (const [id, text] of [
      ['E1', `Jitter send ${tag}`],
      ['E2', `Jitter send multiline ${tag}\n${multiLine}`],
    ]) {
      await input.fill(text);
      await input.focus();
      await waitFrames(page);
      if (
        id === 'E2' &&
        (await page.evaluate(() => window.chatJitter.frames.at(-1).composer.height)) <=
          singleLineHeight + 4
      ) {
        throw new Error('E2 requires a multiline draft that grows the composer');
      }
      await record(id, async () => {
        await visible(page, 'chat-send').click();
        await visible(page, 'chat-messages')
          .getByText(text.split('\n')[0], { exact: id === 'E1' })
          .waitFor();
        await page.waitForFunction(() => window.chatJitter.frames.at(-1)?.input?.length === 0);
      });
    }

    const sender = await session(browser, options, await senderState(options));
    try {
      const source = await sender.newPage();
      await source.goto(chatRoute, { waitUntil: 'domcontentloaded' });
      await visible(source, 'chat-input').waitFor();
      await page.bringToFront();
      await page.waitForFunction(() => window.chatJitter.frames.at(-1)?.scroll?.bottomGap <= 8);
      for (const id of ['F1', 'F2']) {
        const reading = id === 'F2';
        if (reading) {
          const transcript = visible(page, 'chat-messages');
          const overflow = await transcript.evaluate(
            (node) => node.scrollHeight - node.clientHeight,
          );
          if (overflow <= 8) {
            // A short rendered history can fit even when the server has more
            // rows. Keep the layout mode and give the test a real scroll range.
            await page.setViewportSize({ ...fullViewport, height: fullViewport.height - 280 });
            await waitFrames(page);
          }
          await transcript.hover();
          // Chromium may reverse the wheel delta for a CSS-inverted list.
          await page.mouse.wheel(0, -420);
          await waitFrames(page, 6);
          if ((await page.evaluate(() => window.chatJitter.frames.at(-1).scroll.bottomGap)) <= 8) {
            await page.mouse.wheel(0, 420);
          }
          await page
            .waitForFunction(() => window.chatJitter.frames.at(-1)?.scroll?.bottomGap > 8)
            .catch(async () => {
              const scroll = await page.evaluate(() => window.chatJitter.frames.at(-1).scroll);
              throw new Error(`F2 could not scroll into history: ${JSON.stringify(scroll)}`);
            });
          await waitFrames(page);
          if (!(await page.evaluate(() => window.chatJitter.trackAnchor()))) {
            throw new Error('F2 needs a fully visible history anchor');
          }
          if (await visible(page, 'newest-jump-badge').isVisible())
            throw new Error('F2 needs a clean unread baseline');
        }
        const text = `Jitter incoming ${id} ${tag}`;
        await page.evaluate(
          ([value, badge]) => window.chatJitter.trackMessage(value, badge),
          [text, reading],
        );
        await record(id, async () => {
          await send(source, text);
          await waitForSample(page, 'messagePresent', true);
        });
      }
    } finally {
      await sender.close();
    }

    if (page.viewportSize().height !== fullViewport.height) {
      await page.setViewportSize(fullViewport);
      await waitFrames(page);
    }
    const trigger = visible(page, 'threads-dropdown-trigger');
    await record('G1', async () => {
      await trigger.click();
      await waitForSample(page, 'threadsOpen', true);
      await visible(page, 'threads-dropdown-list').waitFor();
      await waitFrames(page);
      await trigger.click();
      await waitForSample(page, 'threadsOpen', false);
    });

    const anomalyFrames = scenarios.reduce(
      (total, scenario) => total + new Set(scenario.anomalies.map(({ frame }) => frame)).size,
      0,
    );
    await writeFile(
      resolve(out, 'chat-jitter.json'),
      JSON.stringify(
        {
          version: 1,
          mode,
          scheme: options.scheme,
          roomId,
          singleLineHeight,
          anomalyFrames,
          scenarios,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(
      `${mode} ${options.scheme} (${scenarios.length} scenarios, ${anomalyFrames} frames with anomalies)`,
    );
    if (options.strict && anomalyFrames) process.exitCode = 1;
  } catch (error) {
    const recentFrames = await page
      .evaluate(() => window.chatJitter?.frames.slice(-60))
      .catch(() => []);
    await writeFile(
      resolve(out, 'incomplete.json'),
      JSON.stringify(
        {
          mode,
          scheme: options.scheme,
          completed: scenarios.map(({ id }) => id),
          recentFrames,
        },
        null,
        2,
      ) + '\n',
    );
    throw error;
  } finally {
    await context.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'mobile' },
      scheme: { type: 'string', default: 'dark' },
      out: { type: 'string' },
      strict: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(usage);
  if (
    !['mobile', 'desktop'].includes(values.mode) ||
    !['dark', 'light'].includes(values.scheme) ||
    !values.out
  ) {
    throw new Error(usage);
  }
  const secret = process.env.BEELINE_REVIEW_SECRET;
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(secret ?? ''))
    throw new Error('Set a local BEELINE_REVIEW_SECRET');
  const origin = loopbackOrigin(process.env.CHAT_JITTER_WEB_ORIGIN ?? 'http://127.0.0.1:9282');
  const backend = loopbackOrigin(process.env.CHAT_JITTER_BACKEND ?? 'http://127.0.0.1:9280');
  const roomName =
    values.mode === 'desktop'
      ? 'approve-merge'
      : values.scheme === 'light'
        ? 'close-corner'
        : 'open-corner';
  const options = { ...values, origin, backend, roomId: fixture(roomName).roomId };
  await mkdir(values.out, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  try {
    const signIn = await session(browser, options);
    let state;
    try {
      state = useWorkspace(await fixtureSignIn(signIn, secret), origin);
    } finally {
      await signIn.close();
    }
    await capture(browser, options, state);
  } catch (error) {
    throw new Error(error.message.replaceAll(secret, '[review secret]'));
  } finally {
    await browser.close();
  }
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
