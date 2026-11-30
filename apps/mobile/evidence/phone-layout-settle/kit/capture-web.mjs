// Mobile Web capture for the phone layout settle proof.
// usage: node capture-web.mjs <playwright index.mjs> <chromium> <base url> <bone|obsidian> <out dir>
// Records, frame by frame, where the watched elements sit, and screenshots each
// settled state. A settle is a watched element that appears in one place and
// then moves without input.
import {mkdir,writeFile} from 'node:fs/promises';
const [playwright,executablePath,base,theme,out]=process.argv.slice(2);
const {chromium}=await import(playwright);
await mkdir(out,{recursive:true});
const browser=await chromium.launch({executablePath,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,hasTouch:true,isMobile:true});

// Each frame, the rounded rect of every watched test ID; only changes are kept.
const recorder=()=>{
  window.__watch=(ids,frames=90)=>new Promise(resolve=>{
    const states=[];let last='';let frame=0;
    const tick=()=>{
      const now={};
      for(const id of ids){const el=[...document.querySelectorAll(`[data-testid="${id}"]`)].find(node=>node.getClientRects().length);
        if(el){const b=el.getBoundingClientRect();now[id]={top:Math.round(b.top),bottom:Math.round(b.bottom),left:Math.round(b.left),width:Math.round(b.width)};}}
      const key=JSON.stringify(now);if(key!==last){states.push({frame,...now});last=key;}
      if(++frame<frames)requestAnimationFrame(tick);else resolve(states);
    };requestAnimationFrame(tick);
  });
};
// An element that appeared and then moved (or resized) within the window.
const moved=(states,id)=>{const seen=states.map(s=>s[id]).filter(Boolean).map(r=>JSON.stringify(r));return new Set(seen).size>1;};
const results={};
async function open(path,ids){
  const page=await context.newPage();
  page.on('pageerror',e=>console.log('PAGEERROR',String(e).slice(0,300)));
  await page.addInitScript(recorder);
  await page.addInitScript(ids=>{window.__launch=new Promise(r=>{const start=()=>window.__watch(ids,240).then(r);
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();});},ids);
  await page.goto(`${base}${path}${path.includes('?')?'&':'?'}theme=${theme}`);
  return page;
}
const tap=async(page,id)=>page.locator(`[data-testid="${id}"]:visible`).first().click();
async function during(page,ids,action,frames=60){
  const pending=page.evaluate(([ids,frames])=>window.__watch(ids,frames),[ids,frames]);
  await page.waitForTimeout(20);await action();return pending;
}

