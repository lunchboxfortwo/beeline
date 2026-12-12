import { OwnedModelAttempts } from './owned-model-attempt.js';
import { settleAllowance } from './free-agent-accounting.js';
import { groupBPostgresDatabase } from './test-fixtures/test-support-router-group-b-postgres.js';
import { seedOwnedModelFixture, type OwnedModelFixture } from './test-fixtures/owned-model.js';
import { OwnedModelCredentials } from './owned-model-credential.js';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlDatabase } from './database.js';
import { DEFAULT_FREE_AGENT_LIMITS } from './free-agent-limits.js';
import { freeAgentModelTakesImages } from './test-fixtures/free-agent-model-images.js';
import { handleFreeAgentModelRequest, type FreeAgentModelProxyOptions } from './free-agent-model-proxy.js';
import { MODEL, MODEL_AGENT, MODEL_CLAIM, MODEL_OWNER, MODEL_ROOM, MODEL_WORKSPACE, ownedModelFixture } from './test-fixtures/owned-model.js';

vi.mock('./test-fixtures/free-agent-model-images.js', () => ({
  freeAgentModelTakesImages: vi.fn(async () => false),
}));
const ONE = '11111111-1111-4111-8111-111111111111', TWO = '22222222-2222-4222-8222-222222222222';
const input = { messages: [{ role: 'user', content: 'SYNTHETIC_PRIVATE_HISTORY' }], max_tokens: 8 };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const success = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'SYNTHETIC_PRIVATE_ANSWER' } }],
  usage: { prompt_tokens: 10, completion_tokens: 3, cost: 0.00002 } });

