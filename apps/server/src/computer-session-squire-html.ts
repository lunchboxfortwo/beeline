const SQUIRE_VIEWPORT_PARAMS = ['w', 'h', 'dpr', 'm', 'kb', 'frameInput'] as const;

export function isMissingUpstreamHost(error: unknown): boolean {
  const cause = error as { cause?: { code?: unknown }; code?: unknown } | undefined;
  const code = cause?.cause?.code ?? cause?.code;
  return code === 'ENOTFOUND';
}

export function shouldEndOnSquireStatus(status: number, expiresAt?: Date | null): boolean {
  return status === 404 || status === 410 || (status === 530 && expiresAt == null);
}

export function mergeSquireCookieHeader(
  existing: string | undefined,
  headers: Headers,
): string | undefined {
  const raw = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (() => {
        const single = headers.get('set-cookie');
        return single ? [single] : [];
      })();
  if (!raw.length) {
    return existing;
  }
  const cookies = new Map<string, string>();
  for (const part of (existing ?? '').split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      cookies.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  for (const header of raw) {
    const pair = header.split(';', 1)[0]?.trim() ?? '';
    const eq = pair.indexOf('=');
    if (eq > 0) {
      cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }
  if (!cookies.size) {
    return existing;
  }
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

export function squireUpstreamHeaders(
  origin: string,
  cookie: string | undefined,
): Record<string, string> {
  return cookie ? { Origin: origin, Cookie: cookie } : { Origin: origin };
}

export function squireInputCategory(type: string | undefined): string | undefined {
  if (!type || !['touch', 'pointer', 'wheel', 'text', 'key', 'click'].includes(type)) {
    return undefined;
  }
  if (type === 'wheel') {
    return 'scroll';
  }
  if (type === 'text') {
    return 'typing';
  }
  if (type === 'key') {
    return 'key';
  }
  return 'pointer';
}

export function parseSquireNavigationUrl(
  urlText: string | undefined,
  originText: string | undefined,
): string | undefined {
  try {
    const url = new URL(urlText ?? originText ?? '');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return undefined;
  }
}

export function buildSquireStreamTarget(
  upstreamUrl: URL,
  viewerQuery: URLSearchParams,
): URL | undefined {
  const target = new URL('stream', upstreamUrl);
  if (target.protocol === 'https:') {
    target.protocol = 'wss:';
  }
  if (target.protocol === 'http:') {
    target.protocol = 'ws:';
  }
  if (!['ws:', 'wss:'].includes(target.protocol)) {
    return undefined;
  }
  for (const key of SQUIRE_VIEWPORT_PARAMS) {
    const value = viewerQuery.get(key);
    if (value !== null) {
      target.searchParams.set(key, value);
    }
  }
  return target;
}

export function renderSquireViewerHtml(
  html: string,
  id: string,
  viewerLayoutScript: string,
  lastFrameBase64?: string,
): string | undefined {
  const securedHtml = html.replace(
    /new URL\((["'])stream\1,\s*location\.href\)/,
    'new URL("stream" + location.search, location.href)',
  );
  if (securedHtml === html) {
    return undefined;
  }
  // The Squire page uses a relative "stream" URL. This small host bridge
  // reconciles one close with our session row and notifies the artifact view.
  const coverStyle = `<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><style>
      html,body{background:var(--beeline-canvas,Canvas)!important;touch-action:none!important;overscroll-behavior:none!important}
      #screen{display:block!important;position:relative!important;overflow:hidden!important;align-items:unset!important;justify-content:unset!important;touch-action:none!important}
      canvas{display:block!important;position:absolute!important;max-width:none!important;max-height:none!important;object-fit:fill!important;touch-action:none!important}
      #bar{position:fixed!important;z-index:2;right:12px;bottom:max(12px,env(safe-area-inset-bottom))!important;padding:0!important;background:transparent!important}
      #state{display:none!important}
      body.beeline-embedded #bar{bottom:12px!important}
      body.beeline-keyboard #screen{flex:none!important;height:var(--beeline-visible-height)!important;max-height:var(--beeline-visible-height)!important;margin-top:var(--beeline-visible-top)!important}
      body.beeline-keyboard #bar{bottom:auto!important;top:var(--beeline-button-top)!important}
      #focus{box-sizing:border-box;width:44px;height:44px;margin:0!important;padding:0;border:0;border-radius:50%;background:var(--beeline-ink,CanvasText);color:var(--beeline-canvas,Canvas);box-shadow:0 2px 10px rgba(0,0,0,.18);font-size:0}
      body.beeline-keyboard #focus,body:has(#keyboard:focus) #focus{background:var(--beeline-secondary,GrayText)}
      #focus{display:flex;align-items:center;justify-content:center}
      #focus::before{content:'';width:20px;height:20px;background:currentColor;mask:url('data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.7%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Crect%20x%3D%222%22%20y%3D%224%22%20width%3D%2220%22%20height%3D%2216%22%20rx%3D%222%22%2F%3E%3Cpath%20d%3D%22M10%208h.01%20M12%2012h.01%20M14%208h.01%20M16%2012h.01%20M18%208h.01%20M6%208h.01%20M7%2016h10%20M8%2012h.01%22%2F%3E%3C%2Fsvg%3E') center/contain no-repeat}
      @media(pointer:fine){#bar{display:none!important}}
    </style>`;
  // Keep Beeline viewer query parameters (access, preview, warm, reconnected)
  // even when Squire 1.4.x reassigns endpoint.search with viewport parameters.
  const streamAuthBridge = `<script>(()=>{
      const NativeWebSocket=window.WebSocket;
      const streamPath=new URL('stream',location.href).pathname;
      window.WebSocket=new Proxy(NativeWebSocket,{
        construct(Target,args){
          const next=[...args];
          if(next.length>0){
            try{
              const target=new URL(String(next[0]),location.href);
              if(target.host===location.host&&target.pathname===streamPath){
                for(const [key,value] of new URLSearchParams(location.search)){
                  if(!target.searchParams.has(key)||key==='access'||key==='preview'||key==='warm'||key==='reconnected')
                    target.searchParams.set(key,value);
                }
                next[0]=target.href;
              }
            }catch{}
          }
          return new Target(...next);
        }
      });
    })();</script>`;
  const bridge = `<script>
      const beelineScreen=document.getElementById('screen'),beelineCanvas=document.getElementById('canvas');
      const beelineQuery=new URLSearchParams(location.search),beelinePreview=beelineQuery.has('preview');
      for(const name of ['canvas','ink','secondary','strongStroke']){const color=beelineQuery.get(name);if(color&&/^#[a-f0-9]{6}$/i.test(color))document.documentElement.style.setProperty('--beeline-'+name,color);}
      if(beelineQuery.has('embedded'))document.body.classList.add('beeline-embedded');
      if(beelinePreview||beelineQuery.has('warm'))document.getElementById('bar').style.display='none';
      let beelineInteractive=!beelineQuery.has('warm');
      function beelineMode(){if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'viewer-mode',interactive:beelineInteractive}));
        if(!beelinePreview)document.getElementById('bar').style.display=beelineInteractive?'':'none';}
      addEventListener('message',event=>{if(event.data?.type!=='viewer-mode'||event.data.id!=='${id}'||!beelineQuery.has('warm'))return;
        beelineInteractive=Boolean(event.data.interactive);beelineMode();});
      if(beelineQuery.has('warm'))socket.addEventListener('open',beelineMode);
      let beelineView={zoom:1,left:0,top:0,fitted:false};
      addEventListener('message',event=>{if(event.data?.type!=='viewer-snapshot-request'||event.data.id!=='${id}')return;
        let image=null;try{if(beelineCanvas.width>1&&beelineCanvas.height>1)
          image=beelineCanvas.toDataURL('image/jpeg',0.72).split(',')[1]||null;}catch{}
        const answer={type:'computer-snapshot',id:'${id}',requestId:event.data.requestId,image};
        if(event.source!==window)event.source?.postMessage(answer,event.origin);window.ReactNativeWebView?.postMessage(JSON.stringify(answer));});
      ${viewerLayoutScript}
      function beelineFit(){if(!beelineCanvas.width||!beelineCanvas.height)return;
        beelineView=viewerLayout(beelineView,beelineScreen.clientWidth,beelineScreen.clientHeight,beelineCanvas.width,beelineCanvas.height);
        beelineCanvas.style.width=Math.ceil(beelineView.width)+'px';beelineCanvas.style.height=Math.ceil(beelineView.height)+'px';
        beelineCanvas.style.left=Math.round(beelineView.left)+'px';beelineCanvas.style.top=Math.round(beelineView.top)+'px';}
      new MutationObserver(beelineFit).observe(beelineCanvas,{attributes:true,attributeFilter:['width','height']});
      // Keep the page in the space above the phone keyboard. A tiny viewport
      // difference is not a keyboard and must not move the closed layout.
      // Squire's #screen uses flex:1, so a plain height grows back to the
      // layout viewport. Pin the used box, fit to that box, and put the
      // keyboard button inside the visible viewport. Closing the keyboard
      // restores the flex layout and the bottom-anchored button.
      let beelineSavedZoom=1,beelineKeyboardOpen=false,beelineKeyboardFitted=false;
      function beelinePlaceKeyboard(open){
        if(!open){document.body.classList.remove('beeline-keyboard');return;}
        const vv=window.visualViewport,visible=Math.round(vv.height),origin=Math.round(vv.offsetTop);
        const button=document.getElementById('focus'),buttonHeight=(button&&button.offsetHeight)||42;
        const root=document.documentElement;
        root.style.setProperty('--beeline-visible-height',visible+'px');
        root.style.setProperty('--beeline-visible-top',origin+'px');
        root.style.setProperty('--beeline-button-top',Math.max(origin,origin+visible-buttonHeight-12)+'px');
        document.body.classList.add('beeline-keyboard');
      }
      function beelineAboveKeyboard(){
        if(scrollX||scrollY)scrollTo(0,0);
        const vv=window.visualViewport,raw=vv?Math.max(0,Math.round(innerHeight-vv.height-vv.offsetTop)):0,inset=raw>=80?raw:0;
        if(inset>0&&vv){
          if(!beelineKeyboardOpen){beelineSavedZoom=beelineView.zoom||1;beelineKeyboardOpen=true;beelineKeyboardFitted=false;}
          beelinePlaceKeyboard(true);
          const boxChanged=!beelineKeyboardFitted||beelineView.viewHeight!==beelineScreen.clientHeight||beelineView.remoteWidth!==beelineCanvas.width||beelineView.remoteHeight!==beelineCanvas.height;
          beelineFit();
          if(boxChanged&&beelineView.minZoom){beelineKeyboardFitted=true;beelineView.zoom=beelineView.minZoom;beelineFit();}
        }else{
          if(beelineKeyboardOpen){beelineKeyboardOpen=false;beelineKeyboardFitted=false;beelineView.zoom=beelineSavedZoom;beelinePlaceKeyboard(false);}
          beelineFit();
        }
      }
      // Desktop click-to-type: the embedded page holds the keys until Esc is
      // pressed twice in a row. The first Esc still reaches the remote page;
      // the second is kept here and hands the keys back to the app.
      if(parent!==window&&!beelinePreview){let beelineEscapes=0;
        const beelineKeysNotice=type=>parent.postMessage({type,id:'${id}'},'*');
        addEventListener('keydown',event=>{if(event.key!=='Escape'){beelineEscapes=0;return;}
          if(event.repeat)return;beelineEscapes+=1;if(beelineEscapes<2)return;beelineEscapes=0;
          event.preventDefault();event.stopImmediatePropagation();document.activeElement?.blur?.();
          beelineKeysNotice('computer-keys-released');},true);}
      const beelineKeys=document.getElementById('keyboard'),beelineShow=document.getElementById('focus');
      if(beelineShow&&beelineKeys)beelineShow.onclick=()=>{
        beelineKeys.style.cssText='position:fixed;left:0;top:0;width:1px;height:1px;margin:0;padding:0;border:0;opacity:0';
        beelineKeys.focus({preventScroll:true});
      };
      if(window.visualViewport){visualViewport.addEventListener('resize',beelineAboveKeyboard);visualViewport.addEventListener('scroll',beelineAboveKeyboard);}
      addEventListener('resize',beelineAboveKeyboard);beelineAboveKeyboard();
      function beelinePans(dx,dy){return beelineView.zoom>1||(Math.abs(dx)>Math.abs(dy)&&beelineView.width>beelineScreen.clientWidth);}
      // A trackpad pinch arrives as ctrl+wheel. Zoomed in, the wheel pans the page view.
      beelineCanvas.addEventListener('wheel',event=>{if(!event.ctrlKey&&!beelinePans(event.deltaX,event.deltaY))return;
        event.preventDefault();event.stopImmediatePropagation();const box=beelineScreen.getBoundingClientRect();
        if(event.ctrlKey)beelineView=viewerZoomAt(beelineView,beelineView.zoom*Math.exp(-event.deltaY/300),event.clientX-box.left,event.clientY-box.top);
        else{beelineView.left-=event.deltaX;beelineView.top-=event.deltaY;}
        beelineFit();},{capture:true,passive:false});
      {let drag,pinch;const pointers=new Map();
        beelineCanvas.addEventListener('pointerdown',event=>{if(event.pointerType!=='touch')return;
          event.preventDefault();event.stopImmediatePropagation();beelineCanvas.setPointerCapture(event.pointerId);
          pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});
          if(pointers.size===1)drag={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false};
          if(pointers.size===2){const [a,b]=[...pointers.values()];pinch={distance:Math.hypot(a.x-b.x,a.y-b.y),zoom:beelineView.zoom,
            left:beelineView.left,top:beelineView.top,x:(a.x+b.x)/2-beelineScreen.getBoundingClientRect().left,
            y:(a.y+b.y)/2-beelineScreen.getBoundingClientRect().top};if(drag)drag.moved=true;}
          beelineCanvas.focus({preventScroll:true});},true);
        beelineCanvas.addEventListener('pointermove',event=>{if(event.pointerType!=='touch'||!pointers.has(event.pointerId))return;
          event.preventDefault();event.stopImmediatePropagation();pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});
          if(pinch&&pointers.size>=2){const [a,b]=[...pointers.values()],distance=Math.hypot(a.x-b.x,a.y-b.y),ratio=Math.max(.25,distance/pinch.distance);
            const zoom=Math.min(4,Math.max(beelineView.minZoom??1,pinch.zoom*ratio)),z=zoom/pinch.zoom;
            beelineView.zoom=zoom;beelineView.left=(a.x+b.x)/2-beelineScreen.getBoundingClientRect().left-(pinch.x-pinch.left)*z;
            beelineView.top=(a.y+b.y)/2-beelineScreen.getBoundingClientRect().top-(pinch.y-pinch.top)*z;beelineFit();return;}
          if(drag?.id!==event.pointerId)return;const dx=drag.x-event.clientX,dy=drag.y-event.clientY;
          if(Math.abs(dx)+Math.abs(dy)>3){drag.moved=true;
            if(beelinePans(dx,dy)){beelineView.left-=dx;beelineView.top-=dy;beelineFit();}
            else send({type:'wheel',delta_x:dx,delta_y:dy,...point(event)});}
          drag.x=event.clientX;drag.y=event.clientY;},true);
        beelineCanvas.addEventListener('pointerup',event=>{if(event.pointerType!=='touch')return;
          event.preventDefault();event.stopImmediatePropagation();const wasPinch=Boolean(pinch);pointers.delete(event.pointerId);
          if(pointers.size<2)pinch=undefined;
          // Use the desktop mouse path for taps: Squire touch input is offset twice in cross-origin frames.
          if(drag?.id===event.pointerId&&!drag.moved&&!wasPinch){const p=point(event);send({type:'pointer',phase:'down',button:'left',...p});send({type:'pointer',phase:'up',button:'left',...p});}
          drag=undefined;if(pointers.size===1){const [id,p]=[...pointers.entries()][0];drag={id,x:p.x,y:p.y,moved:true};}},true);
        beelineCanvas.addEventListener('pointercancel',event=>{if(event.pointerType==='touch'){pointers.delete(event.pointerId);drag=undefined;pinch=undefined;}},true);
      }
      // Paste the viewer's own clipboard as text. Squire forwards Ctrl/Cmd+V
      // as a key, which pastes the remote machine's clipboard instead. A
      // focused canvas is not editable, so the shortcut moves focus to a
      // hidden field and the browser pastes there. The shortcut never
      // reaches the remote page, even when this clipboard has no text, so
      // the remote machine's clipboard is never pasted.
      const beelinePaste=document.createElement('textarea');
      beelinePaste.setAttribute('aria-hidden','true');beelinePaste.tabIndex=-1;
      beelinePaste.style.cssText='position:fixed;left:-1000px;top:0;width:1px;height:1px;opacity:0';document.body.append(beelinePaste);
      addEventListener('keydown',event=>{if(!(event.ctrlKey||event.metaKey)||event.altKey||event.key.toLowerCase()!=='v'||document.activeElement!==beelineCanvas)return;
        event.stopImmediatePropagation();beelinePaste.value='';beelinePaste.focus();},true);
      beelinePaste.addEventListener('paste',event=>{event.preventDefault();event.stopImmediatePropagation();
        const text=event.clipboardData?.getData('text/plain');beelineCanvas.focus();if(text)sendText(text);});
      beelinePaste.addEventListener('keyup',()=>beelineCanvas.focus());
      addEventListener('message',event=>{if(event.source!==window||event.data?.type!=='viewer-paste'||event.data.id!=='${id}')return;
        if(typeof event.data.text==='string'&&event.data.text)sendText(event.data.text);});
      // Signal a decoded canvas paint, not merely the receipt of JPEG bytes.
      let beelineFirstFrame=false;
      const beelineContext=beelineCanvas?.getContext('2d');
      if(beelineContext){const draw=beelineContext.drawImage.bind(beelineContext);
        beelineContext.drawImage=(...args)=>{draw(...args);if(beelineFirstFrame)return;beelineFirstFrame=true;
          requestAnimationFrame(()=>requestAnimationFrame(()=>{const value={type:'computer-first-frame',id:'${id}',at:Date.now()};
            parent.postMessage(value,'*');window.ReactNativeWebView?.postMessage(JSON.stringify(value));}));};}
      ${lastFrameBase64 ? `if(!beelinePreview)socket.dispatchEvent(new MessageEvent('message',{data:atob('${lastFrameBase64}')}));` : ''}
      socket.addEventListener('close',async()=>{
        const notify=type=>{const value={type,id:'${id}'};parent.postMessage(value,'*');window.ReactNativeWebView?.postMessage(JSON.stringify(value));};
        try{const reply=await fetch('status'+location.search,{cache:'no-store'});const state=await reply.json();
          if(state.status==='live'&&!new URLSearchParams(location.search).has('reconnected')){
            const next=new URL(location.href);next.searchParams.set('reconnected','1');location.replace(next.href);return;
          }
          notify(state.status==='ended'?'computer-ended':'computer-unavailable');
        }catch{notify('computer-unavailable');}
      });
    </script>`;
  // The viewer owns every gesture: a page-level zoom would move the whole
  // layout and cancel the two-finger pointer stream before the bridge sees it.
  const withoutUpstreamViewport = securedHtml.replace(
    /<meta[^>]*name\s*=\s*["']?viewport["']?[^>]*>/gi,
    '',
  );
  return withoutUpstreamViewport
    .replace('</head>', `${coverStyle}${streamAuthBridge}</head>`)
    .replace('</body>', `${bridge}</body>`);
}
