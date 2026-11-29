// A stand-in for the Squire live browser page, served on :8113. It carries the
// real viewer style (#bar, #focus) and the real Esc-twice key release from
// apps/server/src/computer-session.ts of the checkout given as the argument,
// around a static checkout form instead of a remote canvas.
//   node browser-stub.mjs <repository root>
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? new URL('../../../../', import.meta.url).pathname;
const source = () => readFileSync(join(root, 'apps/server/src/computer-session.ts'), 'utf8');
const between = (text, start, end) => {
  const from = text.indexOf(start);
  if (from < 0) return '';
  return text.slice(from + start.length, text.indexOf(end, from + start.length));
};

createServer((request, response) => {
  const text = source();
  const style = between(text, 'const coverStyle = `', '`;');
  // The key release exists only after the change; before it, nothing runs.
  const release = between(text, '// Desktop click-to-type:', "      const beelineKeys=").replace(/^[^\n]*\n/, '')
    .replaceAll('${id}', 'proof-session');
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  response.end(`<!doctype html><html><head>${style}<style>
    body{margin:0;height:100vh;display:flex;flex-direction:column;font:14px system-ui}
    #screen{flex:1;min-height:0;background:#ffffff;color:#333333}
    .url{margin:10px;padding:8px 12px;background:#eeeeee;border-radius:6px;font-size:13px;color:#444444}
    .lbl{margin:16px 14px 0;font-size:13px;color:#555555}
    .fld{margin:6px 14px 0;padding:10px 12px;border:1px solid #bbbbbb;border-radius:4px;outline:none}
    .fld:focus{border-color:#3a6fd8;box-shadow:0 0 0 2px rgba(58,111,216,.25)}
  </style></head><body>
    <div id="bar"><span id="state"></span><button id="focus" aria-label="Keyboard">Keyboard</button></div>
    <div id="screen"><div class="url">shop.example.com/checkout</div>
      <div class="lbl">Email</div><input class="fld" id="email" value="ana@example.com" style="width:calc(100% - 54px)">
      <div class="lbl">Card number</div><input class="fld" style="width:calc(100% - 54px)"></div>
    <input id="keyboard" type="text" style="position:fixed;left:-1000px">
    <script>
      const beelineQuery = new URLSearchParams(location.search), beelinePreview = beelineQuery.has('preview');
      for (const name of ['canvas','ink','secondary','strongStroke']) { const color = beelineQuery.get(name);
        if (color && /^#[a-f0-9]{6}$/i.test(color)) document.documentElement.style.setProperty('--beeline-' + name, color); }
      if (beelineQuery.has('embedded')) document.body.classList.add('beeline-embedded');
      // The phone keyboard cannot be drawn on web: ?keyboard=1 shows the open state the page takes.
      if (beelineQuery.has('keyboard')) {
        const visible = Math.round(innerHeight * 0.6), root = document.documentElement.style;
        root.setProperty('--beeline-visible-height', visible + 'px'); root.setProperty('--beeline-visible-top', '0px');
        root.setProperty('--beeline-button-top', (visible - 44 - 12) + 'px');
        document.body.classList.add('beeline-keyboard');
        const keys = document.createElement('div');
        keys.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:40vh;background:#d1d3d9;display:grid;place-items:center;color:#555;font:13px system-ui';
        keys.textContent = 'system keyboard (stand-in)';
        document.body.append(keys);
      }
      // On a phone the button opens the real keyboard. A small copy of the page's
      // keyboard placement puts the page in its open state while the keyboard shows.
      const keyInput = document.getElementById('keyboard');
      document.getElementById('focus').onclick = () => {
        keyInput.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;margin:0;padding:0;border:0;opacity:0';
        keyInput.focus({ preventScroll: true });
      };
      if (window.visualViewport && !beelineQuery.has('keyboard')) visualViewport.addEventListener('resize', () => {
        const vv = window.visualViewport, open = innerHeight - vv.height >= 80, root = document.documentElement.style;
        root.setProperty('--beeline-visible-height', Math.round(vv.height) + 'px');
        root.setProperty('--beeline-visible-top', Math.round(vv.offsetTop) + 'px');
        root.setProperty('--beeline-button-top', Math.round(vv.offsetTop + vv.height - 44 - 12) + 'px');
        document.body.classList.toggle('beeline-keyboard', open);
      });
      window.escapes = [];
      addEventListener('keydown', (event) => { if (event.key === 'Escape') window.escapes.push('page'); });
      ${release}
    </script></body></html>`);
}).listen(8113, '0.0.0.0', () => console.log(`browser stub on :8113 from ${root}`));