describe('actual owned model endpoint and actual quota adapter', () => {
  let f: OwnedModelFixture<SqlDatabase>, closeDatabase:()=>Promise<void>, server: Server, origin: string, options: FreeAgentModelProxyOptions;
  let calls: { body: string; headers: Headers }[], reply: () => Response | Promise<Response>;
  let modelWarnings: unknown[][];
  beforeEach(async context => {
    modelWarnings = [];
    const warn = console.warn.bind(console);
    vi.spyOn(console, 'warn').mockImplementation((...args) => {
      if (args[0] === '[free-agent-model] incomplete response') modelWarnings.push([args[0], JSON.parse(args[1])]);
      else warn(...args);
    });
    vi.mocked(freeAgentModelTakesImages).mockClear();
    const url=process.env.BEELINE_COMMAND_TEST_POSTGRES_URL;
    if(url&&/image input|large provider|current Pi/.test(context.task.name)){
      const pg=await groupBPostgresDatabase(url);f=await seedOwnedModelFixture(pg.database,{installSchema:false,
        ...(/current Pi/.test(context.task.name) ? {model:'deepseek/deepseek-v4.1-flash'} : {})});closeDatabase=pg.close;
    }else{const local=await ownedModelFixture();f=local;closeDatabase=()=>local.db.close();} calls = []; reply = success;
    options = { database: f.db, config: { model: 'unselected/default', dailyTokenCap: 100_000, firstDayTokenCap: 100_000, lifetimeTokenCap: 0 },
      upstreamKey: 'SYNTHETIC_SERVER_PROVIDER_KEY',
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ body: String(init?.body), headers: new Headers(init?.headers) }); return Promise.resolve(reply());
      }) as typeof fetch,
    };
    server = createServer((request, response) => {
      void handleFreeAgentModelRequest(request, response, new URL(request.url!, 'http://fixture').pathname, options).catch(() => response.destroy());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  },60000);
  afterEach(async () => {
    vi.mocked(console.warn).mockRestore();
    vi.useRealTimers(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await closeDatabase();
  },60000);
  const call = (body: Record<string, unknown> | string = input, id = ONE, token?: string, signal?: AbortSignal) => fetch(origin + '/v1/free-agents/model/chat/completions', {
    method: 'POST', headers: { authorization: `Bearer ${token ?? f.token}`, 'x-beeline-model-request': id, 'x-beeline-model-room': MODEL_ROOM,
      'content-type': 'application/json', 'x-beeline-command-generation': 'UNTRUSTED_CALLER_METADATA' }, body: typeof body === 'string' ? body : JSON.stringify(body), signal,
  });
  const counters = async () => ({
    usage: (await f.db.query('SELECT tokens,reservation_credit FROM free_agent_usage')).rows,
    budget: (await f.db.query('SELECT usd FROM free_agent_budget')).rows,
    rate: (await f.db.query('SELECT calls FROM free_agent_call_rate')).rows,
  });

  it.skipIf(!process.env.BEELINE_COMMAND_TEST_POSTGRES_URL).each(['read','stop'] as const)('serializes a current Pi request with a command %s through production PostgreSQL migrations', async change => {
    await f.db.query(`INSERT INTO free_agent_call_rate(owner_id,minute,calls,lifetime_tokens,last_grant)
      SELECT owner_id,0,0,1000,256 FROM free_agents WHERE agent_id=$1`,[MODEL_AGENT]);
    await f.db.query(`INSERT INTO free_agent_budget(day,usd) VALUES(current_date,0.01)`);
    reply = () => new Response('data: '+JSON.stringify({choices:[{delta:{content:'Hello'},finish_reason:'stop'}],
      usage:{prompt_tokens:10,completion_tokens:3,cost:0.00002}})+'\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
    const locked=deferred<void>(), release=deferred<void>();
    const {authorizeCommandOutput}=await import('./agent-command-route-agent-result.js');
    const writer=f.db.transaction(async tx=>{
      await authorizeCommandOutput(tx,MODEL_ROOM,MODEL_AGENT,'synthetic-request');
      locked.resolve();await release.promise;
      if(change==='stop') await tx.query(`SELECT beeline_finish_agent_command(id,'cancelled','stop',NULL)
        FROM agent_commands WHERE agent_id=$1`,[MODEL_AGENT]);
    });
    await locked.promise;
    const errors:unknown[]=[];
    const lock=OwnedModelCredentials.prototype.lockInvocation;
    const lockSpy=vi.spyOn(OwnedModelCredentials.prototype,'lockInvocation').mockImplementation(async function(this: OwnedModelCredentials,...args){
      try{await lock.call(this,...args);}catch(error){errors.push(error);throw error;}
    });
    const pending = fetch(origin + '/v1/free-agents/model/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer '+f.token,
        'x-beeline-model-room': MODEL_ROOM, 'x-beeline-model-request': ONE, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash',
        messages: [{ role: 'system', content: 'You are Beebee.' }, { role: 'user', content: 'Hello Beebee' }],
        stream: true, max_tokens: 65_536, stream_options: { include_usage: true } }),
    });
    try{
      await vi.waitFor(async()=>{
        const blocked=await f.db.query<{blocked:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0) blocked`);
        expect(errors.length>0||blocked.rows[0]!.blocked).toBe(true);
      });
      expect(calls).toHaveLength(0);
    }finally{release.resolve();await writer;}
    const response=await pending;
    lockSpy.mockRestore();
    expect(errors).toEqual([]);
    if(change==='stop'){
      expect(response.status).toBe(403);await response.text();expect(calls).toHaveLength(0);
      expect((await f.db.query('SELECT state FROM owned_model_attempts')).rows).toEqual([]);
      expect((await f.db.query('SELECT state FROM agent_commands')).rows).toEqual([{state:'cancelled'}]);
      return;
    }
    expect({status:response.status,body:await response.text()}).toMatchObject({status:200});
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body)).toMatchObject({model:'deepseek/deepseek-v4.1-flash',max_tokens:32_768});
    expect((await f.db.query('SELECT state FROM owned_model_attempts')).rows).toEqual([{state:'succeeded'}]);
  });

  it.skipIf(!process.env.BEELINE_COMMAND_TEST_POSTGRES_URL)('answers a current Pi request while lifecycle holds the free agent row', async () => {
    // Beebee, 2026-11-18 14:16:34: admission passed, then the handoff met an
    // ordinary free_agents row lock and refused (not-dispatched/authority);
    // the turn ended failed with no reason and no visible line.
    await f.db.query(`INSERT INTO free_agent_call_rate(owner_id,minute,calls,lifetime_tokens,last_grant)
      SELECT owner_id,0,0,1000,256 FROM free_agents WHERE agent_id=$1`,[MODEL_AGENT]);
    await f.db.query(`INSERT INTO free_agent_budget(day,usd) VALUES(current_date,0.01)`);
    reply = () => new Response('data: '+JSON.stringify({choices:[{delta:{content:'Hello'},finish_reason:'stop'}],
      usage:{prompt_tokens:10,completion_tokens:3,cost:0.00002}})+'\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
    const locked=deferred<void>(), release=deferred<void>();
    const lifecycle=f.db.transaction(async tx=>{
      await tx.query('SELECT agent_id FROM free_agents WHERE agent_id=$1 FOR UPDATE',[MODEL_AGENT]);
      locked.resolve();await release.promise;
    });
    await locked.promise;
    const pending = fetch(origin + '/v1/free-agents/model/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer '+f.token,
        'x-beeline-model-room': MODEL_ROOM, 'x-beeline-model-request': ONE, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash',
        messages: [{ role: 'system', content: 'You are Beebee.' }, { role: 'user', content: 'Hello Beebee' }],
        stream: true, max_tokens: 65_536, stream_options: { include_usage: true } }),
    });
    let settled=false; void pending.finally(()=>{settled=true;});
    try{
      await vi.waitFor(async()=>{
        const blocked=await f.db.query<{blocked:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0) blocked`);
        expect(settled||blocked.rows[0]!.blocked).toBe(true);
      });
    }finally{release.resolve();await lifecycle;}
    const response=await pending;
    expect({status:response.status,body:await response.text()}).toMatchObject({status:200});
    expect((await f.db.query('SELECT state FROM owned_model_attempts')).rows).toEqual([{state:'succeeded'}]);
    expect(calls).toHaveLength(1);
    expect((await f.db.query('SELECT state FROM agent_commands')).rows).toEqual([{state:'pending'}]);
  });

  it('keeps the original claimed invocation usable after the former execution window', async () => {
    await f.db.query("UPDATE agent_commands SET created_at=clock_timestamp()-interval '2 hours'");
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('SYNTHETIC_PRIVATE_ANSWER');
    expect(calls).toHaveLength(1);
    expect((await f.db.query('SELECT state FROM agent_commands')).rows).toEqual([{ state: 'pending' }]);
  });

  it('sends N concurrent owner calls directly upstream while retaining the spend refusal', async () => {
    const release=deferred<void>(), allStarted=deferred<void>();
    options.config.dailyTokenCap=1_000_000;options.config.firstDayTokenCap=1_000_000;
    const count=40;
    reply=async()=>{
      if (calls.length === count) allStarted.resolve();
      await release.promise;
      return success();
    };
    const pending=Array.from({length:count},(_,index)=>call({messages:[{role:'user',content:`Distinct authorized call ${index}`}],max_tokens:256},
      `11111111-1111-4111-8111-${String(index).padStart(12,'0')}`).catch(()=>new Response('{}',{status:599})));
    try {
      await Promise.race([allStarted.promise, Promise.race(pending).then(response => {
        throw new Error(`Model request returned HTTP ${response.status} before all requests reached the provider`);
      })]);
      expect(calls).toHaveLength(count);
    } finally { release.resolve();await Promise.allSettled(pending); }
    const results=await Promise.all(pending);
    for(const response of results){expect(response.status).toBe(200);await response.text();}
    options.config.dailyTokenCap=100;options.config.firstDayTokenCap=100;
    const refused=await call({messages:[{role:'user',content:'Fresh call after spend exhaustion'}]},TWO);
    expect(refused.status).toBe(403);expect(calls).toHaveLength(count);
  });

  it('reads the recorded result on the existing POST leaf without another paid provider request',async()=>{
    const response=await call();expect(response.status).toBe(200);await response.text();
    const recorded=await call();expect(recorded.status).toBe(409);
    const body=await recorded.json();expect(body.receipt.state).toBe('succeeded');
    expect(calls).toHaveLength(1);
    const removedRead=await fetch(origin+'/v1/free-agents/model/requests/'+ONE,{headers:{authorization:'Bearer '+f.token}});
    expect(removedRead.status).toBe(404);await removedRead.text();
  });

  it('uses one bearer for successive turns in the Room while recording each attempt separately', async () => {
    const first = await call();
    expect(first.status).toBe(200);
    await first.text();
    await f.db.query("UPDATE agent_commands SET state='complete' WHERE id=$1", [f.actor.binding.commandId]);
    const idle = await call(input, TWO);
    expect(idle.status).toBe(401);
    await idle.text();
    expect(calls).toHaveLength(1);

    await f.db.query(`INSERT INTO agent_commands(id,room_id,agent_id,turn_request_id,action,reason,root_command_id,root_source_message_id,
      agent_depth,state) VALUES('second-command',$1,$2,'second-request','input','human_tag','second-command','second-source',0,'pending')`, [MODEL_ROOM, MODEL_AGENT]);
    await f.db.query(`INSERT INTO agent_turns(room_id,request_id,agent_id,status,started_at)
      VALUES($1,'second-request',$2,'working',now())`, [MODEL_ROOM, MODEL_AGENT]);
    const second = await call(input, TWO);
    expect(second.status).toBe(200);
    await second.text();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers.has('x-beeline-model-room')).toBe(false);
    expect(calls[1]!.headers.get('authorization')).toBe('Bearer SYNTHETIC_SERVER_PROVIDER_KEY');
    expect((await f.db.query('SELECT command_id,state FROM owned_model_attempts ORDER BY created_at')).rows).toEqual([
      { command_id: f.actor.binding.commandId, state: 'succeeded' },
      { command_id: 'second-command', state: 'succeeded' },
    ]);
  });

  it('reconciles a lost provider reply inside the existing leaf from its recorded receipt',async()=>{
    reply=async()=>{
      const binding=f.actor.binding;
      await new OwnedModelAttempts(f.db,f.credentials).settleUsage(f.actor,ONE,{tokens:13,usd:0.00002},'succeeded',async(tx,reservation)=>{
        await settleAllowance(tx,binding.ownerId,binding.agentId,reservation.day,
          13-reservation.reserved,-reservation.credit,0.00002-reservation.reservedUsd,{modelRequestId:ONE});
      });
      throw new TypeError('synthetic lost provider reply after recorded completion');
    };
    const response=await call();expect(response.status).toBe(409);
    const body=await response.json();expect(body.receipt.state).toBe('succeeded');
    expect(calls).toHaveLength(1);
    expect(Number((await counters()).usage[0]?.tokens)).toBe(13);
  });
  it('rejects an invalid model token',async()=>{
    const response=await call(input,ONE,'bfm_retired');expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({error:{code:'owned_model_authority'}});expect(calls).toHaveLength(0);
  });

  it('pins actual command model, strips private identity headers, settles real quota once and replays outcome only', async () => {
    const first = await call({ ...input, model: 'attacker/model', models: ['attacker/fallback'], n: 5, provider: { order: ['attacker'] } });
    expect(first.status).toBe(200); expect(await first.text()).toContain('SYNTHETIC_PRIVATE_ANSWER'); expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body)).toEqual({ ...input, model: MODEL, usage: { include: true } });
    expect([...calls[0]!.headers.keys()].sort()).toEqual(['authorization', 'content-type', 'http-referer', 'x-title']);
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer SYNTHETIC_SERVER_PROVIDER_KEY');
    expect(calls[0]!.body).not.toContain(f.token); expect(freeAgentModelTakesImages).not.toHaveBeenCalled();
    expect((await counters()).usage.map(row => Number(row.tokens))).toEqual([13]);
    expect(Number((await counters()).budget[0]?.usd)).toBeCloseTo(0.00002);
    expect((await f.db.query(`SELECT kind FROM free_agent_events WHERE kind='model_usage'`)).rowCount).toBe(1);
    const before = await counters(), replay = await call(); expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ receipt: { requestId: ONE, state: 'succeeded', evidence: { kind: 'usage', tokens: 13 } } });
    expect(calls).toHaveLength(1); expect(await counters()).toEqual(before);
    const stored = JSON.stringify((await f.db.query('SELECT * FROM owned_model_attempts')).rows);
    for (const secret of ['SYNTHETIC_PRIVATE_HISTORY', 'SYNTHETIC_PRIVATE_ANSWER', 'SYNTHETIC_SERVER_PROVIDER_KEY', f.token]) expect(stored).not.toContain(secret);
  });

  it('delivers an owned stream beyond the former window without spending preparation time', async () => {
    const originalNow = Date.now;
    let wall = originalNow();
    vi.spyOn(Date, 'now').mockImplementation(() => wall);
    options.config.limits = { ...DEFAULT_FREE_AGENT_LIMITS };
    let part = 0;
    const frames=[
      'data: '+JSON.stringify({choices:[{delta:{content:'AUTHORIZED_CHUNK'}}]})+'\n\n',
      'data: '+JSON.stringify({choices:[{delta:{content:'LATE_CHUNK'}}]})+'\n\n',
      'data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:3,cost:0.00002}})+'\n\ndata: [DONE]\n\n',
    ];
    reply=()=>new Response(new ReadableStream({async pull(controller){
      if(part===1){
        wall+=2*60*60_000;
        // Advancing PGlite's clock must include the real source-renewal event.
        // Ownership remains live throughout execution; only elapsed execution limits are gone.
        await f.db.query('UPDATE live_server_instances SET renewed_at=clock_timestamp()');
      }
      if(part<frames.length) controller.enqueue(new TextEncoder().encode(frames[part++]));else controller.close();
    }},{highWaterMark:0}),{headers:{'content-type':'text/event-stream'}});
    let received = '';
    try {
      const response = await call({ ...input, stream: true });
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      try { for (;;) { const next = await reader.read(); if (next.done) break; received += decoder.decode(next.value); } }
      catch { /* Expiry closes the stream before the provider's next frame. */ }
    } catch { /* The transport may observe the close before its first packet. */ }
    finally { vi.mocked(Date.now).mockRestore(); }
    expect(received).toContain('LATE_CHUNK');
    expect(calls).toHaveLength(1);
    expect((await f.db.query(`SELECT state FROM owned_model_attempts`)).rows).toEqual([{ state: 'succeeded' }]);
    expect(Number((await counters()).usage[0]?.tokens)).toBeGreaterThan(0);
  });

  it('ends a lost model result while retaining allowance and refusing same-ID and new-UUID retries', async () => {
    reply = () => Promise.reject(new Error('SYNTHETIC_PRIVATE_PROVIDER_FAILURE'));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const first = await call(); expect(first.status).toBe(409); expect(await first.json()).toMatchObject({ error: { code: 'owned_model_unknown' } });
    const before = await counters(); expect(Number(before.usage[0]?.tokens)).toBeGreaterThan(0);
    expect((await f.db.query('SELECT state,report_outcome FROM agent_commands')).rows).toEqual([{state:'complete',report_outcome:'failed'}]);
    expect((await f.db.query('SELECT status FROM agent_turns')).rows).toEqual([{status:'failed'}]);
    expect((await f.db.query('SELECT text FROM messages')).rows).toEqual([{text:'@synthetic_model_agent failed · Model request did not complete'}]);
    expect((await f.db.query('SELECT state FROM owned_model_attempts')).rows).toEqual([{state:'unknown'}]);
    const replay = await call(); expect(replay.status).toBe(401);await replay.text();
    const changedId = await call(input, TWO); expect(changedId.status).toBe(401);await changedId.text();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000); vi.useRealTimers();
    expect(calls).toHaveLength(1); expect(await counters()).toEqual(before);
  });

  it.each([402, 429, 500])('makes one actual upstream attempt for HTTP%s without Retry-After resubmission', async status => {
    reply = () => Response.json({ error: { metadata: { reason: 'in_flight_budget_exhausted' } } }, { status, headers: { 'retry-after': '1' } });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const first = await call(); expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ receipt: { state: status === 500 ? 'unknown' : 'refused' } });
    expect((await f.db.query('SELECT state,report_outcome FROM agent_commands')).rows).toEqual([{state:'complete',report_outcome:'failed'}]);
    expect((await f.db.query('SELECT status FROM agent_turns')).rows).toEqual([{status:'failed'}]);
    expect((await f.db.query('SELECT text FROM messages')).rows).toEqual([{text:'@synthetic_model_agent failed · Model request did not complete'}]);
    if (status === 500) expect(Number((await counters()).usage[0]?.tokens)).toBeGreaterThan(0);
    else expect(Number((await counters()).usage[0]?.tokens)).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000); vi.useRealTimers(); expect(calls).toHaveLength(1);
  });

  it.each([false,true])('uses the actual fetch transport once without timer redispatch (lost response: %s)', async drop => {
    let requests = 0; const forwarded: { url: string | undefined; headers: IncomingHttpHeaders; body: string }[] = [];
    const upstream = createServer((request, response) => {
      let body = ''; request.on('data', chunk => { body += String(chunk); }); request.on('end', () => {
        requests++; forwarded.push({ url: request.url, headers: request.headers, body });
        if (drop) { response.destroy(); return; }
        response.writeHead(402, { 'content-type': 'application/json', 'retry-after': '1' });
        response.end(JSON.stringify({ error: { metadata: { reason: 'in_flight_budget_exhausted' } } }));
      });
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    options.fetchImpl = undefined; options.upstreamBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    try {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const result = await call(); expect(await result.json()).toMatchObject({ receipt: { state: drop ? 'unknown' : 'refused' } }); expect(requests).toBe(1);
      expect(forwarded[0]?.url).toBe('/v1/chat/completions'); expect(forwarded[0]?.headers.authorization).toBe('Bearer SYNTHETIC_SERVER_PROVIDER_KEY');
      expect(forwarded[0]?.headers['x-beeline-model-request']).toBeUndefined(); expect(forwarded[0]?.body).not.toContain(f.token);
      expect(Number((await counters()).usage[0]?.tokens)).toBeGreaterThanOrEqual(0);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000); vi.useRealTimers(); expect(requests).toBe(1);
      const replay = await call(input, TWO); expect(replay.status).toBe(401);await replay.text();expect(requests).toBe(1);
    } finally { vi.useRealTimers(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); }
  });

  it('keeps a partial stream UNKNOWN with the original reservation even when usage arrives before the lost terminal delimiter', async () => {
    const source = 'a1'.repeat(32);
    await f.db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$3,'member'),($1,$2,$3,'member')`, [MODEL_WORKSPACE, MODEL_ROOM, MODEL_OWNER]);
    await f.db.query("UPDATE identities SET push_level='attention' WHERE id=$1", [MODEL_OWNER]);
    await f.db.query(`INSERT INTO push_devices(token,identity_id,platform,environment,registered_at)
      VALUES('requester-device',$1,'android','physical',now()-interval '1 minute')`, [MODEL_OWNER]);
    await f.db.query(`INSERT INTO push_delivery_floors(id,started_at)
      VALUES('message-delivery',now()-interval '1 minute')`);
    await f.db.query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@synthetic_model_agent please answer')`,
      [source, MODEL_ROOM, MODEL_OWNER]);
    await f.db.query('UPDATE agent_commands SET source_message_id=$1 WHERE id=$2', [source, MODEL_CLAIM.commandId]);
    let next = 0; const encoder = new TextEncoder();
    reply = () => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (!next++) controller.enqueue(encoder.encode('data: {"id":"gen-123-safe","choices":[{"delta":{"content":"SYNTHETIC_PRIVATE_ANSWER"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"cost":0.00001}}\n\n'));
      else controller.error(new Error('synthetic partial stream loss'));
    } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
    const wire = { ...input, stream: true };
    await call(wire).then(response => response.text()).catch(() => {});
    await vi.waitFor(async () => {
      expect((await f.db.query(`SELECT message.reply_to_message_id, message.text, outbox.device_token
        FROM messages message LEFT JOIN push_outbox outbox ON outbox.message_id=message.id
        WHERE message.durable_fact='failure'`)).rows).toEqual([{
        reply_to_message_id: source,
        text: '@synthetic_model_agent failed · Model request did not complete',
        device_token: 'requester-device',
      }]);
    });
    expect((await f.db.query('SELECT state,evidence FROM owned_model_attempts')).rows).toEqual([
      { state: 'unknown', evidence: null },
    ]);
    expect(Number((await counters()).usage[0]?.tokens)).toBeGreaterThan(5);
    expect((await f.db.query(`SELECT kind FROM free_agent_events WHERE kind='model_usage'`)).rowCount).toBe(0);
    const before = await counters(); const replay = await call(wire); expect(replay.status).toBe(401);await replay.text();
    expect(await counters()).toEqual(before); expect(calls).toHaveLength(1);
    expect(modelWarnings).toEqual([['[free-agent-model] incomplete response', {
      commandId: MODEL_CLAIM.commandId, modelRequestId: ONE,
      upstreamHeadersSeen: true, upstreamDataSeen: true, msSinceLastDataFrame: expect.any(Number),
      closedSide: 'upstream', category: 'upstream-read', upstreamGenerationId: 'gen-123-safe',
    }]]);
  });

  it('keeps the conservative reservation when a complete answer has no valid usage', async () => {
    reply = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'synthetic answer without billing evidence' } }] });
    await call().then(response=>response.text()).catch(()=>{});
    expect((await f.db.query('SELECT state,evidence FROM owned_model_attempts')).rows).toEqual([{ state: 'unknown', evidence: null }]);
    expect(Number((await counters()).usage[0]?.tokens)).toBeGreaterThan(0);
    expect((await f.db.query(`SELECT kind FROM free_agent_events WHERE kind='model_usage'`)).rowCount).toBe(0);
    expect(modelWarnings).toEqual([['[free-agent-model] incomplete response', expect.objectContaining({
      category: 'missing-usage', upstreamHeadersSeen: true, upstreamDataSeen: true, closedSide: null,
    })]]);
  });

  it('records a downstream close once when the requester disconnects during the upstream read', async () => {
    const abort = new AbortController();
    reply = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"synthetic"}}]}\n\n'));
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
    const response = await call({ ...input, stream: true }, ONE, undefined, abort.signal);
    const reader = response.body!.getReader();
    try {
      const decoder = new TextDecoder();
      let received = '';
      while (!received.includes('synthetic')) {
        const next = await reader.read();
        expect(next.done).toBe(false);
        received += decoder.decode(next.value);
      }
      abort.abort();
      await vi.waitFor(() => expect(modelWarnings).toEqual([['[free-agent-model] incomplete response', {
        commandId: MODEL_CLAIM.commandId, modelRequestId: ONE,
        upstreamHeadersSeen: true, upstreamDataSeen: true, msSinceLastDataFrame: expect.any(Number),
        closedSide: 'downstream', category: 'downstream-close',
      }]]));
      expect((await f.db.query('SELECT state,evidence FROM owned_model_attempts')).rows)
        .toEqual([{ state: 'unknown', evidence: null }]);
      expect(calls).toHaveLength(1);
    } finally {
      abort.abort();
      reader.releaseLock();
    }
  });

  it('flushes hosted SSE headers and relays provider keepalives without leaking comment text', async () => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    reply = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { upstream = controller; },
    }), { headers: { 'content-type': 'text/event-stream' } });
    const response = await call({ ...input, stream: true });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    try {
      expect(response.status).toBe(200);
      expect(decoder.decode((await reader.read()).value)).toBe(': beeline keepalive\n\n');
      upstream.enqueue(new TextEncoder().encode(': PRIVATE_PROVIDER_PROCESSING\r\n\r\n'));
      expect(decoder.decode((await reader.read()).value)).toBe(': beeline keepalive\n\n');
      expect(calls).toHaveLength(1);
      upstream.enqueue(new TextEncoder().encode(
        'data: {"choices":[{"delta":{"content":"Answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
      ));
      upstream.close();
      let tail = '';
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        tail += decoder.decode(next.value);
      }
      expect(tail).toContain('Answer');
      expect(tail).toContain('data: [DONE]');
      expect(modelWarnings).toEqual([]);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  it.each([true, false])('reissues one broken empty upstream response and preserves the running turn when recovered=%s', async recovered => {
    const finishSecond = deferred<void>();
    const brokenStream = (attempt: number) => {
      let pulls = 0;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (pulls++ === 0) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n'));
          } else {
            if (attempt === 2) await finishSecond.promise;
            controller.error(new Error('synthetic interrupted body'));
          }
        },
      }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
    };
    reply = () => recovered && calls.length === 2
      ? new Response('data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
      : brokenStream(calls.length);
    const response = await call({ ...input, stream: true });
    finishSecond.resolve();
    expect(response.status).toBe(200);
    if (recovered) {
      const text = await response.text();
      expect(text).toContain('Recovered');
      expect(text).toContain(ONE);
      expect(text).toContain('data: [DONE]');
    } else {
      await expect(response.text()).rejects.toThrow();
      await vi.waitFor(async () => {
        expect((await f.db.query("SELECT id FROM messages WHERE durable_fact='failure'")).rows).toHaveLength(1);
      });
    }
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toBe(calls[0]!.body);
    const attempts = (await f.db.query('SELECT model_request_id,state,evidence FROM owned_model_attempts ORDER BY created_at')).rows;
    expect(attempts).toEqual([
      { model_request_id: ONE, state: 'unknown', evidence: null },
      { model_request_id: expect.not.stringMatching(ONE), state: recovered ? 'succeeded' : 'unknown',
        evidence: recovered ? expect.objectContaining({ tokens: 5 }) : null },
    ]);
    expect(modelWarnings).toHaveLength(recovered ? 1 : 2);
    expect((await f.db.query('SELECT status FROM agent_turns')).rows).toEqual([{ status: recovered ? 'working' : 'failed' }]);
    if (recovered) {
      expect((await f.db.query("SELECT id FROM messages WHERE durable_fact='failure'")).rows).toEqual([]);
      expect((await f.db.query("SELECT kind FROM free_agent_events WHERE kind='model_usage'")).rows).toHaveLength(1);
      const replay = await call({ ...input, stream: true });
      expect(replay.status).toBe(409);
      expect(await replay.json()).toMatchObject({ receipt: { requestId: ONE, state: 'unknown' } });
      expect(calls).toHaveLength(2);
      expect((await f.db.query('SELECT status FROM agent_turns')).rows).toEqual([{ status: 'working' }]);
    }
  });

  it('withholds SDK terminal evidence until the actual settlement transaction commits and strips every upstream ID', async () => {
    const entered=deferred<void>(), release=deferred<void>();
    options.database={query:(sql,args)=>f.db.query(sql,args),transaction:work=>f.db.transaction(tx=>work({
      transaction:nested=>tx.transaction(nested),query:async(sql,args)=>{
        const result=await tx.query(sql,args);
        if(sql.includes('UPDATE owned_model_attempts SET')){entered.resolve();await release.promise;}
        return result;
      },
    }))};
    reply=()=>new Response('data: {"id":"forged-first","choices":[{"delta":{"content":"synthetic"},"finish_reason":null}]}\n\n'+
      'data: {"id":"forged-last","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3,"cost":0.00002}}\n\n'+
      'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    const response=await call({...input,stream:true}),reader=response.body!.getReader();
    try{
      const decoder = new TextDecoder();
      let before = '';
      while (!before.includes('synthetic')) {
        const next = await reader.read();
        expect(next.done).toBe(false);
        before += decoder.decode(next.value);
      }
      await entered.promise;
      expect(before).not.toContain('forged');expect(before).not.toContain(ONE);expect(before).not.toContain('[DONE]');
      release.resolve();let tail='';for(;;){const next=await reader.read();if(next.done)break;tail+=new TextDecoder().decode(next.value);}
      const frames=tail.split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)));
      expect(frames.find(frame=>frame.id)?.id).toBe(ONE);
      expect(tail).toContain('[DONE]');
      expect(modelWarnings).toEqual([]);
    }finally{release.resolve();reader.releaseLock();}
  });

  it.each(['missing-delimiter', 'settlement', 'provider-error-frame'])('emits no terminal receipt for %s even after a provider finish',async mode=>{
    if(mode==='settlement')options.database={query:(sql,args)=>f.db.query(sql,args),transaction:work=>f.db.transaction(tx=>work({
      transaction:nested=>tx.transaction(nested),query:(sql,args)=>sql.includes('UPDATE owned_model_attempts SET')?
        Promise.reject(new Error('synthetic settlement rollback')):tx.query(sql,args),
    }))};
    const ending = {
      'missing-delimiter': '',
      settlement: 'data: [DONE]\n\n',
      'provider-error-frame': 'data: {"error":{"message":"SYNTHETIC_PRIVATE_ERROR"}}\n\n',
    }[mode];
    reply = () => {
      const frames = [
        'data: {"id":"untrusted-id","choices":[{"delta":{"content":"synthetic"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3,"cost":0.00002}}\n\n',
        ...(ending ? [ending] : []),
      ];
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          const frame = frames.shift();
          if (frame === undefined) controller.close();
          else controller.enqueue(new TextEncoder().encode(frame));
        },
      }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
    };
    let observed='';await call({...input,stream:true}).then(async response=>{const reader=response.body!.getReader();
      try{for(;;){const next=await reader.read();if(next.done)break;observed+=new TextDecoder().decode(next.value);}}finally{reader.releaseLock();}
    }).catch(()=>{});
    expect(observed).not.toContain(ONE);expect(observed).not.toContain('[DONE]');expect(observed).not.toContain('untrusted-id');
    expect((await f.db.query('SELECT state,evidence FROM owned_model_attempts')).rows).toEqual([{state:'unknown',evidence:null}]);
    expect(calls).toHaveLength(1);
    expect(modelWarnings).toEqual([['[free-agent-model] incomplete response', {
      commandId: MODEL_CLAIM.commandId, modelRequestId: ONE,
      upstreamHeadersSeen: true, upstreamDataSeen: true, msSinceLastDataFrame: expect.any(Number),
      closedSide: mode === 'missing-delimiter' ? 'upstream' : null, category: mode,
    }]]);
  });

  it('settles a large provider event without a 256 KiB refusal or losing terminal receipt evidence',async()=>{
    const content='large provider output '.repeat(30_000);
    reply=()=>new Response('data: '+JSON.stringify({id:'untrusted-provider',choices:[{index:0,delta:{content},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:3,cost:0.00002}})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    const response=await call({...input,stream:true}),text=await response.text();
    expect(response.status).toBe(200);expect(text).toContain(content);expect(text).not.toContain('untrusted-provider');expect(text).toContain(ONE);expect(text).toContain('[DONE]');
    expect((await f.db.query('SELECT state FROM owned_model_attempts')).rows).toEqual([{state:'succeeded'}]);expect(calls).toHaveLength(1);
  });
  it('allows image input by default without extra model metadata admission', async () => {
    options.config = {...options.config,dailyTokenCap:1_000_000,firstDayTokenCap:1_000_000};
    const image = await call({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://synthetic.invalid/image.png' } }] }] });
    expect(image.status).toBe(200); await image.text(); expect(calls).toHaveLength(1);
    expect(freeAgentModelTakesImages).not.toHaveBeenCalled(); expect((await counters()).usage).toHaveLength(1);
  });

  const MiB = 1024 * 1024;
  const png = (bytes: number) => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.alloc(bytes, bytes % 251).toString('base64') } });
  const remote = (i: number) => ({ type: 'image_url', image_url: { url: `https://example.com/photo-${i}.jpg` } });
  const heic = { type: 'image_url', image_url: { url: 'data:image/heic;base64,' + Buffer.alloc(300).toString('base64') } };
  const history = (parts: unknown[]) => ({ messages: [
    { role: 'user', content: [{ type: 'text', text: 'earlier photo' }, ...parts] },
    { role: 'assistant', content: 'seen' }, { role: 'user', content: 'and now?' }] });
  it.each([
    ['a HEIC photo', [heic], 'image/heic is not supported', []],
    ['a HEIC photo with a JSON-escaped slash', [heic], 'image/heic is not supported', [], true],
    ['a 4.5 MiB PNG', [png(4.5 * MiB)], 'larger than 4 MiB', []],
    ['two 4.5 MiB PNGs past the 8 MiB transport limit', [png(4.5 * MiB), png(4.5 * MiB)], 'larger than 4 MiB', []],
    ['a PNG of exactly 4 MiB', [png(4 * MiB)], 'left out', [0]],
    ['2, 3 and 2 MiB PNGs', [png(2 * MiB), png(3 * MiB), png(2 * MiB)], 'only the newest 8 images', [0, 2]],
    ['nine small PNGs', Array.from({ length: 9 }, (_, i) => png(100 + i)), 'only the newest 8 images', [1, 2, 3, 4, 5, 6, 7, 8]],
    ['nine https images', Array.from({ length: 9 }, (_, i) => remote(i)), 'only the newest 8 images', [1, 2, 3, 4, 5, 6, 7, 8]],
    ['an image with a 100,000-character media type', [{ type: 'image_url', image_url: { url: `data:image/${'x'.repeat(100_000)};base64,AAAA` } }], 'its format is not supported', []],
  ])('forwards a history holding %s with a placeholder instead of failing every later turn', async (_name, parts, reason, kept, escaped = false) => {
    options.config = {...options.config,dailyTokenCap:5_000_000,firstDayTokenCap:5_000_000};
    const body = JSON.stringify(history(parts));
    const response = await call(escaped ? body.replaceAll('image/', 'image\\/') : body);
    expect(response.status).toBe(200); await response.text(); expect(calls).toHaveLength(1);
    const sent = JSON.parse(calls[0]!.body) as { messages: { content: unknown }[] };
    const content = sent.messages[0]!.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(content.filter(part => part.type === 'text' && part.text?.includes(reason))).toHaveLength(parts.length - kept.length);
    expect(Math.max(...content.map(part => part.text?.length ?? 0))).toBeLessThan(120);
    expect(content.filter(part => part.type === 'image_url').map(part => part.image_url!.url))
      .toEqual(kept.map(i => (parts[i] as { image_url: { url: string } }).image_url.url));
  });

  it('forwards ordinary text that carries unrelated image_url metadata', async () => {
    const part = { type: 'text', text: 'hi', image_url: { url: { toString: 1 } } };
    const response = await call(history([part]));
    expect(response.status).toBe(200); await response.text(); expect(calls).toHaveLength(1);
    expect((JSON.parse(calls[0]!.body) as { messages: { content: unknown[] }[] }).messages[0]!.content[1]).toEqual(part);
  });

  it.each([
    ['not json', 'malformed JSON'],
    [JSON.stringify(history([heic])).replace('image/heic', 'image/he"ic'), 'malformed JSON'],
    [JSON.stringify({ messages: 'hi' }), 'messages required'],
    [JSON.stringify(history([remote(0)])).replace('https://example.com', 'http://example.com'), 'invalid image URL'],
    [JSON.stringify(history([{ type: 'image_url', image_url: { url: 'beeline-omitted:it is larger than 4 MiB' } }])), 'invalid image URL'],
    [JSON.stringify(history([{ type: 'image_url', image_url: { url: 'data:image/heic;base64,abc' } }])), 'invalid image data URI'],
    [JSON.stringify(history([{ ...png(10), extra: true }])), 'invalid image part'],
    [JSON.stringify(history([{ type: 'text', text: 'data:image/png;base64,' + 'A'.repeat(64) }])), 'free agent model requests do not support inline binary data'],
    [JSON.stringify(history([{ type: 'text', text: 'a'.repeat(9 * MiB) }])), 'model request too large'],
    [JSON.stringify(history([{ type: 'text', text: 'a'.repeat(9 * MiB), image_url: { url: 'data:image/png;base64,AAAA' } }])), 'model request too large'],
    [JSON.stringify(history([{ type: 'image_url', image_url: { url: `https://example.com/${'a'.repeat(9 * MiB)}.jpg` } }])), 'model request too large'],
    [JSON.stringify(history([png(4.5 * MiB), png(4.5 * MiB), png(4.5 * MiB), png(4.5 * MiB), png(4.5 * MiB), png(4.5 * MiB)])), 'model request too large'],
  ])('refuses a malformed or oversized request with its specific reason', async (raw, reason) => {
    const response = await call(raw);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { message: `Invalid owned model request: ${reason}` } });
    expect(calls).toHaveLength(0);
    expect((await f.db.query('SELECT text FROM messages')).rows).toEqual([{ text: `@synthetic_model_agent failed · Invalid owned model request: ${reason}` }]);
  });

  it('rolls actual token/budget/rate reservation back when the attempt insert cannot commit', async () => {
    const reporting=await import('./sentry.js');
    const report=vi.spyOn(reporting,'captureServerError').mockImplementation(()=>{});
    const failure=new Error('synthetic attempt insert failure');
    const wrap = (tx: SqlDatabase): SqlDatabase => ({ transaction: work => tx.transaction(inner => work(wrap(inner))), query: (sql, values) => {
      if (sql.includes('INSERT INTO owned_model_attempts(')) return Promise.reject(failure);
      return tx.query(sql, values);
    } });
    options.database = { query: (sql, values) => f.db.query(sql, values), transaction: work => f.db.transaction(tx => work(wrap(tx))) };
    const response = await call(); expect(response.status).toBe(503); await response.text(); expect(calls).toHaveLength(0);
    expect((await f.db.query('SELECT state,report_outcome FROM agent_commands')).rows).toEqual([{state:'complete',report_outcome:'failed'}]);
    expect((await f.db.query('SELECT status FROM agent_turns')).rows).toEqual([{status:'failed'}]);
    expect((await f.db.query('SELECT text FROM messages')).rows).toEqual([{text:'@synthetic_model_agent failed · Model request admission is uncertain'}]);
    expect(await counters()).toEqual({ usage: [], budget: [], rate: [] });
    expect((await f.db.query('SELECT * FROM owned_model_attempts')).rowCount).toBe(0);
    expect(report).toHaveBeenCalledWith(failure,{operation:'free-agent-model-admission'});
    report.mockRestore();
  });

  it('stops on the first chunk after agent retirement', async () => {
    reply = () => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await f.db.query('UPDATE free_agents SET removed_at=clock_timestamp()');
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"EXPIRED_PRIVATE_CHUNK"}}]}\n\n'));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
    let received = '';
    try { const response = await call({ ...input, stream: true }); received = await response.text(); } catch {}
    expect(received).not.toContain('EXPIRED_PRIVATE_CHUNK');
    expect(calls).toHaveLength(1);
    expect((await f.db.query('SELECT state FROM owned_model_attempts WHERE model_request_id=$1', [ONE])).rows[0]).toEqual({ state: 'unknown' });
    expect(modelWarnings).toEqual([['[free-agent-model] incomplete response', expect.objectContaining({
      category: 'lost-authority', upstreamHeadersSeen: true, closedSide: null,
    })]]);
  });

  it('refuses malformed tokens before database or model metadata work', async () => {
    const queries: string[] = [], base = options.database;
    options.database = { query: (sql, values) => { queries.push(sql); return base.query(sql, values); }, transaction: work => base.transaction(work) };
    for (const token of ['bfmc_v1.invalid', f.token + '.extra', 'bfm_short']) {
      const invalid = await call(input, ONE, token); expect(invalid.status).toBe(401); await invalid.text();
    }
    expect(queries).toEqual([]); expect(calls).toHaveLength(0); expect(freeAgentModelTakesImages).not.toHaveBeenCalled();
  });

  it('rechecks actual retirement after authentication before quota or provider work', async () => {
    const authenticated = deferred<void>(), release = deferred<void>(); let pause = true;
    options.database = { transaction: work => f.db.transaction(work), query: async (sql, values) => {
      const result = await f.db.query(sql, values);
      if (pause && sql.startsWith('SELECT command.agent_id')) { pause = false; authenticated.resolve(); await release.promise; }
      return result;
    } };
    const pending = call(); await authenticated.promise;
    await f.db.query('UPDATE free_agents SET removed_at=clock_timestamp() WHERE agent_id=$1', [MODEL_AGENT]);
    release.resolve(); const response = await pending; expect(response.status).toBe(403); await response.text();
    expect(calls).toHaveLength(0); expect(await counters()).toEqual({ usage: [], budget: [], rate: [] });
    expect(freeAgentModelTakesImages).not.toHaveBeenCalled();
  });
});
