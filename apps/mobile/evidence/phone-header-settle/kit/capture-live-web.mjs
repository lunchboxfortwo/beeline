// Signed-in Mobile Web header capture against a local server and seeded database.
// usage: node capture-live-web.mjs <playwright index.mjs> <chromium> <web origin> <review secret> <light|dark> <out dir>
// Every animation frame of each step records the Chats header's height and
// background and the top of the first chat row. A frame overlaps when the
// first row starts above the header's bottom while the list is at its top.
// A step jumps when the row moves again after its first landed position.
import {mkdir,writeFile} from 'node:fs/promises';
const [playwright,executablePath,origin,secret,scheme,out]=process.argv.slice(2);
const {chromium}=await import(playwright);
await mkdir(out,{recursive:true});
const browser=await chromium.launch({executablePath,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,hasTouch:true,isMobile:true,colorScheme:scheme});
const page=await context.newPage();
page.setDefaultTimeout(15000);
try{
page.on('pageerror',error=>console.log('PAGEERROR',String(error)));
await page.goto(`${origin}/review/${secret}`);
await page.waitForURL('**/beeline/channels',{timeout:90000});
await page.waitForTimeout(4000);

// The 200-chat seeded Workspace, so the list can scroll under the header.
await page.locator('[data-testid="workspace-switcher"]:visible').first().click();
await page.locator('[aria-label="Latency Rig 200"]:visible').first().click();
await page.getByText('Rig room 001').first().waitFor({timeout:30000});
await page.waitForTimeout(3000);

await page.evaluate(()=>{
  const ROW=/^room-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const shown=el=>{if(!el)return null;const r=el.getBoundingClientRect();return r.width&&r.height?r:null;};
  const firstShown=selector=>{for(const el of document.querySelectorAll(selector)){const r=shown(el);if(r)return {el,r};}return null;};
  const sample=()=>{
    // The shell's overlay, or (branch) the Chats page's own copy while a page is pushed over it.
    const overlay=firstShown('[data-testid="shared-tab-header"]');
    let header=overlay,source=overlay?'overlay':null;
    if(!header){
      for(const space of document.querySelectorAll('[data-testid="tab-header-space"]')){
        const r=shown(space);if(r&&space.querySelector('[data-testid="chat-list-header"],[data-testid="header-search"]')){header={el:space,r};source='page';break;}
      }
    }
    let rowTop=null,scroller=null;
    for(const el of document.querySelectorAll('[data-testid^="room-"]')){
      if(!ROW.test(el.dataset.testid))continue;
      const r=shown(el);if(!r||r.bottom<=0||r.top>=innerHeight)continue;
      if(rowTop===null||r.top<rowTop){rowTop=Math.round(r.top);scroller=el;}
    }
    let scrollTop=0;
    for(let node=scroller?.parentElement;node;node=node.parentElement)if(node.scrollTop>0){scrollTop=node.scrollTop;break;}
    const inChat=Boolean(firstShown('[data-testid="chat-back"]'));
    const bottom=header?Math.round(header.r.bottom):null;
    return {
      path:location.pathname,source,inChat,
      headerHeight:header?Math.round(header.r.height):0,headerBottom:bottom,
      headerBg:header?getComputedStyle(header.el).backgroundColor:null,
      rowTop,scrollTop:Math.round(scrollTop),
      overlap:!inChat&&scrollTop===0&&rowTop!==null&&bottom!==null&&rowTop<bottom,
      // A row on screen with no Chats header at all, outside a chat.
      bare:!inChat&&rowTop!==null&&!header,
    };
  };
  window.__watch=(frames)=>new Promise(resolve=>{
    const seen=[];let last='';let n=0;
    const tick=()=>{const s=sample();const key=JSON.stringify(s);if(key!==last){seen.push({frame:n,...s});last=key;}
      if(++n<frames)requestAnimationFrame(tick);else resolve({frames:n,states:seen});};
    requestAnimationFrame(tick);
  });
});
const tapTestId=async id=>page.locator(`[data-testid="${id}"]:visible`).first().click({timeout:15000});
const firstRow=()=>page.locator('[data-testid^="room-"][aria-label^="Open chat"]:visible').first();
const opaque=color=>Boolean(color)&&!/rgba\(.*,\s*0\)$/.test(color)&&!/rgba\(.*,\s*0?\.\d+\)$/.test(color)&&color!=='transparent';
const step=async(name,action,frames=90)=>{
  const watching=page.evaluate(n=>window.__watch(n),frames);
  await page.waitForTimeout(20);await action();
  const watched=await Promise.race([watching,new Promise((_,reject)=>setTimeout(()=>reject(new Error(`${name}: frame watch timed out`)),15000))]);
  await page.waitForTimeout(300);
  await page.screenshot({path:`${out}/${name}.png`});
  const {states}=watched;
  // Each state lasts until the next one; count the frames it covered.
  const span=(i)=>(states[i+1]?.frame??watched.frames)-states[i].frame;
  const framesWhere=(test)=>states.reduce((n,s,i)=>n+(test(s)?span(i):0),0);
  const list=states.filter(s=>s.rowTop!==null&&!s.inChat&&s.scrollTop===0);
  const landed=list.slice(1);
  return {
    name,frames:watched.frames,states,
    overlapFrames:framesWhere(s=>s.overlap),
    bareFrames:framesWhere(s=>s.bare),
    transparentHeaderFrames:framesWhere(s=>s.headerBg!==null&&!opaque(s.headerBg)),
    rowJumped:new Set(landed.map(s=>s.rowTop)).size>1,
  };
};
const results=[];
await page.screenshot({path:`${out}/0-chats.png`});
results.push(await step('1-search-open',()=>tapTestId('room-search-open')));
results.push(await step('2-search-close',()=>tapTestId('room-search-close')));
results.push(await step('3-search-reopen',()=>tapTestId('room-search-open')));
results.push(await step('4-team-from-search',()=>tapTestId('tab-people')));
results.push(await step('5-chats-collapsed',()=>tapTestId('tab-chats')));
// Leaving Chats closes its search, so Chats returns collapsed.
results.push(await step('7-tasks',()=>tapTestId('tab-tags')));
results.push(await step('8-settings',()=>tapTestId('tab-settings')));
results.push(await step('9-chats',()=>tapTestId('tab-chats')));
results.push(await step('10-scroll-under-header',async()=>{const box=await firstRow().boundingBox();await page.mouse.move(195,box.y+box.height+200);await page.mouse.wheel(0,600);}));
results.push(await step('11-scroll-top',async()=>{await page.mouse.move(195,400);await page.mouse.wheel(0,-5000);}));
results.push(await step('12-open-chat',()=>firstRow().click()));
await page.waitForTimeout(1500);
results.push(await step('13-back-button',()=>tapTestId('chat-back')));
results.push(await step('14-open-chat-again',()=>firstRow().click()));
await page.waitForTimeout(1500);
results.push(await step('15-browser-back',()=>page.goBack()));
await writeFile(`${out}/results.json`,JSON.stringify(results,null,2));
console.log(scheme,JSON.stringify(results.map(r=>({step:r.name,overlapFrames:r.overlapFrames,bareFrames:r.bareFrames,transparentHeaderFrames:r.transparentHeaderFrames,rowJumped:r.rowJumped,
  states:r.states.map(s=>[s.frame,s.source,s.headerHeight,s.rowTop,s.scrollTop,s.inChat?'chat':''])}))));
}finally{await browser.close();}
