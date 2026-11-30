// Signed-in Mobile Web capture against a local server and seeded database.
// usage: node capture-live-web.mjs <playwright index.mjs> <chromium> <web origin> <review secret> <light|dark> <out dir>
// Signs in through the local review link, then switches tabs with Chats search
// open and closed. Each frame records the first content text, the header and
// the tab bar. A settle is a change after the switch's first
// frame without input.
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

// Per frame: the first visible content text's top, the visible header's
// height and the tab bar's top. Text inside the header or tab bar is skipped.
await page.evaluate(()=>{
  const visibleRect=id=>{for(const el of document.querySelectorAll(`[data-testid="${id}"]`)){const r=el.getBoundingClientRect();if(r.width&&r.height)return r;}return null;};
  const sample=()=>{
    const header=visibleRect('shared-tab-header'),bar=visibleRect('shared-tab-bar');
    let top=Infinity;
    const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      if(!node.textContent.trim())continue;
      const host=node.parentElement;if(host.closest('[data-testid="shared-tab-header"],[data-testid="shared-tab-bar"]'))continue;
      const range=document.createRange();range.selectNodeContents(node);const r=range.getBoundingClientRect();
      if(!r.width||!r.height||r.bottom<=0||r.top>=innerHeight)continue;
      top=Math.min(top,Math.round(r.top));
    }
    return {top:top===Infinity?null:top,header:header?Math.round(header.height):0,bar:bar?Math.round(bar.top):null};
  };
  window.__watch=(frames=60)=>new Promise(resolve=>{
    const seen=[];let last='';let n=0;
    const tick=()=>{const s=sample();const key=JSON.stringify(s);if(key!==last){seen.push({frame:n,...s});last=key;}
      if(++n<frames)requestAnimationFrame(tick);else resolve(seen);};
    requestAnimationFrame(tick);
  });
});
const tapTestId=async id=>page.locator(`[data-testid="${id}"]:visible`).first().click({timeout:15000});
const step=async(name,action)=>{
  const watching=page.evaluate(()=>window.__watch());
  await page.waitForTimeout(20);await action();
  const states=await Promise.race([watching,new Promise((_,reject)=>setTimeout(()=>reject(new Error(`${name}: frame watch timed out`)),10000))]);await page.waitForTimeout(300);
  await page.screenshot({path:`${out}/${name}.png`});
  // The first sample is the old page; the switch itself is one change. Any
  // further distinct state is the new page settling.
  const landed=states.filter(s=>s.top!==null).slice(1);
  const moved=new Set(landed.map(s=>`${s.top}:${s.header}:${s.bar}`)).size>1;
  return {name,states,settled:moved};
};
const results=[];
await page.screenshot({path:`${out}/1-chats.png`});
results.push(await step('2-chats-search',()=>tapTestId('room-search-open')));
results.push(await step('3-team',()=>tapTestId('tab-people')));
results.push(await step('4-chats-collapsed',()=>tapTestId('tab-chats')));
results.push(await step('5-tasks',()=>tapTestId('tab-tags')));
results.push(await step('6-settings',()=>tapTestId('tab-settings')));
await writeFile(`${out}/results.json`,JSON.stringify(results,null,2));
console.log(scheme,JSON.stringify(results.map(r=>({step:r.name,settled:r.settled,states:r.states.map(s=>[s.top,s.header,s.bar])}))));
}finally{await browser.close();}