// 1. Tabs: cold launch, then Chats with search open → Team → Chats (search closed) → Tasks.
{
  const ids=['probe-page-Chats','probe-page-Team','probe-page-Tasks','shared-tab-bar','shared-tab-header'];
  const page=await open('/beeline/channels',ids);
  const launch=await page.evaluate(()=>window.__launch);
  await page.waitForTimeout(500);await page.screenshot({path:`${out}/tabs-1-launch.png`});
  await tap(page,'room-search-open');await page.waitForTimeout(800);
  await page.screenshot({path:`${out}/tabs-2-chats-search.png`});
  const toTeam=await during(page,ids,()=>tap(page,'tab-people'));
  await page.waitForTimeout(300);await page.screenshot({path:`${out}/tabs-3-team.png`});
  const toChats=await during(page,ids,()=>tap(page,'tab-chats'));
  await page.waitForTimeout(300);await page.screenshot({path:`${out}/tabs-4-chats-collapsed.png`});
  const toTasks=await during(page,ids,()=>tap(page,'tab-tags'));
  await page.waitForTimeout(300);await page.screenshot({path:`${out}/tabs-5-tasks.png`});
  results.tabs={
    launch:{states:launch,pageMoved:moved(launch,'probe-page-Chats')},
    searchToTeam:{states:toTeam,pageMoved:moved(toTeam,'probe-page-Team')},
    teamToCollapsedChats:{states:toChats,pageMoved:moved(toChats,'probe-page-Chats')},
    chatsToTasks:{states:toTasks,pageMoved:moved(toTasks,'probe-page-Tasks')},
  };
  await page.close();
}
// 2. A single-file card whose preview fails after its loading frame.
{
  const ids=['artifact-title','artifact-open','probe-after-card'];
  const page=await open('/buzz/artifact',ids);
  await page.waitForTimeout(250);await page.screenshot({path:`${out}/artifact-1-loading.png`});
  const launch=await page.evaluate(()=>window.__launch);
  await page.screenshot({path:`${out}/artifact-2-failed.png`});
  results.artifact={states:launch,titleMoved:moved(launch,'artifact-title'),openMoved:moved(launch,'artifact-open')};
  await page.close();
}
// 3. The Room sheet's Repository control: Create, then open the owner list.
{
  const ids=['room-repo-head','room-repo-owner','room-owner-menu'];
  const page=await open('/buzz/repo',ids);
  await page.evaluate(()=>window.__launch);
  await tap(page,'room-repo-row');await page.waitForTimeout(400);
  await tap(page,'room-repo-mode-create');await page.waitForTimeout(400);
  await page.screenshot({path:`${out}/repo-1-create.png`});
  const states=await during(page,ids,()=>tap(page,'room-repo-owner'));
  await page.waitForTimeout(300);await page.screenshot({path:`${out}/repo-2-owner-menu.png`});
  // The sheet grows as the menu appears; what matters is any move after that frame.
  const shown=states.slice(states.findIndex(s=>s['room-owner-menu']));
  results.repo={states,headMovedAfterMenu:moved(shown,'room-repo-head'),ownerMovedAfterMenu:moved(shown,'room-repo-owner')};
  await page.close();
}
// 4. The browser viewer's compact Talk dock: expand, send, then a multiline draft.
{
  const ids=['viewer-input','viewer-conversation-pill','viewer-conversation-transcript'];
  const page=await open('/buzz/talk',ids);
  await page.evaluate(()=>window.__launch);
  await page.screenshot({path:`${out}/talk-1-closed.png`});
  const expand=await during(page,ids,()=>tap(page,'viewer-conversation-toggle'),40);
  await page.waitForTimeout(300);
  await page.locator('[data-testid="viewer-input"]').first().fill('Find the annual price');
  await page.keyboard.press('Enter');await page.waitForTimeout(1200);
  await page.screenshot({path:`${out}/talk-2-open.png`});
  const input=page.locator('[data-testid="viewer-input"]').first();
  const multiline=await during(page,ids,async()=>{await input.fill('Compare it with the monthly plan, then list what changes for a team of five people over a whole year');},40);
  await page.waitForTimeout(300);await page.screenshot({path:`${out}/talk-3-multiline.png`});
  // The transcript's bottom edge against the pill's top edge, every recorded frame.
  const gaps=multiline.filter(s=>s['viewer-conversation-transcript']&&s['viewer-conversation-pill'])
    .map(s=>({frame:s.frame,gap:s['viewer-conversation-pill'].top-s['viewer-conversation-transcript'].bottom}));
  const widths=expand.filter(s=>s['viewer-input']).map(s=>({frame:s.frame,width:s['viewer-input'].width}));
  results.talk={expandInputWidths:widths,inputWidthChanged:new Set(widths.map(w=>w.width)).size>1,multilineGaps:gaps,
    gapChanged:new Set(gaps.map(g=>g.gap)).size>1};
  await page.close();
}
await writeFile(`${out}/results.json`,JSON.stringify(results,null,2));
const summary={
  launchPageMoved:results.tabs.launch.pageMoved,searchToTeamMoved:results.tabs.searchToTeam.pageMoved,
  teamToCollapsedChatsMoved:results.tabs.teamToCollapsedChats.pageMoved,chatsToTasksMoved:results.tabs.chatsToTasks.pageMoved,
  failedCardTitleMoved:results.artifact.titleMoved,repoHeadingMovedAfterMenu:results.repo.headMovedAfterMenu,
  talkInputRewrapped:results.talk.inputWidthChanged,talkTranscriptGapChanged:results.talk.gapChanged,
};
console.log(theme,JSON.stringify(summary));
await browser.close();
