import { createServer, AddressInfo, spawn, existsSync, mkdtemp, readFile, rm, join, describe, expect, it, WebSocket, WebSocketServer, findChromiumPage, shareChromiumPage, waitForComputerHandback, computerViewToken, computerViewerHtml, createComputerSession, endComputerSession, getComputerSession, refreshComputerSession, squireChannels, squireExpiryConfig, startStrictSquireGateway, HUMAN, OTHER, AGENT, ROOM, testSquire, opened, next, nextType, until, fixtureScope1 } from './test-support-computer-session.test-support.js';

describe('computer session handoff', () => {
const scope1 = fixtureScope1();

  it.skipIf(!existsSync(scope1.chromeBinary))('hands an actual agent-owned Chromium tab to a viewer and waits for handback', async () => {
    let profile = '';
    let chrome!: ReturnType<typeof spawn>;
    let spawnFailed = false;
    try {
      let port = 0;
      for (let attempt = 1; attempt <= 3; attempt++) {
        profile = await mkdtemp(join(process.cwd(), '.computer-e2e-'));
        chrome = spawn(scope1.chromeBinary, [
          '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
          '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
          `--user-data-dir=${profile}`, `${scope1.origin}/page`,
        ], { stdio: ['ignore', 'ignore', 'pipe'] });
        spawnFailed = false;
        let startupError = '';
        chrome.stderr?.on('data', (data: Buffer) => { startupError = (startupError + data.toString()).slice(-4_000); });
        chrome.on('error', (error) => { startupError = error.message; spawnFailed = true; });
        try {
          port = await until(async () => {
            try {
              const found = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
              return found > 0 ? found : undefined;
            } catch { return undefined; }
          }, 15_000);
          break;
        } catch (error) {
          if (!spawnFailed && chrome.exitCode === null && chrome.signalCode === null) {
            chrome.kill('SIGTERM');
            await new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
          }
          await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
          profile = '';
          if (attempt === 3) throw new Error(`Chromium startup failed after 3 attempts: ${startupError || String(error)}`);
        }
      }
      const debugUrl = `http://127.0.0.1:${port}`;
      const page = await until(async () => {
        try { return await findChromiumPage(debugUrl, '/page'); } catch { return undefined; }
      });
      // A browser automation client may already be attached to the shared tab.
      const existingDevtools = new WebSocket(page.webSocketDebuggerUrl!);
      await opened(existingDevtools);
      existingDevtools.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: page.id, upstreamUrl: 'body:', title: 'Live Chrome',
      });
      const access = await computerViewToken(scope1.database, share.id, HUMAN);
      await shareChromiumPage({ page, serverBaseUrl: scope1.origin, shareId: share.id,
        daemonToken: 'test-token', onEnded: async () => {} });
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
      // The server can send its cached frame in the same packet as the upgrade.
      // Listen before open so a static page's only frame cannot be missed.
      let receivedScreen: { decoded: { method?: string; params?: { data?: string } }; binary: boolean } | undefined;
      const receiveScreen = (data: WebSocket.RawData, binary: boolean) => {
        const decoded = JSON.parse(data.toString()) as { method?: string; params?: { data?: string } };
        if (decoded.method === 'Page.screencastFrame' && decoded.params?.data)
          receivedScreen = { decoded, binary };
      };
      viewer.on('message', receiveScreen);
      await opened(viewer);
      const screen = await until(async () => receivedScreen);
      viewer.off('message', receiveScreen);
      expect(screen.binary).toBe(false);
      expect(Buffer.from(screen.decoded.params!.data!, 'base64').subarray(0, 3).toString('hex')).toBe('ffd8ff');
      const agentWait = waitForComputerHandback({ serverBaseUrl: scope1.origin, shareId: share.id, daemonToken: 'test-token' });
      viewer.send(JSON.stringify({ type: 'takeover' }));
      viewer.send(JSON.stringify({ id: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 30, y: 20, button: 'left', clickCount: 1 } }));
      viewer.send(JSON.stringify({ id: 2, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 30, y: 20, button: 'left', clickCount: 1 } }));
      await until(async () => (await findChromiumPage(debugUrl, page.id)).title === 'clicked' ? true : undefined);
      // Copy returns the shared tab's selection to the controlling viewer.
      existingDevtools.send(JSON.stringify({ id: 2, method: 'Runtime.evaluate', params: { expression: 'getSelection().selectAllChildren(document.body)' } }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      const copied = nextType(viewer, 'clipboard');
      viewer.send(JSON.stringify({ type: 'copy' }));
      expect(await copied).toEqual({ type: 'clipboard', text: 'Click' });
      viewer.send(JSON.stringify({ type: 'handback' }));
      viewer.close();
      const answer = await agentWait;
      expect(answer).toMatchObject({ type: 'handoff' });
      expect(answer.events.map((event) => event.name)).toEqual(expect.arrayContaining(['viewer-opened', 'takeover', 'input', 'handback']));
      expect(answer.events.every((event) => Number.isFinite(Date.parse(event.at)))).toBe(true);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('live');
      chrome.kill('SIGTERM');
      await new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
      await until(async () => (await getComputerSession(scope1.database, share.id))?.status === 'ended' ? true : undefined);
      const ended = await fetch(`${scope1.origin}/s/${share.id}?access=${access}`);
      expect(ended.status).toBe(410);
      expect((await fetch(`${scope1.origin}/s/${share.id}/last.jpg`)).status).toBe(404);
      existingDevtools.close();
    } finally {
      if (chrome && !spawnFailed && chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill('SIGTERM');
        await new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
      }
      if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }, 120_000);


  it('Reproduction SB-CENTER-1 and SB-ZOOM-1: opens centred, zooms from the whole page to 4x and stays centred', () => {
    const { viewerLayout, viewerZoomAt } = scope1.viewerLayoutMath;
    // A 1279x936 Squire page in a 900x700 desktop frame opens filling the
    // frame, with the overflow split evenly instead of pinned to the left.
    const opened = viewerLayout({ zoom: 1, left: 0, top: 0, fitted: false }, 900, 700, 1279, 936);
    expect(opened.height).toBeCloseTo(700);
    expect(opened.left).toBeCloseTo((900 - opened.width) / 2);
    expect(opened.top).toBe(0);
    // Zooming out stops at the whole page in view, centred horizontally and pinned to the top.
    const out = viewerLayout(viewerZoomAt(opened, 0.01, 450, 350), 900, 700, 1279, 936);
    expect(out.zoom).toBeCloseTo(opened.minZoom);
    expect(out.zoom).toBeLessThan(1);
    expect(out.width).toBeCloseTo(900);
    expect(out.height).toBeLessThan(700);
    expect(out.left).toBeCloseTo(0);
    expect(out.top).toBe(0);
    // Zooming in keeps the point under the cursor and stops at 4x.
    const inside = viewerLayout(viewerZoomAt(opened, 2, 300, 200), 900, 700, 1279, 936);
    expect((300 - inside.left) / inside.scale).toBeCloseTo((300 - opened.left) / opened.scale);
    expect(viewerLayout(viewerZoomAt(inside, 50, 300, 200), 900, 700, 1279, 936).zoom).toBe(4);
    // A narrower frame or a phone rotation keeps the page centred.
    const narrower = viewerLayout(opened, 760, 700, 1279, 936);
    expect(narrower.left).toBeCloseTo((760 - narrower.width) / 2);
    const phone = viewerLayout({ zoom: 1, left: 0, top: 0, fitted: false }, 390, 800, 1279, 936);
    expect(phone.left).toBeCloseTo((390 - phone.width) / 2);
    const rotated = viewerLayout(phone, 800, 390, 1279, 936);
    expect(rotated.left).toBeCloseTo((800 - rotated.width) / 2);
    // A new remote size opens centred again.
    const resized = viewerLayout({ ...inside }, 900, 700, 1600, 900);
    expect(resized.left).toBeCloseTo((900 - resized.width) / 2);
  });


  it('returns copied page text only to the controlling body viewer', async () => {
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'body-copy', upstreamUrl: 'body:', title: 'Body copy',
    });
    const source = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/source`);
    await opened(source);
    const toSource: Record<string, unknown>[] = [];
    source.on('message', (data) => toSource.push(JSON.parse(data.toString()) as Record<string, unknown>));
    const controller = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${await computerViewToken(scope1.database, share.id, HUMAN)}`);
    const watcher = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${await computerViewToken(scope1.database, share.id, OTHER)}`);
    await Promise.all([opened(controller), opened(watcher)]);
    const watched: string[] = [];
    watcher.on('message', (data) => watched.push(data.toString()));
    try {
      watcher.send(JSON.stringify({ type: 'copy' }));
      controller.send(JSON.stringify({ type: 'takeover' }));
      controller.send(JSON.stringify({ type: 'copy' }));
      await until(async () => toSource.some((message) => message.type === 'copy') ? true : undefined);
      expect(toSource.filter((message) => message.type === 'copy')).toHaveLength(1);
      const copied = nextType(controller, 'clipboard');
      source.send(JSON.stringify({ type: 'clipboard', text: 'selected words' }));
      expect(await copied).toEqual({ type: 'clipboard', text: 'selected words' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(watched.some((raw) => raw.includes('selected words'))).toBe(false);
    } finally {
      controller.close(); watcher.close(); source.close();
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    }
  });


  it.skipIf(!existsSync(scope1.chromeBinary))('Reproduction SB-PASTE-1 and SB-ZOOM-1: pastes the viewer clipboard and zooms on trackpad pinch in the Squire bridge', async () => {
    // The input handlers below follow Squire's live viewer page: it forwards
    // Ctrl/Cmd+letter as a key, pastes clipboard text and forwards wheels.
    // The page answers late, so the test must wait for the viewer canvas.
    const squire = createServer(async (_request, response) => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<!doctype html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
        html,body{margin:0;width:100%;height:100%}body{display:flex;flex-direction:column}#screen{flex:1;min-height:0}</style></head><body>
        <div id="bar"><span id="state"></span><button id="focus">Keyboard</button></div>
        <div id="screen"><canvas id="canvas" tabindex="0" width="1279" height="936"></canvas></div>
        <input id="keyboard" type="text">
        <script>const canvas=document.getElementById('canvas');const socket = new WebSocket(new URL("stream", location.href));
        function send(message){if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(message));}
        function sendText(value){send({type:'text',text:value});}
        function point(event){const r=canvas.getBoundingClientRect();return {x:(event.clientX-r.left)/r.width,y:(event.clientY-r.top)/r.height};}
        canvas.addEventListener('pointerdown',event=>{event.preventDefault();canvas.focus();send({type:'pointer',phase:'down',...point(event)});});
        canvas.addEventListener('wheel',event=>{event.preventDefault();send({type:'wheel',delta_x:event.deltaX,delta_y:event.deltaY,...point(event)});},{passive:false});
        canvas.addEventListener('keydown',event=>{if((event.ctrlKey||event.metaKey||event.altKey)&&/^[a-z]$/i.test(event.key)){
          event.preventDefault();send({type:'key',key:event.key,ctrl:event.ctrlKey,meta:event.metaKey});}});
        document.addEventListener('paste',event=>{if(document.activeElement!==canvas)return;const text=event.clipboardData?.getData('text/plain');
          if(text){event.preventDefault();sendText(text);}});</script></body>`);
    });
    const streams = new WebSocketServer({ noServer: true });
    const forwarded: Record<string, unknown>[] = [];
    squire.on('upgrade', (request, socket, head) => streams.handleUpgrade(request, socket, head, (client) => streams.emit('connection', client, request)));
    streams.on('connection', (socket) => socket.on('message', (data) => forwarded.push(JSON.parse(data.toString()) as Record<string, unknown>)));
    await new Promise<void>((resolve) => squire.listen(0, '127.0.0.1', resolve));
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'squire-paste',
      upstreamUrl: `http://127.0.0.1:${(squire.address() as AddressInfo).port}/s/${'p'.repeat(43)}/`,
    }, testSquire);
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    const profile = await mkdtemp(join(process.cwd(), '.paste-e2e-'));
    const chrome = spawn(scope1.chromeBinary, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${scope1.origin}/s/${share.id}/?access=${access}&embedded=1`,
    ], { stdio: 'ignore' });
    try {
      const port = await until(async () => {
        try {
          const found = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
          return found > 0 ? found : undefined;
        } catch { return undefined; }
      }, 15_000);
      const page = await until(async () => {
        try { return await findChromiumPage(`http://127.0.0.1:${port}`, share.id); } catch { return undefined; }
      });
      const socket = new WebSocket(page.webSocketDebuggerUrl!);
      await opened(socket);
      let serial = 0;
      const pending = new Map<number, (value: { result?: Record<string, unknown>; error?: unknown }) => void>();
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as { id?: number; result?: Record<string, unknown>; error?: unknown };
        if (message.id && pending.has(message.id)) { pending.get(message.id)!(message); pending.delete(message.id); }
      });
      const command = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = ++serial;
        pending.set(id, (message) => message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result ?? {}));
        socket.send(JSON.stringify({ id, method, params }));
      });
      const evaluate = async <T>(expression: string) => {
        const reply = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }) as
          { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
        if (reply.exceptionDetails) throw new Error(`Page script failed: ${reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text}`);
        return reply.result?.value as T;
      };
      type Box = { left: number; width: number; height: number; view: number; viewHeight: number };
      // Null until the viewer document has loaded and laid out its canvas.
      const layoutBox = () => evaluate<Box | null>(
        `(() => { const c = document.getElementById('canvas'), s = document.getElementById('screen');
          if (document.readyState !== 'complete' || !c || !s || !c.style.width) return null;
          const r = c.getBoundingClientRect();
          return { left: r.left, width: r.width, height: r.height, view: s.clientWidth, viewHeight: s.clientHeight }; })()`);
      const canvasBox = async () => {
        const box = await layoutBox();
        if (!box) throw new Error('Viewer canvas is not laid out');
        return box;
      };
      const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
        command('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
      await command('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
      await command('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
      // The document can still be navigating, so a failed read is retried
      // and reported only if the canvas never appears.
      let lastError: unknown;
      const start = await until(async () => {
        try { const box = await layoutBox(); return box && box.height === box.viewHeight ? box : undefined; }
        catch (error) { lastError = error; return undefined; }
      }, 30_000).catch((error: Error) => { throw lastError ? new Error(`${error.message}: ${String(lastError)}`) : error; });
      expect(start.left).toBeCloseTo((start.view - start.width) / 2, 0);
      // Headless Chrome reports pointer:none and ignores pointer emulation, so
      // desktop hiding is asserted from the served rule. A fine pointer still
      // matches @media(pointer:fine) and hides the bar; the keyboard rule does not.
      const keyboardRules = await evaluate<string>(`[...document.styleSheets].flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText)).join('\\n')`);
      expect(keyboardRules).toContain('@media (pointer: fine)');
      expect(keyboardRules).toContain('display: none !important');
      const keyboardBarRule = keyboardRules.split('\n').find((rule) => rule.includes('beeline-keyboard') && rule.includes('#bar'));
      expect(keyboardBarRule ?? '').not.toContain('display');
      // Trackpad pinch zooms in and back out to the whole page, centred, and
      // never reaches the remote page as a wheel.
      for (let index = 0; index < 4; index++) await mouse('mouseWheel', 450, 350, { deltaX: 0, deltaY: -60, modifiers: 2, button: 'none' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await canvasBox()).width).toBeGreaterThan(start.width);
      for (let index = 0; index < 30; index++) await mouse('mouseWheel', 450, 350, { deltaX: 0, deltaY: 120, modifiers: 2, button: 'none' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const zoomedOut = await canvasBox();
      expect(zoomedOut.width).toBeLessThanOrEqual(zoomedOut.view + 1);
      expect(zoomedOut.height).toBeLessThan(zoomedOut.viewHeight);
      expect(zoomedOut.left).toBeCloseTo((zoomedOut.view - zoomedOut.width) / 2, 0);
      expect(forwarded.filter((message) => message.type === 'wheel')).toHaveLength(0);
      // Ctrl+V pastes this device's clipboard as text, never the remote's.
      await mouse('mousePressed', 450, 300); await mouse('mouseReleased', 450, 300);
      const pasteShortcut = async () => {
        await command('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2, commands: ['paste'] });
        await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 });
      };
      // Reproduction SB-PASTE-2: with no text on this device's clipboard
      // (empty, or only an image) the shortcut sends nothing, so the remote
      // page cannot paste the remote machine's clipboard.
      await evaluate(`window.pastes = 0; document.addEventListener('paste', () => window.pastes++, true)`);
      await evaluate(`navigator.clipboard.writeText('')`);
      await pasteShortcut();
      await evaluate(`(async () => { const image = new OffscreenCanvas(2, 2); image.getContext('2d').fillRect(0, 0, 2, 2);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': await image.convertToBlob({ type: 'image/png' }) })]); })()`);
      expect(await evaluate<string>(`navigator.clipboard.read().then((items) => items.flatMap((item) => item.types).join())`)).toBe('image/png');
      await pasteShortcut();
      await until(async () => await evaluate<number>('window.pastes') === 2 ? true : undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(forwarded.filter((message) => message.type === 'key' || message.type === 'text')).toEqual([]);
      expect(await evaluate<string>('document.activeElement.id')).toBe('canvas');
      await evaluate(`navigator.clipboard.writeText('from the viewer clipboard')`);
      await pasteShortcut();
      await until(async () => forwarded.some((message) => message.type === 'text') ? true : undefined);
      expect(forwarded.filter((message) => message.type === 'text')).toEqual([{ type: 'text', text: 'from the viewer clipboard' }]);
      expect(forwarded.some((message) => message.type === 'key' && message.key === 'v')).toBe(false);
      // Focus returns to the page view, so other shortcuts still reach the remote.
      expect(await evaluate<string>('document.activeElement.id')).toBe('canvas');
      // Desktop click-to-type: embedded in the app, the page keeps the keys
      // until Esc is pressed twice in a row, then hands them back to the app.
      // The viewer's own CSP refuses child frames, so a separate host page
      // embeds it the way the desktop app does.
      const viewerUrl = await evaluate<string>('location.href');
      const host = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><body style="margin:0"><script>window.heard=[];window.loaded=false;
          addEventListener('message',(event)=>{if(event.data&&event.data.type==='computer-keys-released')window.heard.push(event.data.id);});</script>
          <iframe id="viewer" src="${viewerUrl}" onload="window.loaded=true" style="position:fixed;left:0;top:0;width:100%;height:100%;border:0"></iframe></body>`);
      });
      await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
      try {
        await command('Page.navigate', { url: `http://127.0.0.1:${(host.address() as AddressInfo).port}/` });
        await until(async () => await evaluate<boolean>('window.loaded === true') || undefined, 30_000);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const heard = () => evaluate<string[]>('window.heard');
        const key = async (name: string, code: number) => {
          await command('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code });
          await command('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code });
        };
        // A click on the stream gives it the keys.
        await mouse('mousePressed', 450, 350);
        await mouse('mouseReleased', 450, 350);
        // Another key between two Esc presses keeps the keys in the page.
        await key('Escape', 27);
        await key('a', 65);
        await key('Escape', 27);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await heard()).toEqual([]);
        await key('Escape', 27);
        await until(async () => (await heard()).length ? true : undefined);
        expect(await heard()).toEqual([share.id]);
      } finally {
        await new Promise<void>((resolve) => host.close(() => resolve()));
      }
      await command('Page.navigate', { url: viewerUrl });
      await until(async () => { try { return await layoutBox() ?? undefined; } catch { return undefined; } }, 30_000);
      // Reproduction R1: a phone in control keeps the keyboard button on a
      // remote sign-in window. That window's own keyboard does not open the
      // phone keyboard. Reproduction R2: focusing the keyboard does not scroll
      // the page off the screen.
      await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 750, deviceScaleFactor: 1, mobile: true });
      await command('Emulation.setTouchEmulationEnabled', { enabled: true });
      // The real upstream label remains in the button at font-size:0. It
      // must not create a second grid row that lifts the keyboard glyph.
      // Measure an equivalent 20px glyph box because pseudo-elements do not
      // expose getBoundingClientRect(). Keep the hidden label in the layout.
      const keyboardGeometry = await evaluate<{ width: number; height: number; dx: number; dy: number }>(`(() => {
        const button = document.getElementById('focus');
        const style = document.createElement('style');
        style.textContent = '#focus::before{display:none}';
        document.head.appendChild(style);
        const glyph = document.createElement('span');
        glyph.style.cssText = 'width:20px;height:20px;flex-shrink:0';
        button.prepend(glyph);
        const box = button.getBoundingClientRect(), ink = glyph.getBoundingClientRect();
        const result = { width: box.width, height: box.height,
          dx: ink.left + ink.width / 2 - box.left - box.width / 2,
          dy: ink.top + ink.height / 2 - box.top - box.height / 2 };
        glyph.remove(); style.remove();
        return result;
      })()`);
      // Match the app conversation toggle's 44px outer footprint above it.
      expect(keyboardGeometry.width).toBe(44);
      expect(keyboardGeometry.height).toBe(44);
      expect(Math.abs(keyboardGeometry.dx)).toBeLessThan(0.5);
      expect(Math.abs(keyboardGeometry.dy)).toBeLessThan(0.5);
      // Approved look: a round ink button with a canvas glyph, no outline and
      // a soft shadow, the same 44 px as Talk to agent stacked above it.
      // While the phone keyboard is open it shows the lighter ink.
      await evaluate(`(() => { const root = document.documentElement.style;
        root.setProperty('--beeline-ink', '#1c1917'); root.setProperty('--beeline-canvas', '#fafaf9'); root.setProperty('--beeline-secondary', '#44403c'); })()`);
      const keyboardLook = () => evaluate<{ border: string; radius: string; fill: string; glyph: string; shadow: string }>(`(() => {
        const style = getComputedStyle(document.getElementById('focus'));
        return { border: style.borderTopWidth, radius: style.borderTopLeftRadius, fill: style.backgroundColor, glyph: style.color, shadow: style.boxShadow };
      })()`);
      expect(await keyboardLook()).toEqual({ border: '0px', radius: '50%', fill: 'rgb(28, 25, 23)', glyph: 'rgb(250, 250, 249)', shadow: 'rgba(0, 0, 0, 0.18) 0px 2px 10px 0px' });
      await evaluate(`document.body.classList.add('beeline-keyboard')`);
      expect((await keyboardLook()).fill).toBe('rgb(68, 64, 60)');
      await evaluate(`document.body.classList.remove('beeline-keyboard')`);
      // An Android WebView under a resized window never sees the viewport
      // shrink, so the open look also follows the keyboard field's focus.
      await command('Emulation.setFocusEmulationEnabled', { enabled: true });
      await evaluate(`document.getElementById('keyboard').focus({ preventScroll: true })`);
      expect((await keyboardLook()).fill).toBe('rgb(68, 64, 60)');
      await evaluate(`document.getElementById('keyboard').blur()`);
      expect((await keyboardLook()).fill).toBe('rgb(28, 25, 23)');
      expect(await evaluate<boolean>(`document.getElementById('beeline-paste') === null`)).toBe(true);
      await evaluate(`socket.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({type:'navigation',url:'https://login.example/vnc.html'})}))`);
      expect(await evaluate<string>(`getComputedStyle(document.getElementById('bar')).display`)).not.toBe('none');
      const beforeFocus = await evaluate<{ x: number; y: number; top: number; bottom: number; view: number }>(`(() => { const box = document.getElementById('canvas').getBoundingClientRect(); return { x: scrollX, y: scrollY, top: box.top, bottom: box.bottom, view: innerHeight }; })()`);
      await evaluate(`document.getElementById('focus').click()`);
      const afterFocus = await evaluate<{ x: number; y: number; top: number; bottom: number; view: number; position: string; left: number }>(`(() => { const box = document.getElementById('canvas').getBoundingClientRect(); const key = getComputedStyle(document.getElementById('keyboard')); return { x: scrollX, y: scrollY, top: box.top, bottom: box.bottom, view: innerHeight, position: key.position, left: Number.parseFloat(key.left) }; })()`);
      expect(afterFocus.position).toBe('fixed');
      expect(afterFocus.left).toBe(0);
      expect(afterFocus.x).toBe(0);
      expect(afterFocus.y).toBe(0);
      expect(afterFocus.bottom).toBeGreaterThan(0);
      expect(afterFocus.top).toBeLessThan(afterFocus.view);
      expect(Math.abs(afterFocus.top - beforeFocus.top)).toBeLessThan(2);
      // The phone keyboard shrinks the visual viewport and leaves the layout
      // viewport tall. Squire's #screen{flex:1} then ignores a plain height.
      // Reproduce that split here and require the page and the button to fit.
      const installed = await evaluate<{ ok: boolean; reason?: string }>(`(() => {
        if (window.__beelineSetViewport) return { ok: true };
        const real = window.visualViewport;
        if (!real) return { ok: false, reason: 'missing visualViewport' };
        let next = null;
        const fake = {
          get height() { return next ? next.height : real.height; },
          get width() { return real.width; },
          get offsetTop() { return next ? next.offsetTop : real.offsetTop; },
          get offsetLeft() { return 0; },
          get pageTop() { return next ? next.offsetTop : real.pageTop; },
          get pageLeft() { return 0; },
          get scale() { return real.scale; },
          addEventListener: (...args) => real.addEventListener(...args),
          removeEventListener: (...args) => real.removeEventListener(...args),
          dispatchEvent: (event) => real.dispatchEvent(event),
        };
        try { Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake }); }
        catch (error) { return { ok: false, reason: String(error) }; }
        window.__beelineSetViewport = (height, offsetTop = 0) => {
          next = height == null ? null : { height, offsetTop };
          real.dispatchEvent(new Event('resize'));
        };
        return { ok: true };
      })()`);
      if (!installed.ok) throw new Error(`visualViewport stand-in unavailable: ${installed.reason}`);
      type KeyboardFit = {
        vvHeight: number; vvTop: number; innerHeight: number; innerWidth: number;
        screenHeight: number; flexGrow: string; flexInline: string;
        canvasTop: number; canvasBottom: number; canvasLeft: number; canvasRight: number;
        buttonTop: number; buttonBottom: number; buttonDisplay: string;
      };
      const keyboardFit = () => evaluate<KeyboardFit>(`(() => {
        const vv = window.visualViewport, screen = document.getElementById('screen');
        const canvas = document.getElementById('canvas').getBoundingClientRect();
        const button = document.getElementById('focus').getBoundingClientRect();
        return {
          vvHeight: vv.height, vvTop: vv.offsetTop, innerHeight, innerWidth,
          screenHeight: screen.getBoundingClientRect().height,
          flexGrow: getComputedStyle(screen).flexGrow, flexInline: screen.style.flex,
          canvasTop: canvas.top, canvasBottom: canvas.bottom, canvasLeft: canvas.left, canvasRight: canvas.right,
          buttonTop: button.top, buttonBottom: button.bottom,
          buttonDisplay: getComputedStyle(document.getElementById('bar')).display,
        };
      })()`);
      const openKeyboard = (inset: number) => evaluate(`window.__beelineSetViewport(Math.round(innerHeight - ${inset}), 0)`);
      const closeKeyboard = () => evaluate(`window.__beelineSetViewport(null)`);
      const expectPageInside = (box: KeyboardFit, label: string) => {
        const top = box.vvTop, bottom = box.vvTop + box.vvHeight;
        const field = box.canvasTop + (box.canvasBottom - box.canvasTop) * 0.92;
        expect(box.innerHeight - box.vvHeight, label).toBeGreaterThanOrEqual(80);
        expect(box.flexGrow, label).toBe('0');
        expect(Math.abs(box.screenHeight - box.vvHeight), label).toBeLessThanOrEqual(1);
        expect(box.canvasTop, label).toBeGreaterThanOrEqual(top - 1);
        expect(box.canvasBottom, label).toBeLessThanOrEqual(bottom + 1);
        expect(box.canvasLeft, label).toBeGreaterThanOrEqual(-1);
        expect(box.canvasRight, label).toBeLessThanOrEqual(box.innerWidth + 1);
        expect(box.buttonDisplay, label).not.toBe('none');
        expect(box.buttonTop, label).toBeGreaterThanOrEqual(top - 1);
        expect(box.buttonBottom, label).toBeLessThanOrEqual(bottom + 1);
        expect(field, label).toBeGreaterThanOrEqual(top - 1);
        expect(field, label).toBeLessThanOrEqual(bottom + 1);
      };
      await openKeyboard(327);
      const normalKeyboard = await keyboardFit();
      expectPageInside(normalKeyboard, 'normal remote page');
      await evaluate(`(() => { const canvas = document.getElementById('canvas'); canvas.width = 1280; canvas.height = 1600; })()`);
      await openKeyboard(327);
      const tallKeyboard = await keyboardFit();
      expectPageInside(tallKeyboard, 'taller remote page');
      await evaluate(`document.getElementById('bar').style.display = 'none'`);
      const watchOnly = await keyboardFit();
      expect(watchOnly.buttonDisplay).toBe('none');
      expect(Math.abs(watchOnly.screenHeight - watchOnly.vvHeight)).toBeLessThanOrEqual(1);
      await evaluate(`document.getElementById('bar').style.display = ''`);
      await closeKeyboard();
      const restored = await keyboardFit();
      expect(restored.flexGrow).toBe('1');
      expect(restored.flexInline).toBe('');
      expect(restored.innerHeight - restored.vvHeight).toBeLessThan(2);
      expect(restored.screenHeight).toBeGreaterThan(tallKeyboard.screenHeight + 100);
      expect(restored.buttonDisplay).not.toBe('none');
      expect(Math.abs(restored.buttonBottom - (restored.innerHeight - 12))).toBeLessThanOrEqual(2);
      await command('Emulation.setDeviceMetricsOverride', { width: 800, height: 390, deviceScaleFactor: 1, mobile: true });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await evaluate(`(() => { const canvas = document.getElementById('canvas'); canvas.width = 1279; canvas.height = 936; })()`);
      await openKeyboard(160);
      expectPageInside(await keyboardFit(), 'landscape phone');
      await closeKeyboard();
      const landscapeClosed = await keyboardFit();
      expect(landscapeClosed.flexGrow).toBe('1');
      expect(landscapeClosed.screenHeight).toBeGreaterThan(landscapeClosed.vvHeight * 0.8);
      await evaluate(`socket.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({type:'navigation',url:'https://example.com/'})}))`);
      expect(await evaluate<string>(`getComputedStyle(document.getElementById('bar')).display`)).not.toBe('none');
      socket.close();
    } finally {
      if (chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill('SIGTERM');
        await new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      for (const client of streams.clients) client.close();
      await new Promise<void>((resolve) => streams.close(() => resolve()));
      await new Promise<void>((resolve) => squire.close(() => resolve()));
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    }
  }, 120_000);


  it('locks the body viewer document so a native host cannot page-zoom it', () => {
    const html = computerViewerHtml('lock-id');
    expect(html).toContain('maximum-scale=1,user-scalable=no');
    expect(html).toContain('touch-action:none;overscroll-behavior:none');
  });


  it.skipIf(!existsSync(scope1.chromeBinary))('pinches, pans and maps a tap in the body-hosted viewer without forwarding the gesture', async () => {
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'body-pinch', upstreamUrl: 'body:', title: 'Body viewer',
    });
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    const source = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/source`);
    await opened(source);
    const forwarded: string[] = [];
    source.on('message', (data) => forwarded.push(data.toString()));
    source.send(JSON.stringify({ method: 'Page.screencastFrame',
      params: { data: '/9j/2Q==', sessionId: 1, metadata: { deviceWidth: 800, deviceHeight: 600 } } }));
    const inputCounts: Record<string, number> = {};
    try {
      const gesture = await scope1.gestureViewer(`${scope1.origin}/s/${share.id}?access=${access}&embedded=1`, {
        pinch: [{ x: 150, y: 400 }, { x: 250, y: 400 }],
        remote: { width: 800, height: 600 },
        onPhase: (name) => { inputCounts[name] = forwarded.filter(scope1.isForwardedInput).length; },
      });
      scope1.expectViewerGesture(gesture, forwarded, inputCounts);
    } finally {
      source.close();
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    }
  }, 120_000);


  it.skipIf(!existsSync(scope1.chromeBinary))('pinches and pans locally, then dispatches a phone tap through the Squire mouse path', async () => {
    const squire = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<!doctype html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
        html,body{margin:0;width:100%;height:100%}#screen{width:100vw;height:100vh}</style></head><body>
        <div id="bar"><button id="focus"></button></div>
        <div id="screen"><canvas id="canvas" width="0" height="0"></canvas></div>
        <script>// Reproduction viewer-flake-1: remote dimensions arrive after the old 1.5s sleep.
        setTimeout(() => {const c=document.getElementById('canvas');c.width=800;c.height=600;}, 3_000);
        const socket = new WebSocket(new URL("stream", location.href));
        function send(message){if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(message));}
        function point(event){const canvas=document.getElementById('canvas');const r=canvas.getBoundingClientRect();
          const scale=r.width/canvas.width;return {x:(event.clientX-r.left)/scale,y:(event.clientY-r.top)/scale};}</script></body>`);
    });
    const streams = new WebSocketServer({ noServer: true });
    const forwarded: string[] = [];
    squire.on('upgrade', (request, socket, head) => streams.handleUpgrade(request, socket, head, (client) => streams.emit('connection', client, request)));
    streams.on('connection', (socket) => socket.on('message', (data) => forwarded.push(data.toString())));
    await new Promise<void>((resolve) => squire.listen(0, '127.0.0.1', resolve));
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'squire-pinch',
      upstreamUrl: `http://127.0.0.1:${(squire.address() as AddressInfo).port}/s/${'s'.repeat(43)}/`,
    }, testSquire);
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    const inputCounts: Record<string, number> = {};
    try {
      const gesture = await scope1.gestureViewer(`${scope1.origin}/s/${share.id}/?access=${access}&embedded=1`, {
        pinch: [{ x: 150, y: 250 }, { x: 250, y: 250 }],
        onPhase: (name) => { inputCounts[name] = forwarded.filter(scope1.isForwardedInput).length; },
      });
      scope1.expectViewerGesture(gesture, forwarded, inputCounts);
      // Squire's touch path offsets input twice inside a cross-origin iframe.
      // A deliberate tap must use the same trusted mouse path as a desktop click.
      const input = forwarded.filter(scope1.isForwardedInput).map((raw) => JSON.parse(raw));
      expect(input).toEqual([
        { type: 'pointer', phase: 'down', button: 'left', x: expect.any(Number), y: expect.any(Number) },
        { type: 'pointer', phase: 'up', button: 'left', x: input[0]?.x, y: input[0]?.y },
      ]);
    } finally {
      for (const client of streams.clients) client.close();
      await new Promise<void>((resolve) => streams.close(() => resolve()));
      await new Promise<void>((resolve) => squire.close(() => resolve()));
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    }
  }, 120_000);


  it.skipIf(!existsSync(scope1.chromeBinary))('Reproduction repro-squire-share-unavailable: renders live frames in Chromium with Squire 1.4.x endpoint.search overwrite and strict Origin/Cookie auth', async () => {
    const cookieSecret = 'chrome-squire-141-cookie';
    const gateway = await startStrictSquireGateway({
      token: 'v'.repeat(43),
      cookieSecret,
      frameOnConnect: Buffer.from('squire-141-frame').toString('base64'),
    });
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'squire-141-chrome',
      upstreamUrl: gateway.url,
      expiresAt: Date.now() + 60_000,
    }, testSquire);
    const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
    const profile = await mkdtemp(join(process.cwd(), '.squire141-e2e-'));
    const host = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<!doctype html><body style="margin:0"><script>
        window.__events = [];
        addEventListener('message', (event) => { if (event.data?.id === '${share.id}') window.__events.push(event.data.type); });
      </script><iframe id="viewer" src="${scope1.origin}/s/${share.id}/?access=${access}&embedded=1" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe></body>`);
    });
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
    const chrome = spawn(scope1.chromeBinary, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `http://127.0.0.1:${(host.address() as AddressInfo).port}/`,
    ], { stdio: 'ignore' });
    try {
      const port = await until(async () => {
        try {
          const found = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
          return found > 0 ? found : undefined;
        } catch { return undefined; }
      }, 15_000);
      const page = await until(async () => {
        try { return await findChromiumPage(`http://127.0.0.1:${port}`); } catch { return undefined; }
      });
      const cdp = new WebSocket(page.webSocketDebuggerUrl!);
      await opened(cdp);
      let serial = 0;
      const pending = new Map<number, (value: { result?: Record<string, unknown>; error?: unknown }) => void>();
      cdp.on('message', (data) => {
        const message = JSON.parse(data.toString()) as { id?: number; result?: Record<string, unknown>; error?: unknown };
        if (message.id && pending.has(message.id)) { pending.get(message.id)!(message); pending.delete(message.id); }
      });
      const evaluate = <T>(expression: string) => new Promise<T>((resolve, reject) => {
        const id = ++serial;
        pending.set(id, (message) => {
          if (message.error) reject(new Error(JSON.stringify(message.error)));
          else resolve((message.result as { result?: { value?: T } } | undefined)?.result?.value as T);
        });
        cdp.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
      });
      const events = await until(async () => {
        const seen = await evaluate<string[]>('window.__events');
        if (seen?.includes('computer-first-frame') || seen?.includes('computer-unavailable') || seen?.includes('computer-ended')) return seen;
        return undefined;
      }, 15_000);
      expect(events).toContain('computer-first-frame');
      expect(events).not.toContain('computer-unavailable');
      expect(events).not.toContain('computer-ended');
      expect(gateway.upgradeLog).toHaveLength(1);
      expect(gateway.upgradeLog[0]?.origin).toBe(gateway.origin);
      expect(gateway.upgradeLog[0]?.cookie).toBe(`ts_share_session=${cookieSecret}`);
      const upstreamParams = new URL(gateway.upgradeLog[0]!.url, gateway.origin).searchParams;
      expect(Object.fromEntries(upstreamParams.entries())).toEqual({
        w: '1280', h: '800', dpr: '2', m: '1', kb: '1', frameInput: '1',
      });
      expect(upstreamParams.has('access')).toBe(false);
      cdp.close();
    } finally {
      if (chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill('SIGTERM');
        await new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      await new Promise<void>((resolve) => host.close(() => resolve()));
      await gateway.close();
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    }
  }, 120_000);


  it('retries expiry eviction after a transient database lookup failure without another viewer request', async () => {
    const gateway = await startStrictSquireGateway({
      token: 'j'.repeat(43),
      cookieSecret: 'retry-expiry-db-cookie',
    });
    const originalQuery = scope1.database.query.bind(scope1.database);
    let failedOnce = false;
    let shouldFailLookup = false;
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-expiry-db-retry',
        upstreamUrl: gateway.url, expiresAt: Date.now() + 300,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      await opened(viewer);
      await until(async () => gateway.upstreams[0]);
      viewer.close();
      await new Promise<void>((resolve) => viewer.once('close', resolve));
      await until(async () => gateway.upstreams[0]!.readyState === WebSocket.CLOSED ? true : undefined);

      // Fail the first expiry clock lookup transiently; the clock must retry and evict on its own.
      shouldFailLookup = true;
      scope1.database.query = ((sql: string, params?: unknown[]) => {
        if (shouldFailLookup && !failedOnce && sql.includes('FROM computer_sessions WHERE id=$1') && params?.[0] === share.id) {
          failedOnce = true;
          return Promise.reject(new Error('transient database failure'));
        }
        return originalQuery(sql, params);
      }) as typeof scope1.database.query;

      await until(async () => failedOnce && !squireChannels.has(share.id) ? true : undefined, 5_000);
      expect(failedOnce).toBe(true);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('ended');
      expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((m) => m.id === share.messageId)?.computerSession?.status).toBe('ended');
    } finally {
      scope1.database.query = originalQuery;
      await gateway.close();
    }
  }, 30_000);


  it('keeps replacement tunnel human control and event recording when the old viewer closes after a held status check', async () => {
    let statusCheckStarted!: () => void;
    const statusCheckPending = new Promise<void>((resolve) => { statusCheckStarted = resolve; });
    let releaseStatusCheck!: () => void;
    const statusCheckGate = new Promise<void>((resolve) => { releaseStatusCheck = resolve; });
    const gateway = await startStrictSquireGateway({
      token: 'k'.repeat(43),
      cookieSecret: 'control-handoff-cookie',
      holdStatusCheck: () => {
        statusCheckStarted();
        return statusCheckGate;
      },
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-replacement-control',
        upstreamUrl: gateway.url, expiresAt: Date.now() + 60_000,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);

      const viewerA = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      await opened(viewerA);
      await until(async () => gateway.upstreams[0]);
      const viewerAClosed = new Promise<void>((resolve) => viewerA.once('close', resolve));
      gateway.upstreams[0]!.close(1011, 'transient drop');
      await statusCheckPending;

      // Replacement viewer connects and gains human control while old status check is still held open.
      const viewerB = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      await opened(viewerB);
      await until(async () => gateway.upstreams[1]);
      const replacementSource = await until(async () => [...(squireChannels.get(share.id)?.upstreams.keys() ?? [])][0]);
      gateway.upstreams[1]!.send(JSON.stringify({ type: 'control', state: 'human' }));
      await until(async () => squireChannels.get(share.id)?.humanControl === replacementSource ? true : undefined);

      // Release status check so Viewer A closes; Viewer B's control must remain intact.
      releaseStatusCheck();
      await viewerAClosed;
      await until(async () => squireChannels.get(share.id)?.viewers.size === 1 ? true : undefined, 5_000);
      expect(squireChannels.get(share.id)?.humanControl).toBe(replacementSource);

      // Subsequent input and navigation on the replacement tunnel must still be recorded.
      const typed = next(gateway.upstreams[1]!);
      viewerB.send(JSON.stringify({ type: 'text', text: 'still controlled' }));
      expect(JSON.parse(await typed)).toEqual({ type: 'text', text: 'still controlled' });
      gateway.upstreams[1]!.send(JSON.stringify({ type: 'navigation', url: 'https://example.com/kept-control' }));

      await until(async () => {
        const events = await scope1.database.query<{ name: string; detail: string | null }>(
          `SELECT name,detail FROM computer_session_events WHERE session_id=$1`, [share.id],
        );
        const hasTyping = events.rows.some((e) => e.name === 'input' && e.detail === 'typing');
        const hasNav = events.rows.some((e) => e.name === 'navigation' && e.detail === 'https://example.com/kept-control');
        return hasTyping && hasNav ? true : undefined;
      }, 5_000);

      viewerB.close();
      await new Promise<void>((resolve) => viewerB.once('close', resolve));
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    } finally {
      releaseStatusCheck();
      await gateway.close();
    }
  }, 30_000);


  it('preserves redeemed cookie past the idle deadline for live shares without expires_at and evicts once upstream ends', async () => {
    const previousIdleMs = squireExpiryConfig.idleMs;
    squireExpiryConfig.idleMs = 150;
    const framePayload = Buffer.from('no-expiry-live-frame').toString('base64');
    const gateway = await startStrictSquireGateway({
      token: 'm'.repeat(43),
      cookieSecret: 'no-expiry-idle-cookie',
      frameOnConnect: framePayload,
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-no-expiry-idle',
        upstreamUrl: gateway.url,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);
      const viewer1 = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      const firstFrame = next(viewer1);
      await opened(viewer1);
      await firstFrame;
      viewer1.close();
      await new Promise<void>((resolve) => viewer1.once('close', resolve));
      await until(async () => gateway.upstreams[0]?.readyState === WebSocket.CLOSED ? true : undefined);

      // Let the idle clock fire while the upstream share is still live: it must probe with Cookie and preserve the cache.
      await until(async () => gateway.htmlReads >= 2 ? true : undefined, 5_000);
      expect(gateway.uncookiedReplayCount).toBe(0);
      expect(squireChannels.has(share.id)).toBe(true);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('live');

      // Reopening after the idle deadline succeeds using the preserved HTML and cookie.
      const reopenHtml = await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
      expect(reopenHtml.status).toBe(200);
      expect(reopenHtml.headers.get('server-timing')).toContain('cached');
      const viewer2 = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      const reopenFrame = next(viewer2);
      await opened(viewer2);
      expect(JSON.parse(await reopenFrame)).toEqual({ type: 'frame', data: framePayload });
      expect(gateway.uncookiedReplayCount).toBe(0);

      // Once the upstream actually terminates, the idle probe confirms 410 and evicts the cache.
      viewer2.close();
      await new Promise<void>((resolve) => viewer2.once('close', resolve));
      await until(async () => gateway.upstreams[1]?.readyState === WebSocket.CLOSED ? true : undefined);
      gateway.setEnded(true);
      await until(async () => !squireChannels.has(share.id) ? true : undefined, 5_000);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('ended');
      expect(gateway.uncookiedReplayCount).toBe(0);
    } finally {
      squireExpiryConfig.idleMs = previousIdleMs;
      await gateway.close();
    }
  }, 30_000);


  it('does not let a pending idle probe overwrite a refreshed expiry deadline', async () => {
    const previousIdleMs = squireExpiryConfig.idleMs;
    squireExpiryConfig.idleMs = 100;
    let probeStarted!: () => void;
    const probePending = new Promise<void>((resolve) => { probeStarted = resolve; });
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const gateway = await startStrictSquireGateway({
      token: 'n'.repeat(43),
      cookieSecret: 'idle-probe-renew-cookie',
      holdStatusCheck: () => { probeStarted(); return probeGate; },
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-idle-probe-renew',
        upstreamUrl: gateway.url,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);
      await probePending;

      // Renew with a short expiry while the idle probe is held, then restore a long idleMs so a stale re-arm would miss expiry.
      expect(await refreshComputerSession(scope1.database, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-idle-probe-renew',
        upstreamUrl: gateway.url, expiresAt: Date.now() + 250,
      })).toEqual({ live: true });
      squireExpiryConfig.idleMs = 60_000;
      releaseProbe();

      await until(async () => !squireChannels.has(share.id) ? true : undefined, 5_000);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('ended');
    } finally {
      releaseProbe();
      squireExpiryConfig.idleMs = previousIdleMs;
      await gateway.close();
    }
  }, 30_000);


  it('keeps an idle share live across an upstream 530 outage and reopens after recovery', async () => {
    const previousIdleMs = squireExpiryConfig.idleMs;
    squireExpiryConfig.idleMs = 100;
    let outage = false;
    let seen530 = 0;
    const framePayload = Buffer.from('after-530-frame').toString('base64');
    const gateway = await startStrictSquireGateway({
      token: 'p'.repeat(43),
      cookieSecret: 'idle-530-recovery-cookie',
      frameOnConnect: framePayload,
      onHtmlRequest: () => {
        if (!outage) return undefined;
        seen530++;
        return 530;
      },
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-idle-530',
        upstreamUrl: gateway.url,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);

      outage = true;
      await until(async () => seen530 >= 1 ? true : undefined, 5_000);
      expect(squireChannels.has(share.id)).toBe(true);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('live');

      outage = false;
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      const frame = next(viewer);
      await opened(viewer);
      expect(JSON.parse(await frame)).toEqual({ type: 'frame', data: framePayload });
      expect(gateway.uncookiedReplayCount).toBe(0);
      viewer.close();
      await new Promise<void>((resolve) => viewer.once('close', resolve));
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    } finally {
      squireExpiryConfig.idleMs = previousIdleMs;
      await gateway.close();
    }
  }, 30_000);


  it('preserves a renewed expiry deadline when the first HTML load is held across renewal', async () => {
    let holdStarted!: () => void;
    const holdPending = new Promise<void>((resolve) => { holdStarted = resolve; });
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((resolve) => { releaseHold = resolve; });
    const gateway = await startStrictSquireGateway({
      token: 'r'.repeat(43),
      cookieSecret: 'html-hold-renew-cookie',
      onHtmlRequest: async (readCount) => {
        if (readCount === 1) { holdStarted(); await holdGate; }
      },
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-html-hold-renew',
        upstreamUrl: gateway.url,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      const pendingHtml = fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
      await holdPending;
      expect(await refreshComputerSession(scope1.database, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-html-hold-renew',
        upstreamUrl: gateway.url, expiresAt: Date.now() + 250,
      })).toEqual({ live: true });
      releaseHold();
      expect((await pendingHtml).status).toBe(200);
      await until(async () => !squireChannels.has(share.id) ? true : undefined, 5_000);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('ended');
    } finally {
      releaseHold();
      await gateway.close();
    }
  }, 30_000);
});
