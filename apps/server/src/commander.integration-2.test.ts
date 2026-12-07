import { DM,HUMAN,ROOM,RUBY,WORKER,WS,authority,claim,commands,cornerImplementerSql,cornerOpenedFromSql,cornerTurnWithPendingChecks,createAgentCommand,duplicateReproduction,expect,insertCornerFacts,it,migrate,open,privateAssignment,quotedTagPosts,randomUUID,readCornerObjective,rootFixture,systemLine,worker,writeCornerObjective,type CommandRow } from './test-support-commander.integration.test-support.js';
import { UNKNOWN_PLACE } from './daemon/place-address.js';



it('Reproduction corner-ancestor-rule: orders reach member agents in siblings, children, ancestors and other chats', async () => {
  const opened = await open();
  const sibling = await rootFixture.daemon.execute('createCorner', { ...authority(rootFixture.order), targetRoomId: ROOM,
    idempotencyKey: 'sibling', name: 'Sibling', objective: 'Build a sibling widget', implementer: 'worker',
    brief: { spec: 'Sibling widget', repositoryWork: false, approval: { sourceMessageId: rootFixture.order.sourceMessageId } },
  }, RUBY);
  const turn = await worker(opened.cornerId);
  const child = await rootFixture.daemon.execute('createCorner', { ...authority(turn), targetRoomId: ROOM,
    idempotencyKey: 'delegated-child', name: 'Child', objective: 'Build a child widget', implementer: 'ruby',
    brief: { spec: 'Child widget', repositoryWork: false, approval: { sourceMessageId: turn.sourceMessageId } },
  }, WORKER);
  const otherRoom = randomUUID(), otherCorner = randomUUID();
  await rootFixture.db.query(`INSERT INTO rooms(id,workspace_id,name,created_by) VALUES($1,$2,'Other Room',$3)`, [otherRoom, WS, HUMAN]);
  await rootFixture.db.query(`INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,$3,'Other corner',$4)`,
    [otherCorner, WS, otherRoom, HUMAN]);
  await rootFixture.db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`,
    [WS, otherRoom, WORKER]);
  await rootFixture.db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
    VALUES($1,$2,$4,'member'),($1,$3,$5,'member')`, [WS, otherRoom, DM, RUBY, WORKER]);
  await insertCornerFacts(rootFixture.db, { cornerId: otherCorner, ownerAgentId: RUBY });
  await rootFixture.daemon.execute('message', { ...authority(turn), type: 'normal', address: `${RUBY}@${sibling.cornerId}`, text: 'Review sibling' }, WORKER);
  await rootFixture.daemon.execute('message',{...authority(turn),type:'normal',address:`${RUBY}@${otherCorner}`,text:'Review other corner'},WORKER);
  for (const place of [otherRoom, DM, ROOM])
    await expect(rootFixture.daemon.execute('message',{...authority(turn),type:'normal',address:`${RUBY}@${place}`,text:'Review elsewhere'},WORKER)).rejects.toThrow('A thread must address a thread agent session');
  for (const address of [RUBY,'ruby','@ruby',randomUUID()])
    await expect(rootFixture.daemon.execute('message',{...authority(turn),type:'normal',address,text:'Invalid address'},WORKER)).rejects.toThrow('Address an agent session');
  expect((await rootFixture.daemon.execute('getCornerRestoreState', { cornerId: child.cornerId }, WORKER)).openedFromCornerId)
    .toBe(opened.cornerId);
  expect((await rootFixture.daemon.execute('getCornerRestoreState', { cornerId: sibling.cornerId }, WORKER)).openedFromCornerId)
    .toBeUndefined();
  for (const address of [child.cornerId, opened.cornerId]) {
    await rootFixture.daemon.execute('message', { ...authority(turn), type: 'normal', address: `${RUBY}@${address}`, text: 'Review this widget' }, WORKER);
    expect((await rootFixture.db.query(`SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='message'`, [address])).rowCount).toBe(1);
  }
  const childTurn = (await commands(child.cornerId, RUBY)).find(c => c.reason === 'message')!;
  await claim(childTurn);
  const grandchild = await rootFixture.daemon.execute('createCorner', { ...authority(childTurn), targetRoomId: ROOM,
    idempotencyKey: 'grandchild', name: 'Grandchild', objective: 'Build the grandchild widget', implementer: 'worker',
    brief: { spec: 'Grandchild widget', repositoryWork: false, approval: { sourceMessageId: childTurn.sourceMessageId } },
  }, RUBY);
  await rootFixture.daemon.execute('message', { ...authority(turn), type: 'normal', address: `${RUBY}@${grandchild.cornerId}`, text: 'Coordinate this widget' }, WORKER);
  await rootFixture.daemon.execute('message', { ...authority(childTurn), type:'normal',address:`${WORKER}@${grandchild.cornerId}`, text: 'Work in the grandchild' }, RUBY);
  for (const address of [opened.cornerId]) {
    await rootFixture.daemon.execute('message', { ...authority(childTurn), type:'normal',address:`${WORKER}@${address}`, text: 'Order ancestor' }, RUBY);
  }
  const grandchildTurn = (await commands(grandchild.cornerId, WORKER))[0]!;
  await claim(grandchildTurn);
  for (const address of [child.cornerId, opened.cornerId]) {
    await rootFixture.daemon.execute('message', { ...authority(grandchildTurn), type:'normal',address:`${RUBY}@${address}`, text: 'Order ancestor' }, WORKER);
  }
  for (const cornerId of [child.cornerId, opened.cornerId]) {
    await expect(rootFixture.daemon.execute('reviseCornerBrief', { ...authority(grandchildTurn), cornerId, expectedRevision: 1,
      brief: { spec: 'Ancestor work', change: 'Attempt', approval: { sourceMessageId: turn.sourceMessageId } } }, WORKER))
      .rejects.toThrow("Threads can't order their parent chat. Report to your commander instead.");
  }
  console.log('[corner-ancestor-rule] sibling/self/child/parent Room orders delivered; all member chat addresses delivered; identity addresses and nonmembers refused');
  await rootFixture.daemon.execute('reviseCornerBrief', { ...authority(turn), cornerId: grandchild.cornerId, expectedRevision: 1,
    brief: { spec: 'Clarified grandchild widget', change: 'Clarify', repositoryWork: false,
      approval: { sourceMessageId: grandchildTurn.sourceMessageId } } }, WORKER);
  await rootFixture.daemon.execute('archiveCorner', { ...authority(turn), cornerId: grandchild.cornerId }, WORKER);
  // Closing is cleanup rather than an order: even the ended grandchild turn
  // can close an ancestor through the same current parent Room membership.
  await rootFixture.daemon.execute('archiveCorner', { ...authority(grandchildTurn), cornerId: opened.cornerId }, WORKER);
  expect((await rootFixture.db.query(`SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [opened.cornerId])).rows[0])
    .toEqual({ archived: true });

});

it('issues-triage can order and revise fix threads but cannot open in an inaccessible DM', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  await rootFixture.db.query(`UPDATE rooms SET name='issues-triage' WHERE id=$1`, [opened.cornerId]);
  const child = await rootFixture.daemon.execute('createCorner', { ...authority(turn), targetRoomId: ROOM,
    idempotencyKey: 'triage-fix', name: 'Fix', objective: 'Fix the assigned widget', implementer: 'ruby',
    brief: { spec: 'Fix the widget', repositoryWork: false, approval: { sourceMessageId: turn.sourceMessageId } },
  }, WORKER);
  await rootFixture.daemon.execute('message', { ...authority(turn), type:'normal',address:`${RUBY}@${child.cornerId}`, text: 'Fix the widget' }, WORKER);
  const revised = await rootFixture.daemon.execute('reviseCornerBrief', { ...authority(turn), cornerId: child.cornerId,
    expectedRevision: 1, brief: { spec: 'Fix the widget with clarified criteria', repositoryWork: false,
      change: 'Clarify criteria' } }, WORKER);
  expect(revised.revision).toBe(2);
  await rootFixture.daemon.execute('archiveCorner', { ...authority(turn), cornerId: child.cornerId }, WORKER);
  expect((await rootFixture.db.query(`SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [child.cornerId])).rows[0]).toEqual({ archived: true });
  await expect(rootFixture.daemon.execute('createCorner', { ...authority(turn), targetRoomId: DM,
    idempotencyKey: 'escape', name: 'Escape', objective: 'Recruit outside the Room',
    brief: { spec: 'Escape', approval: { sourceMessageId: turn.sourceMessageId } } }, WORKER))
    .rejects.toThrow('daemon chat access denied');
});

it('corner message wakes an instance in the same corner while a tag stays quiet', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  const tag = await rootFixture.daemon.postCornerMessage({ ...authority(turn), cornerId:opened.cornerId, text: '@ruby review this here' }, WORKER);
  expect(tag.woken).toEqual([]);
  expect(await commands(opened.cornerId, RUBY)).toEqual([]);
  await rootFixture.daemon.execute('message', { ...authority(turn), type:'normal', address:`${RUBY}@${opened.cornerId}`, text:'review this here' }, WORKER);
  expect((await commands(opened.cornerId, RUBY)).map(item=>item.reason)).toEqual(['message']);
  expect((await commands(ROOM, RUBY))).toEqual([]);
});


it('corner revisions and closes accept self and sibling corners', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  const sibling = await rootFixture.daemon.execute('createCorner', { ...authority(rootFixture.order), targetRoomId: ROOM,
    idempotencyKey: 'legacy', name: 'Legacy', objective: 'Build a legacy widget', implementer: 'worker',
    brief: { spec: 'Legacy widget', repositoryWork: false, approval: { sourceMessageId: rootFixture.order.sourceMessageId } },
  }, RUBY);
  for (const cornerId of [opened.cornerId, sibling.cornerId]) {
    const brief = (await rootFixture.daemon.execute('getCornerRestoreState', { cornerId }, WORKER)).brief!;
    await rootFixture.daemon.execute('reviseCornerBrief', { ...authority(turn), cornerId, expectedRevision: 1,
      brief: { spec: 'Clarified work', change: 'Clarify', repositoryWork: false, approval: { sourceMessageId: brief.approval!.sourceMessageId } } }, WORKER);
  }
  for (const cornerId of [sibling.cornerId, opened.cornerId]) {
    await rootFixture.daemon.execute('archiveCorner', { ...authority(turn), cornerId }, WORKER);
    expect((await rootFixture.db.query(`SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [cornerId])).rows[0]).toEqual({ archived: true });
  }
});


it('migration leaves legacy opening provenance empty and preserves new provenance', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  const child = await rootFixture.daemon.execute('createCorner', { ...authority(turn), targetRoomId: ROOM,
    idempotencyKey: 'migration-child', name: 'Child', objective: 'Build a child widget',
    brief: { spec: 'Child widget', repositoryWork: false, approval: { sourceMessageId: turn.sourceMessageId } },
  }, WORKER);
  await migrate(rootFixture.db);
  expect((await rootFixture.db.query(`SELECT ${cornerOpenedFromSql('corner_id')} opened_from_corner_id FROM corner_facts WHERE corner_id=$1`, [opened.cornerId])).rows[0])
    .toEqual({ opened_from_corner_id: null });
  expect((await rootFixture.db.query(`SELECT ${cornerOpenedFromSql('corner_id')} opened_from_corner_id FROM corner_facts WHERE corner_id=$1`, [child.cornerId])).rows[0])
    .toEqual({ opened_from_corner_id: opened.cornerId });
});


it.each(['primary reviewer', 'commander'])('Reproduction reviewer-handback-2471: %s can order its corner worker during an ordinary assignment', async (role) => {
  const opened = await open();
  if (role !== 'commander') {
    await rootFixture.db.query(`UPDATE rooms SET created_by=$2 WHERE id=$1`, [opened.cornerId, WORKER]);
    await rootFixture.db.query(`UPDATE agent_commands SET private_payload=jsonb_set(private_payload,'{authorId}',to_jsonb($2::text)) WHERE room_id=$1`, [opened.cornerId, WORKER]);
    await rootFixture.db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [ROOM, RUBY]);
  }
  const queued = await createAgentCommand(rootFixture.db, { roomId: opened.cornerId, agentId: RUBY,
    sourceMessageId: null, reason: 'order',
    privatePayload: { text: 'Coordinate the widget repair', authorId: HUMAN, fromRoomId: ROOM, kind: 'order' } });
  const turn = (await commands(opened.cornerId, RUBY)).find(c => c.id === queued!.id)!;
  await claim(turn);
  await rootFixture.daemon.execute('message', { ...authority(turn), type: 'normal', address: `${WORKER}@${opened.cornerId}`, text: 'Repair the widget' }, RUBY);
  expect((await commands(opened.cornerId, WORKER)).find(c => c.reason === 'message'))
    .toMatchObject({ private: true, source: { authorId: RUBY, body: 'Repair the widget' } });
  console.log(`[reviewer-handback-2471] ${role} → own corner worker: repair order delivered privately`);
});


it('renames Room opening lines while their other facts stay historical and goals update', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  await rootFixture.db.query(`UPDATE rooms SET about='Legacy version 1.1.17 goal' WHERE id=$1`, [opened.cornerId]);
  await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card)
    VALUES('goal-card',$1,$2,'Opened','daemon-fact',$3::jsonb)`,
    [ROOM, RUBY, JSON.stringify({ type: 'corner-open', cornerId: opened.cornerId, name: 'Widget', objective: 'Build the widget', sourceMessageId: 'source' })]);
  // Model a historical parent record explicitly; new DM opens no longer write it.
  await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card,created_at)
    VALUES('legacy-opening',$1,$2,'Opened','daemon-fact',$3::jsonb,now()-interval '1 minute')`,
    [ROOM,RUBY,JSON.stringify({type:'corner-open',cornerId:opened.cornerId,name:'Widget',objective:'Widget'})]);
  // An opening an older server settled into a completion card, whose opener has
  // since changed label: Room reads still show it as an opening.
  await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card,system_event,created_at)
    VALUES('settled-opening',$1,$2,'old-ruby opened a thread Widget','daemon-fact',$3::jsonb,$4::jsonb,now()-interval '2 minutes')`,
    [ROOM, RUBY, JSON.stringify({ type: 'corner-complete', cornerId: opened.cornerId, name: 'Widget', objective: 'Widget',
      outcome: 'landed', sourceMessageId: 'source' }),
    JSON.stringify({ subject: { kind: 'agent', id: RUBY, name: 'old-ruby' }, verb: 'opened a thread',
      object: { text: 'Widget', id: opened.cornerId } })]);
  // The same settled shape in another Room is a call-site completion line, not
  // an opening there, so a rename leaves it as written.
  await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card,system_event)
    VALUES('off-room-completion',$1,$2,'old-ruby opened a thread Widget','daemon-fact',$3::jsonb,$4::jsonb)`,
    [DM, RUBY, JSON.stringify({ type: 'corner-complete', cornerId: opened.cornerId, name: 'Widget', objective: 'Widget',
      outcome: 'landed', sourceMessageId: 'source' }),
    JSON.stringify({ subject: { kind: 'agent', id: RUBY, name: 'old-ruby' }, verb: 'opened a thread',
      object: { text: 'Widget', id: opened.cornerId } })]);
  const openingIds = [...(await rootFixture.db.query<{ id: string }>(`SELECT id FROM messages WHERE
    card->>'cornerId'=$1 AND card->>'type'='corner-open' ORDER BY id`, [opened.cornerId])).rows.map(row => row.id),
    'settled-opening'];
  expect(openingIds).toEqual(expect.arrayContaining(['goal-card', 'legacy-opening']));
  const others = `SELECT * FROM messages WHERE id<>ALL($1::text[]) ORDER BY id`;
  const stored = (await rootFixture.db.query(others, [openingIds])).rows;
  const openingId = (await rootFixture.db.query<{ id: string }>(`SELECT id FROM messages WHERE room_id=$1
    AND card->>'cornerId'=$2 AND id<>'goal-card' AND card->>'type'='corner-open' LIMIT 1`,
    [ROOM, opened.cornerId])).rows[0]!.id;
  for (const [actor, command, objective] of [
    [WORKER, turn, 'Ship version 1.1.18'], [RUBY, rootFixture.order, 'Ship version 1.1.19'],
  ] as const) {
    const name = actor === WORKER ? 'Current-widget' : 'Next-widget';
    await rootFixture.daemon.execute('renameCorner', { ...authority(command), cornerId: opened.cornerId,
      name, objective }, actor);
    expect(await readCornerObjective(rootFixture.db, opened.cornerId)).toBe(objective);
    expect((await rootFixture.db.query(others, [openingIds])).rows).toEqual(stored);
    // Only the name moves; stored objectives stay and reads show the name.
    const cards = new Map((await rootFixture.db.query<{ id: string; card: Record<string, unknown> }>(
      `SELECT id,card FROM messages WHERE id=ANY($1::text[])`, [openingIds])).rows.map(row => [row.id, row.card]));
    expect(cards.get('goal-card')).toMatchObject({ name, objective: 'Build the widget', sourceMessageId: 'source' });
    expect(cards.get('legacy-opening')).toMatchObject({ name, objective: 'Widget' });
    // The settled opening keeps its stored outcome and opener label.
    expect(cards.get('settled-opening')).toMatchObject({ type: 'corner-complete', outcome: 'landed', name });
    expect((await rootFixture.db.query(`SELECT card,text,system_event FROM messages WHERE id='off-room-completion'`)).rows[0])
      .toMatchObject({ card: { type: 'corner-complete', name: 'Widget' }, text: 'old-ruby opened a thread Widget',
        system_event: { object: { text: 'Widget' } } });
    const settled = (await rootFixture.db.query<{ text: string; system_event: { subject: { name: string } } }>(
      `SELECT text,system_event FROM messages WHERE id='settled-opening'`)).rows[0]!;
    expect(settled.system_event.subject.name).toBe('old-ruby');
    expect(settled.text).toBe(`old-ruby opened a thread ${name}`);
    expect((await rootFixture.phone.readRoom(ROOM, HUMAN))?.messages.find(message => message.id === 'settled-opening')?.daemonFact)
      .toMatchObject({ type: 'corner-open', name });
    const lines = (await rootFixture.db.query<{ text: string; system_event: { object?: { text?: string; id?: string } } }>(
      `SELECT text,system_event FROM messages WHERE id=ANY($1::text[]) AND system_event IS NOT NULL`, [openingIds])).rows;
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.system_event.object).toMatchObject({ text: name, id: opened.cornerId });
      expect(line.text).toContain(name);
    }
    const currentCard = { type: 'corner-open', cornerId: opened.cornerId, name, objective: name };
    for (const page of [
      await rootFixture.phone.readRoom(ROOM, HUMAN),
      await rootFixture.phone.readHistory(ROOM, HUMAN),
      await rootFixture.phone.readHistoryAround(ROOM, HUMAN, 'goal-card'),
      await rootFixture.phone.readHistoryAfter(ROOM, HUMAN, openingId),
    ]) expect(page?.messages.find(message => message.id === 'goal-card')?.daemonFact).toMatchObject(currentCard);
    const live = await rootFixture.phone.readLiveDelta(ROOM, HUMAN, { type: 'message', messageId: 'goal-card' });
    expect(live?.type === 'message-delta' ? live.message.daemonFact : undefined).toMatchObject(currentCard);
    expect((await rootFixture.phone.readRoom(opened.cornerId, HUMAN))?.room.about).toBe(objective);
    expect((await rootFixture.phone.readCorners(ROOM, HUMAN))?.corners)
      .toContainEqual(expect.objectContaining({ corner: expect.objectContaining({ id: opened.cornerId, about: objective }) }));
    expect((await rootFixture.daemon.execute('getCornerRestoreState', { cornerId: opened.cornerId }, actor)).objective)
      .toBe(objective);
    expect((await rootFixture.daemon.execute('listRoomCorners', { roomId: ROOM }, actor)).corners)
      .toContainEqual(expect.objectContaining({ cornerId: opened.cornerId, objective }));
    expect((await rootFixture.db.query(others, [openingIds])).rows).toEqual(stored);
  }
});


it('records background completion in its original invocation without a bookkeeping turn', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  await rootFixture.db.query(`UPDATE agent_commands SET state='complete',completed_at=now() WHERE id=$1`, [turn.id]);
  const completion = { ...authority(turn), toolCallId: 'build-1', title: 'npm test', status: 'completed' as const };
  await rootFixture.daemon.execute('postBackgroundToolCompletion', completion, WORKER);
  await rootFixture.daemon.execute('postBackgroundToolCompletion', completion, WORKER);
  const wakes = (await commands(opened.cornerId, WORKER)).filter(c => c.reason === 'corner_background_tool');
  expect(wakes).toEqual([]);
  expect((await rootFixture.db.query('SELECT state FROM agent_commands WHERE id=$1',[turn.id])).rows[0]?.state).toBe('complete');
  await rootFixture.daemon.execute('postBackgroundToolCompletion', { ...completion }, WORKER);
  await expect(rootFixture.daemon.execute('postBackgroundToolCompletion', completion, RUBY)).rejects.toThrow();
  await rootFixture.db.query(`UPDATE agent_commands SET state='cancelled' WHERE id=$1`, [turn.id]);
  await expect(rootFixture.daemon.execute('postBackgroundToolCompletion', { ...completion, toolCallId: 'other' }, WORKER))
    .rejects.toThrow('command turn cancelled');
});


it('makes owner-approved Always command, host, and path grants available in a subsequent corner turn without leaking once or secret grants', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  const target = 'env XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus systemctl --user';
  await rootFixture.db.query(`INSERT INTO agent_grants(id,agent_id,workspace_id,room_id,kind,target,reason,requested_by,status,decided_by)
    VALUES('10000000-0000-4000-8000-000000000099',$1,$2,$3,'command',$4,'Manage user service',$5,'approved',$6),
          ('10000000-0000-4000-8000-000000000100',$1,$2,$3,'host','firstmate@100.126.74.60','Inspect box',$5,'approved',$6),
          ('10000000-0000-4000-8000-000000000101',$1,$2,$3,'path','/host/shared','Write shared cache',$5,'approved',$6),
          ('10000000-0000-4000-8000-000000000102',$1,$2,$3,'host','once@100.126.74.60','One-shot ssh',$5,'once',$6),
          ('10000000-0000-4000-8000-000000000103',$1,$2,$3,'secret','DEPLOY_TOKEN','Deploy',$5,'approved',$6)`,
    [WORKER, WS, ROOM, target, RUBY, HUMAN]);
  const grants = (await rootFixture.daemon.execute('listTurnAgentGrants', authority(turn), WORKER)).grants;
  expect(grants).toContainEqual(expect.objectContaining({ target }));
  expect(grants).toContainEqual(expect.objectContaining({ kind: 'host', target: 'firstmate@100.126.74.60' }));
  expect(grants).toContainEqual(expect.objectContaining({ kind: 'path', target: '/host/shared' }));
  expect(grants.map(g => g.target)).not.toContain('once@100.126.74.60');
  expect(grants.map(g => g.target)).not.toContain('DEPLOY_TOKEN');
});


it('does not resolve an opening card against a corner belonging to another parent Room', async () => {
  const opened = await open();
  // A resident call-site marker must not resolve another Room's private goal.
  await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card)
    VALUES('resident-opening',$1,$2,'Opened','daemon-fact',$3::jsonb)`,
    [ROOM,RUBY,JSON.stringify({type:'corner-open',cornerId:opened.cornerId,name:'Widget',objective:'Widget',sourceMessageId:'source'})]);
  await rootFixture.db.query(`UPDATE rooms SET parent_id=$2 WHERE id=$1`, [opened.cornerId, DM]);
  await writeCornerObjective(rootFixture.db, opened.cornerId, 'Private goal in another Room');
  const view = await rootFixture.phone.readRoom(ROOM, HUMAN);
  expect(view?.messages.find(message => message.daemonFact?.cornerId === opened.cornerId)?.daemonFact)
    .toMatchObject({ name: 'Widget', objective: 'Widget' });
});


it('the same corner can order and report privately to its parent Room commander', async () => {
  const parentCommand = await createAgentCommand(rootFixture.db, { roomId: ROOM, agentId: RUBY,
    sourceMessageId: null, reason: 'order', privatePayload: { text: 'Coordinate this task', authorId: WORKER, fromRoomId: DM, kind: 'order' } });
  const parent = (await commands(ROOM, RUBY)).find(command => command.id === parentCommand!.id)!;
  await claim(parent);
  const opened = await rootFixture.daemon.execute('createCorner', { ...authority(parent), targetRoomId: ROOM,
    name: 'Proof', objective: 'Prove report routing', implementer: 'worker',
    brief: { spec: 'Deliver proof', repositoryWork: false, approval: { sourceMessageId: parent.id } } }, RUBY);
  const child = await worker(opened.cornerId);
  await expect(rootFixture.daemon.execute('message', { ...authority(child), type:'normal',address:`${RUBY}@${ROOM}`,text:'Recruit parent' },WORKER)).rejects.toThrow('A thread must address a thread agent session');
  await rootFixture.daemon.execute('message', { ...authority(child), type: 'blocked', text: 'blocked: need the commander decision' }, WORKER);
  expect((await commands(ROOM, RUBY)).find(command => command.reason === 'message'))
    .toMatchObject({ private: true, source: { authorId: WORKER, body: 'blocked: need the commander decision' } });
  expect((await rootFixture.db.query(`SELECT 1 FROM messages WHERE text=$1 AND block_corner_id IS NOT NULL`, ['blocked: need the commander decision'])).rowCount).toBe(1);
});


it('public corner notes stay durable without waking a worker or commander', async () => {
  const opened = await open();
  const before = (await rootFixture.db.query(`SELECT id FROM agent_commands ORDER BY id`)).rows;
  await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: opened.cornerId, text: 'A public note without work authority' }, RUBY);
  expect((await rootFixture.db.query(`SELECT text FROM messages WHERE room_id=$1 AND text=$2`, [opened.cornerId, 'A public note without work authority'])).rowCount).toBe(1);
  expect((await rootFixture.db.query(`SELECT id FROM agent_commands ORDER BY id`)).rows).toEqual(before);
});


it('lists only the caller’s own lifecycle watches at the current address', async () => {
  const opened = await open();
  await rootFixture.db.query(`INSERT INTO corner_watches(watcher_room_id,agent_id,corner_id,kinds) VALUES($1,$2,$3,'["merged"]'::jsonb)`, [DM, WORKER, opened.cornerId]);
  expect(await rootFixture.daemon.execute('listAgentWatches', { roomId: DM }, RUBY)).toEqual({ watches: [] });
});


it('compact schedule operations manage only self-owned sources', async () => {
  const mine = await rootFixture.daemon.execute('createAgentSchedule', { title: 'Scheduled check', ...authority(rootFixture.order), agentId: RUBY,
    prompt: 'Inspect my pending work', cadence: { kind: 'interval', everyMinutes: 5 } }, RUBY) as { scheduleId: string };
  const otherId = randomUUID();
  await rootFixture.db.query(`INSERT INTO agent_schedules(id,workspace_id,room_id,agent_id,creator_id,cadence,message,next_run_at)
    VALUES($1,$2,$3,$4,$4,'{"kind":"interval","everyMinutes":5}'::jsonb,'Other agent work',now())`, [otherId, WS, DM, WORKER]);
  for (const action of ['update', 'delete'] as const) {
    await expect(rootFixture.daemon.execute(action === 'update' ? 'updateAgentSchedule' : 'deleteAgentSchedule', { ...authority(rootFixture.order), agentId: RUBY, selfOnly: true, scheduleId: otherId, prompt: 'Forged' }, RUBY))
      .rejects.toThrow('schedule not found');
  }
  const listed = await rootFixture.daemon.execute('listAgentSchedules', { ...authority(rootFixture.order), agentId: RUBY, selfOnly: true }, RUBY) as { schedules: { scheduleId: string }[] };
  expect(listed.schedules.map(schedule => schedule.scheduleId)).toEqual([mine.scheduleId]);
  const before = (await rootFixture.db.query(`SELECT id FROM agent_commands ORDER BY id`)).rows;
  await rootFixture.daemon.execute('updateAgentSchedule', { ...authority(rootFixture.order), agentId: RUBY, selfOnly: true, scheduleId: mine.scheduleId, prompt: 'Updated self work' }, RUBY);
  await rootFixture.daemon.execute('deleteAgentSchedule', { ...authority(rootFixture.order), agentId: RUBY, selfOnly: true, scheduleId: mine.scheduleId }, RUBY);
  expect((await rootFixture.db.query(`SELECT id FROM agent_commands ORDER BY id`)).rows).toEqual(before);
  expect((await rootFixture.db.query(`SELECT message FROM agent_schedules WHERE id=$1`, [otherId])).rows[0]).toEqual({ message: 'Other agent work' });
});


it('vocabulary: commander orders the child reviewer and its report returns privately', async () => {
  const reviewer = '6'.repeat(64);
  await rootFixture.db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Speedy','speedy') ON CONFLICT DO NOTHING`, [reviewer]);
  await rootFixture.db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [reviewer,HUMAN]);
  await rootFixture.db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member'),($1,$3,$2,'member')`, [WS,reviewer,ROOM]);
  await rootFixture.db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [ROOM,reviewer]);
  const opened = await open();
  await rootFixture.daemon.execute('message', { ...authority(rootFixture.order), type: 'normal', address: `${reviewer}@${opened.cornerId}`, text:'Review the exact head' }, RUBY);
  const review = (await commands(opened.cornerId,reviewer)).find(command => command.reason === 'message')!;
  expect(review).toMatchObject({private:true,source:{body:'Review the exact head'}});
  await claim(review);
  await rootFixture.daemon.execute('message', { ...authority(review), type: 'blocked', text:'blocked: waiting for green checks' }, reviewer);
  expect((await commands(DM, RUBY)).find(command => command.reason === 'message')?.source.body).toBe('blocked: waiting for green checks');
  expect((await rootFixture.db.query(`SELECT ${cornerImplementerSql('f', 'c')} worker_agent_id FROM corner_facts f JOIN rooms c ON c.id=f.corner_id WHERE f.corner_id=$1`,[opened.cornerId])).rows[0]?.worker_agent_id).not.toBe(reviewer);
});


it('vocabulary: corner message starts conversation in the addressed place without an assignment', async () => {
  const opened = await open();
  const turn = await worker(opened.cornerId);
  const posted = await rootFixture.daemon.postCornerMessage({ ...authority(turn), cornerId:opened.cornerId, text:'@ruby discuss the wording; @absent can you join?' }, WORKER);
  expect(posted.woken).toEqual([]);
  expect(posted.notWoken).toContainEqual({handle:'absent',reason:expect.stringContaining('member')});
  expect(await commands(opened.cornerId,RUBY)).toEqual([]);
  await rootFixture.daemon.execute('message',{...authority(turn),type:'normal', address:`${RUBY}@${opened.cornerId}`,text:'discuss the wording'},WORKER);
  const reply = (await commands(opened.cornerId, RUBY)).find(command => command.reason === 'message')!;
  expect(reply.from).toEqual({agent:WORKER,place:opened.cornerId});
  await claim(reply);
  await rootFixture.daemon.execute('postRoomMessage', {...authority(reply),text:'Here is my wording suggestion.'},RUBY);
  expect((await rootFixture.db.query('SELECT room_id FROM messages WHERE text=$1',['Here is my wording suggestion.'])).rows).toEqual([{room_id:opened.cornerId}]);
  expect((await commands(DM,RUBY)).some(command => command.reason === 'message')).toBe(false);
});


it('vocabulary: forbidden thread orders give a usable report step', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  await expect(rootFixture.daemon.execute('message', { ...authority(turn), type: 'normal', address: `${RUBY}@${DM}`, text:'Do parent work' },WORKER)).rejects.toThrow('A thread must address a thread agent session');
  await rootFixture.daemon.execute('message', {...authority(turn),type: 'blocked',text:'blocked: parent work needs the commander'},WORKER);
  expect((await commands(DM, RUBY)).find(command => command.reason === 'message')?.source.body).toContain('parent work');
});


it('public-note tags stay quiet at depth while messages retain provenance', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  await rootFixture.db.query(`UPDATE agent_commands SET agent_depth=3 WHERE id=$1`,[turn.id]);
  const posted = await rootFixture.daemon.postCornerMessage({...authority(turn),cornerId:opened.cornerId,text:'@ruby discuss this at the depth bound'},WORKER);
  expect(posted.woken).toEqual([]);
  expect(posted.notWoken).toEqual([]);
  expect((await rootFixture.db.query(`SELECT text FROM messages WHERE id=$1`,[posted.id])).rows[0]?.text).toContain('@ruby');
  expect(await commands(opened.cornerId,RUBY)).toEqual([]);
  const message=await rootFixture.daemon.execute('message',{...authority(turn),type:'normal', address:`${RUBY}@${opened.cornerId}`,text:'discuss this at the depth bound'},WORKER);
  expect((await rootFixture.db.query('SELECT agent_depth,parent_command_id FROM agent_commands WHERE id=$1',[message.id])).rows[0])
    .toEqual({agent_depth:4,parent_command_id:turn.id});
});


it('vocabulary: a configured reviewer outside the parent Room cannot be ordered', async () => {
  const reviewer = '6'.repeat(64);
  await rootFixture.db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Speedy','speedy') ON CONFLICT DO NOTHING`,[reviewer]);
  await rootFixture.db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,[reviewer,HUMAN]);
  await rootFixture.db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`,[ROOM,reviewer]);
  const opened = await open(), turn = await worker(opened.cornerId);
  await expect(rootFixture.daemon.execute('message', { ...authority(turn), type: 'normal', address: `${reviewer}@${opened.cornerId}`, text:'Review this' },WORKER)).rejects.toMatchObject({kind:'membership'});
});

it.each(['empty', 'no-reply'])('an early diagnostic leaves an unanswered Room order queued (%s)', async kind => {
  const { turn } = await privateAssignment();
  const input = { ...authority(turn), agentId: WORKER, status: 'complete' as const,
    ...(kind === 'no-reply' ? { completionKind: 'no-reply' as const } : {}), toolCalls: kind === 'empty' ? 0 : 1 };
  const before = (await rootFixture.db.query('SELECT id FROM messages ORDER BY id')).rows;
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...input }, WORKER);
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...input }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toEqual([]);
  expect((await rootFixture.db.query('SELECT id FROM messages ORDER BY id')).rows).toEqual(before);
  expect((await rootFixture.db.query('SELECT status,failure_reason FROM agent_turns WHERE request_id=$1 AND agent_id=$2', [turn.turnRequestId, WORKER])).rows[0])
    .toMatchObject({ status: 'working', failure_reason: null });
  expect((await commands(ROOM,WORKER)).map(command=>command.id)).toContain(turn.id);
});

it.each(['harness exit','provider unavailable','login required'])('a failure about %s stays in the working place',async reason=>{
  const {turn}=await privateAssignment();
  const text='Worker stopped while answering this: '+reason;
  const saved=await rootFixture.daemon.execute('postRoomMessage',{...authority(turn),harnessEnded:true,text},WORKER);
  expect((await rootFixture.db.query('SELECT room_id,text FROM messages WHERE id=$1',[saved.id])).rows).toEqual([{room_id:ROOM,text}]);
  expect((await commands(DM,RUBY)).map(command=>command.id)).not.toContain(saved.id);
});

it.each(['explicit', 'implicit'])('failure visibility: %s delivered report suppresses missing-outcome fallback', async kind => {
  const { turn } = await privateAssignment();
  if (kind === 'explicit') {
    await rootFixture.daemon.execute('message', { ...authority(turn), type: 'blocked', text: 'blocked: need a login decision' }, WORKER);
    await rootFixture.daemon.execute('postRoomMessage', { ...authority(turn), text: 'A decision is still needed.' }, WORKER);
  }
  else await rootFixture.daemon.execute('postRoomMessage', { ...authority(turn), text: 'The saved login needs a decision.' }, WORKER);
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(turn), agentId: WORKER, status: 'complete' }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toHaveLength(kind==='explicit' ? 1 : 0);
  expect((await rootFixture.db.query('SELECT status FROM agent_turns WHERE request_id=$1', [turn.turnRequestId])).rows[0]?.status).toBe('complete');
});

it.each(['complete', 'failed'] as const)('failure visibility: a recorded child order permits quiet waiting after %s stop', async status => {
  const { turn } = await privateAssignment();
  await rootFixture.daemon.execute('message', { ...authority(turn), type: 'normal', address: `${RUBY}@${ROOM}`, text: 'Check the saved login prerequisites' }, WORKER);
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(turn), agentId: WORKER, status,
    ...(status === 'failed' ? { reason: 'unreported_order: repeated-tool-call; requested work is unconfirmed' } : {}) }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toHaveLength(0);
});

it('failure visibility: a recorded pending grant permits quiet waiting', async () => {
  const { turn } = await privateAssignment();
  const grant = randomUUID();
  await rootFixture.db.query(`INSERT INTO agent_grants(id,agent_id,workspace_id,kind,target,reason,requested_by,room_id,status,command_id)
    VALUES($1,$2,$3,'host','example.com','Needed for assigned work',$2,$4,'pending',$5)`, [grant, WORKER, WS, ROOM, turn.id]);
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(turn), agentId: WORKER, status: 'complete' }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toHaveLength(0);
});

it('late diagnostics cannot revive a stopped item or manufacture an answer',async()=>{
  const {turn}=await privateAssignment();
  await rootFixture.daemon.execute('postAgentTurnReceipt',{...authority(turn),status:'complete'},WORKER);
  expect((await commands(ROOM,WORKER)).map(command=>command.id)).toContain(turn.id);
  await rootFixture.db.query("UPDATE agent_commands SET state='cancelled' WHERE id=$1",[turn.id]);
  await rootFixture.daemon.execute('postAgentTurnReceipt',{...authority(turn),status:'complete'},WORKER);
  expect((await commands(DM,RUBY)).filter(command=>command.reason==='report')).toEqual([]);
  expect((await rootFixture.db.query('SELECT state FROM agent_commands WHERE id=$1',[turn.id])).rows).toEqual([{state:'cancelled'}]);
});

it('closed-corner reports do not fall back through a recorded opening ancestor', async () => {
  const opened = await open();
  const turn = await worker(opened.cornerId);
  await rootFixture.db.query(`UPDATE agent_commands SET private_payload=jsonb_set(private_payload,'{fromRoomId}',to_jsonb($2::text)) WHERE id=$1`, [turn.id, opened.cornerId]);
  await rootFixture.db.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [opened.cornerId]);
  // Exercise routing itself: archived execution has no permission to write tools.
  const { reportToCommander } = await import('./commander.js');
  const command = (await rootFixture.db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [turn.id])).rows[0]!;
  await expect(reportToCommander(rootFixture.db, opened.cornerId, WORKER, 'failed: saved login is unconfirmed', command, 'archived-report')).rejects.toMatchObject({ kind: 'stop' });
  expect((await commands(ROOM, RUBY)).find(c => c.id === 'archived-report')).toBeUndefined();
  expect((await commands(opened.cornerId, RUBY)).some(c => c.id === 'archived-report')).toBe(false);
});

it('failure visibility: unavailable commander membership refuses explicit report delivery without committing success', async () => {
  const { turn } = await privateAssignment();
  await rootFixture.db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2', [DM, RUBY]);
  await expect(rootFixture.daemon.execute('message', { ...authority(turn), type: 'blocked', text: 'The login needs attention' }, WORKER)).rejects.toThrow('membership');
  expect((await rootFixture.db.query('SELECT state,private_payload FROM agent_commands WHERE id=$1', [turn.id])).rows[0])
    .toMatchObject({ state: 'pending', private_payload: expect.not.objectContaining({ reportedGenerationId: expect.anything() }) });
});

it('failure visibility: dispatch receipt confirms only private queue acceptance', async () => {
  const { receipt } = await privateAssignment();
  expect((await commands(ROOM,WORKER)).some(command=>command.id===receipt.id)).toBe(true);
});

it('terminal completion reflects an actual failed report rather than an early diagnostic',async()=>{
  const {turn}=await privateAssignment();
  await rootFixture.daemon.execute('postAgentTurnReceipt',{...authority(turn),status:'failed',reason:'provider unavailable'},WORKER);
  expect(await rootFixture.daemon.execute('getRequestCompletion',{roomId:ROOM,requestId:turn.turnRequestId},WORKER)).toMatchObject({completed:false});
  await rootFixture.daemon.execute('postRoomMessage',{...authority(turn),harnessEnded:true,text:'The provider is unavailable.'},WORKER);
  expect(await rootFixture.daemon.execute('getRequestCompletion',{roomId:ROOM,requestId:turn.turnRequestId},WORKER)).toMatchObject({completed:true,outcome:'complete'});
});

it('failure visibility: restored commander membership permits one explicit report after a refused publication', async () => {
  const { turn } = await privateAssignment();
  await rootFixture.db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2', [DM, RUBY]);
  await expect(rootFixture.daemon.execute('message', { ...authority(turn), type: 'blocked', text: 'blocked: login needs attention' }, WORKER)).rejects.toThrow('membership');
  await rootFixture.db.query('UPDATE memberships SET removed_at=NULL WHERE room_id=$1 AND identity_id=$2', [DM, RUBY]);
  await rootFixture.daemon.execute('message', { ...authority(turn), type: 'blocked', transportRequestId:'login-block',text: 'blocked: login needs attention' }, WORKER);
  await rootFixture.daemon.execute('message', { ...authority(turn), type: 'blocked', transportRequestId:'login-block',text: 'blocked: login needs attention' }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toHaveLength(1);
});



it('closed-corner reports do not wake even the nearest live opening ancestor', async () => {
  const opened = await open(), turn = await worker(opened.cornerId), ancestor = randomUUID();
  await rootFixture.db.query(`INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,$3,'Live parent corner',$4)`, [ancestor, WS, ROOM, RUBY]);
  await insertCornerFacts(rootFixture.db, { cornerId: ancestor, ownerAgentId: RUBY, lifecycle: '{"lifecycle":"implement"}' });
  await rootFixture.db.query(`UPDATE agent_commands SET private_payload=jsonb_set(private_payload,'{fromRoomId}',to_jsonb($2::text)) WHERE room_id=$1 AND reason='corner_objective'`, [opened.cornerId, ancestor]);
  await rootFixture.db.query(`UPDATE agent_commands SET private_payload=jsonb_set(private_payload,'{fromRoomId}',to_jsonb($2::text)) WHERE id=$1`, [turn.id, opened.cornerId]);
  await rootFixture.db.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [opened.cornerId]);
  const { reportToCommander } = await import('./commander.js');
  const command = (await rootFixture.db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [turn.id])).rows[0]!;
  await expect(reportToCommander(rootFixture.db, opened.cornerId, WORKER, 'failed: login is unconfirmed', command, 'nearest-live-report')).rejects.toMatchObject({ kind: 'stop' });
  expect((await commands(ancestor, RUBY)).find(c => c.id === 'nearest-live-report')).toBeUndefined();
  expect((await commands(ROOM, RUBY)).find(c => c.id === 'nearest-live-report')).toBeUndefined();
});

it('failure visibility: Squire approval proves a current durable wait, not a completed outcome', async () => {
  const { turn } = await privateAssignment();
  await rootFixture.daemon.execute('postSquireApproval', {action: 'Use the requested resource', purpose: 'complete the requested task',  ...authority(turn), tool: 'operate_login', title: 'Saved login approval',
    detail: 'Approve the saved login', approvalUrl: 'https://example.com/approval', approvalId: 'login-approval', linkKind: 'approval' }, WORKER);
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(turn), agentId: WORKER, status: 'complete' }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toHaveLength(0);
});

it('failure visibility: post acknowledges stored visible text and cannot discharge an order', async () => {
  const opened = await open();
  const result = await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: opened.cornerId, text: 'Work remains to be done' }, RUBY);
  expect(result).toMatchObject({ stored: true, visible: true, receipt: 'Message stored and visible. No agents woken.' });
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toHaveLength(0);
});

it('Reproduction 13: a public final reply closes its private assignment without inventing a commander report', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  await rootFixture.daemon.execute('postRoomMessage', { ...authority(turn), text: 'I checked the login page.' }, WORKER);
  expect((await rootFixture.db.query('SELECT state FROM agent_commands WHERE id=$1', [turn.id])).rows[0]?.state).toBe('complete');
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(turn), agentId: WORKER, status: 'complete' }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toEqual([]);
});


// These drive the public daemon receipt and report operations with durable provenance.
it.each([true, false])('Reproduction R1/R2: lifecycle receipt preserves delivered outcome=%s', async delivered => {
  const opened = await open();
  const initial = await worker(opened.cornerId);
  const parent = (await rootFixture.db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [initial.id])).rows[0]!;
  await createAgentCommand(rootFixture.db, { roomId: opened.cornerId, agentId: WORKER,
    sourceMessageId: null, reason: 'watched_corner', parent,
    privatePayload: { kind: 'lifecycle', text: 'Watched corner merged',
      authorId: RUBY, fromRoomId: opened.cornerId } });
  const wake = (await commands(opened.cornerId, WORKER)).find(c => c.reason === 'watched_corner')!;
  await claim(wake);
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(wake), agentId: WORKER, status: 'working' }, WORKER);
  if (delivered) {
    const receipt = await rootFixture.daemon.execute('message', { ...authority(wake), type: 'blocked',
      text: 'needs-decision: choose the next step' }, WORKER);
    expect((await commands(DM,RUBY)).some(command=>command.id===receipt.id)).toBe(true);
    await rootFixture.daemon.execute('postRoomMessage',{...authority(wake),text:'',harnessEnded:true},WORKER);
  }
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(wake), agentId: WORKER,
    status: 'failed', reason: 'unreported_order: requested work is unconfirmed' }, WORKER);
  const reports = (await commands(DM, RUBY)).filter(c => c.reason === 'message');
  expect(reports).toHaveLength(delivered ? 1 : 0);
  expect((await rootFixture.db.query('SELECT status FROM agent_turns WHERE request_id=$1', [wake.turnRequestId])).rows[0]?.status).toBe(delivered?'complete':'working');
});


it('a merge leaves the opener with no answer obligation', async () => {
  const opened = await open();
  await systemLine(rootFixture.db, { roomId: opened.cornerId, authorId: HUMAN,
    subject: { kind: 'system', name: 'GitHub' }, verb: 'merged', kind: 'merged' });
  expect((await commands(DM, RUBY)).filter(command => command.reason === 'watched_corner')).toEqual([]);
});

it.each(['complete', 'failed'] as const)('Reproduction R1: delivered needs-decision on an order survives %s receipt', async status => {
  const { turn } = await privateAssignment();
  expect(await rootFixture.daemon.execute('message', { ...authority(turn), type: 'blocked',
    text: 'needs-decision: choose the next step' }, WORKER)).toMatchObject({id:expect.any(String)});
  await rootFixture.daemon.execute('postRoomMessage',{...authority(turn),text:'',harnessEnded:true},WORKER);
  await rootFixture.daemon.execute('postAgentTurnReceipt', { ...authority(turn), agentId: WORKER, status,
    ...(status === 'failed' ? { reason: 'unreported_order: requested work is unconfirmed' } : {}) }, WORKER);
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toHaveLength(1);
  expect((await rootFixture.db.query('SELECT status FROM agent_turns WHERE request_id=$1', [turn.turnRequestId])).rows[0]?.status).toBe('complete');
});

it('Reproduction unreported-order-false: an unreported corner turn with pending checks sends nothing', async () => {
  const { opened, turn, lifecycle } = await cornerTurnWithPendingChecks();
  expect((await commands(DM, RUBY)).filter(c => c.reason === 'message')).toEqual([]);
  expect((await rootFixture.db.query('SELECT status FROM agent_turns WHERE request_id=$1 AND agent_id=$2', [turn.turnRequestId, WORKER])).rows[0]?.status).toBe('working');
  expect((await rootFixture.db.query(`SELECT 1 FROM messages WHERE room_id=$1 AND card_type='turn-failed'`, [opened.cornerId])).rowCount).toBe(0);
  expect((await rootFixture.db.query('SELECT private_payload FROM agent_commands WHERE id=$1', [turn.id])).rows[0]?.private_payload)
    .not.toHaveProperty('reportedGenerationId');
  expect((await rootFixture.db.query('SELECT lifecycle FROM corner_facts WHERE corner_id=$1', [opened.cornerId])).rows[0]?.lifecycle)
    .toMatchObject(lifecycle);
  console.info('Demonstrated Reproduction unreported-order-false: pending-checks corner turn ended unreported; commander reports=0; order open; corner in-review');
});

it('Reproduction unreported-order-false: a later report(done) closes the open order as before', async () => {
  const { opened } = await cornerTurnWithPendingChecks();
  await createAgentCommand(rootFixture.db, { roomId: opened.cornerId, agentId: WORKER, sourceMessageId: null, reason: 'corner_check' });
  const wake = (await commands(opened.cornerId, WORKER)).find(c => c.reason === 'corner_check')!;
  await claim(wake);
  await expect(rootFixture.daemon.execute('postRoomMessage', { ...authority(wake), harnessEnded: true, text: 'done: checks passed' }, WORKER))
    .resolves.toMatchObject({ delivered: true });
  expect((await rootFixture.db.query('SELECT room_id FROM messages WHERE text=$1',['done: checks passed'])).rows).toEqual([{room_id:opened.cornerId}]);
});



it('R1: a member posts a public message to a top-level Room', async () => {
  const posted = await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: ROOM, text: 'Room posting proof' }, RUBY);
  expect(posted).toMatchObject({ address: ROOM, stored: true, visible: true, receipt: 'Message stored and visible. No agents woken.' });
  expect((await rootFixture.phone.readRoom(ROOM, HUMAN))?.messages.some(message => message.id === posted.id && message.text === 'Room posting proof')).toBe(true);
});


it('R1: post refuses removed membership, archived and unknown addresses clearly', async () => {
  const unknown = randomUUID();
  await expect(rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: unknown, text: 'Refused' }, RUBY)).rejects.toMatchObject({kind:'membership'});
  await expect(rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId:'bad-address',text:'Refused'},RUBY)).rejects.toMatchObject({kind:'membership'});
  await rootFixture.db.query(`UPDATE rooms SET archived_at=now() WHERE id=$1`, [ROOM]);
  await expect(rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: ROOM, text: 'Refused' }, RUBY)).rejects.toThrow('address is archived');
  await rootFixture.db.query(`UPDATE rooms SET archived_at=NULL WHERE id=$1`, [ROOM]);
  await rootFixture.db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [ROOM, RUBY]);
  await expect(rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: ROOM, text: 'Refused' }, RUBY)).rejects.toThrow('address requires current membership');
  expect((await rootFixture.db.query(`SELECT id FROM messages WHERE text='Refused'`)).rowCount).toBe(0);
});



it('Reproduction R1: each agent post receipt truthfully reports no wake', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  const post = (text: string) => rootFixture.daemon.postCornerMessage({ ...authority(turn), cornerId: opened.cornerId, text }, WORKER);
  const first = await post('@ruby discuss this');
  expect(first.woken).toEqual([]);
  expect(first.receipt).toContain('No agents woken.');
  const other = '7'.repeat(64);
  await rootFixture.db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Other','other') ON CONFLICT DO NOTHING`, [other]);
  await rootFixture.db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [other,HUMAN]);
  await rootFixture.db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member'),($1,$3,$2,'member')`, [WS,other,ROOM]);
  expect((await post('@other this post is for you')).woken).toEqual([]);
  const second = await post('No tag in this next post.');
  expect(second.woken).toEqual([]);
  const skipped = await post('@captain see this');
  expect(skipped.woken).toEqual([]);
  expect(skipped.stored).toBe(true);
  expect((await rootFixture.db.query<{ text: string }>(`SELECT text FROM messages WHERE id=$1`, [skipped.id])).rows[0]?.text).toBe('@captain see this');
  const quoted = await post('"@ruby, or any squire agent except Speedy."');
  expect(quoted.woken).toEqual([]);
  expect((await post('Correction: my quote of "@ruby" in that reply woke Ruby. That was my error. Ruby has no task here.')).woken).toEqual([]);
  expect((await post('The next post has no tag.')).woken).toEqual([]);
  expect((await post('@ruby fresh tag')).woken).toEqual([]);
  expect((await post('"start ```\ncode\n``` @ruby"')).woken).toEqual([]);
});



it('Reproduction R1: exact original posts do not wake the quoted member', async () => {
  const opened = await open(), turn = await worker(opened.cornerId);
  await rootFixture.db.query(`UPDATE workspace_handles SET handle='nerd' WHERE identity_id=$1`, [RUBY]);
  try {
    const receipts = [];
    for (const text of quotedTagPosts) {
      const receipt = await rootFixture.daemon.postCornerMessage({ ...authority(turn), cornerId: opened.cornerId, text }, WORKER);
      receipts.push(receipt);
      expect((await rootFixture.db.query('SELECT text FROM messages WHERE id=$1', [receipt.id])).rows[0]?.text).toBe(text);
    }
    console.info('Reproduction R1 post receipts:', JSON.stringify(receipts.map(receipt => receipt.woken)));
    for (const receipt of receipts) {
      expect(receipt.woken).toEqual([]);
      expect((await rootFixture.db.query(`SELECT id FROM agent_commands WHERE source_message_id=$1 AND agent_id=$2`, [receipt.id, RUBY])).rowCount).toBe(0);
    }
  } finally { await rootFixture.db.query(`UPDATE workspace_handles SET handle='ruby' WHERE identity_id=$1`, [RUBY]); }
});


// Reproduction OPEN-1: use the same public daemon operation as open_thread.
it.each([undefined, 'agent-context'])('OPEN-1: opens without human approval (%s)', async (sourceMessageId) => {
  if (sourceMessageId) await rootFixture.db.query(
    `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Investigate the widget')`,
    [sourceMessageId, ROOM, WORKER]);
  const opened = await rootFixture.daemon.execute('createCorner', { ...authority(rootFixture.order), targetRoomId: ROOM,
    name: 'Agent-widget', objective: 'Build the widget', implementer: 'worker',
    brief: { spec: 'Build the widget', repositoryWork: false,
      ...(sourceMessageId ? { approval: { sourceMessageId } } : {}) },
  }, RUBY);
  expect((await rootFixture.db.query(`SELECT approval_basis FROM corner_brief_revisions WHERE corner_id=$1`,
    [opened.cornerId])).rows[0]).toMatchObject({ approval_basis: {
      kind: 'agent-initiated', approvedBy: RUBY, snapshot: 'Agent-initiated thread',
  } });
  expect((await commands(opened.cornerId, WORKER))[0]).toBeDefined();
});

it('OPEN-1: preserves human approval text and attribution', async () => {
  const opened = await open();
  expect((await rootFixture.db.query(`SELECT approval_basis FROM corner_brief_revisions WHERE corner_id=$1`,
    [opened.cornerId])).rows[0]).toMatchObject({ approval_basis: {
      approvedBy: HUMAN, snapshot: 'Build the widget in the target Room',
  } });
});

it('OPEN-1: refuses a non-member opening without approval', async () => {
  await rootFixture.db.query(`DELETE FROM memberships WHERE room_id=$1 AND identity_id=$2`, [ROOM, RUBY]);
  await expect(rootFixture.daemon.execute('createCorner', { ...authority(rootFixture.order), targetRoomId: ROOM,
    name: 'Agent-widget', objective: 'Build the widget', implementer: 'worker',
    brief: { spec: 'Build the widget', repositoryWork: false },
  }, RUBY)).rejects.toThrow('daemon chat access denied');
});


it('OPEN-1: an agent-initiated opening does not authorize a worker revision', async () => {
  const opened = await rootFixture.daemon.execute('createCorner', { ...authority(rootFixture.order), targetRoomId: ROOM,
    name: 'Agent-widget', objective: 'Build the widget', implementer: 'worker',
    brief: { spec: 'Build the widget', repositoryWork: false },
  }, RUBY);
  const turn = await worker(opened.cornerId);
  await expect(rootFixture.daemon.execute('reviseCornerBrief', { ...authority(turn), cornerId: opened.cornerId,
    expectedRevision: 1, brief: { spec: 'Change the widget', change: 'Adjust scope' },
  }, WORKER)).rejects.toThrow('brief.approval.sourceMessageId');
});

it.each([false, true])('Reproduction 572a0de1: same-address post then matching final are both local (tagged=%s)', async tagged => {
  const text = `${tagged ? '@captain ' : ''}Google sign-in (#2676) is merged. The checks passed.`;
  const posted = await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: DM, text }, RUBY);
  await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text }, RUBY);
  const messages = (await rootFixture.phone.readRoom(DM, HUMAN))!.messages.filter(m => m.author.pubkey === RUBY && m.presentation === 'message');
  expect(messages.map(m => m.text)).toEqual([text,text]);
  expect((await rootFixture.db.query(`SELECT state FROM agent_commands WHERE id=$1`, [rootFixture.order.id])).rows[0]?.state).toBe('complete');
});


it('Reproduction R1: a same-place closing summary stays in the room even with an additional sentence', async () => {
  const text = 'Google sign-in (#2676) is merged. The checks passed.';
  await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: DM, text }, RUBY);
  const final = `${text} You still need to approve the release.`;
  await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text: final }, RUBY);
  expect((await rootFixture.phone.readRoom(DM, HUMAN))!.messages.filter(m => m.author.pubkey === RUBY && m.presentation === 'message').map(m => m.text))
    .toEqual([text,final]);
});


it('R-onb-15: a free agent post stays visible and the paraphrased final is local output', async () => {
  await rootFixture.db.query(`WITH workspace AS (SELECT $2::uuid) INSERT INTO free_agents(agent_id,owner_id,sealed_keys) VALUES($1,$3,'fixture')`,
    [RUBY,WS,HUMAN]);
  const earlier = 'The card is up. Sign in to Link, then name the repository and I will start.';
  const final = 'The Link sign-in card is in the Room now. Sign in, then name the repo and I start.';
  await rootFixture.daemon.postCornerMessage({...authority(rootFixture.order),cornerId:DM,text:earlier}, RUBY);
  await rootFixture.daemon.execute('postRoomMessage', {...authority(rootFixture.order),text:final}, RUBY);
  const messages = (await rootFixture.phone.readRoom(DM,HUMAN))!.messages.filter(message=>message.author.pubkey===RUBY);
  expect(messages.filter(message=>message.presentation==='message').map(message=>message.text)).toEqual([earlier,final]);
});


it('Reproduction ff0ec4df: a mid-turn post keeps its row while the closing narration gets its own row', async () => {
  const list = 'Groceries: rice, lentils, cardamom. Deliver to Mohammed before six.';
  const posted = await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: DM, text: list }, RUBY);
  const narration = 'Posted the list above and told Mohammed it is coming before six.';
  const reply = await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text: narration }, RUBY);
  expect(reply.id).not.toBe(posted.id);
  await rootFixture.db.backgroundWork.drain();
  const rows = (await rootFixture.db.query<{ id: string; text: string; presentation: string; version: number }>(
    `SELECT id,text,presentation,version FROM messages WHERE request_id=$1`, [rootFixture.order.id])).rows;
  expect(rows.find(row => row.id === posted.id)).toMatchObject({ text: list, presentation: 'message', version: 0 });
  expect(rows.find(row => row.id === reply.id)).toMatchObject({ text: narration, presentation: 'message', version: 0 });
  expect((await rootFixture.phone.readRoom(DM, HUMAN))!.messages.filter(m => m.author.pubkey === RUBY && m.presentation === 'message').map(m => m.text))
    .toEqual([list,narration]);
});


it.each(['other-address', 'other-request', 'deleted'] as const)('dedupe does not suppress a final after a post in %s', async scope => {
  const text = 'Google sign-in is merged.';
  const posted = await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: scope === 'other-address' ? ROOM : DM, text }, RUBY);
  if (scope === 'other-request') await rootFixture.db.query(`UPDATE messages SET request_id='old' WHERE id=$1`, [posted.id]);
  if (scope === 'deleted') await rootFixture.db.query(`UPDATE messages SET deleted_at=now() WHERE id=$1`, [posted.id]);
  const final = await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text }, RUBY);
  expect((await rootFixture.phone.readRoom(DM, HUMAN))!.messages.find(m => m.id === final.id)?.presentation).toBe('message');
});


it('dedupe retains activity and accepts an identical final retry', async () => {
  const text = 'Google sign-in is merged.';
  await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: DM, text }, RUBY);
  const steps = [{ kind: 'tool' as const, title: 'post', status: 'completed' as const }];
  const final = await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text, steps }, RUBY);
  const replay = await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text, steps }, RUBY);
  expect(replay.id).toBe(final.id);
  await rootFixture.db.backgroundWork.drain();
  expect((await rootFixture.db.query(`SELECT presentation,activity FROM messages WHERE id=$1`, [final.id])).rows[0])
    .toMatchObject({presentation:'message',activity:steps});
});


it('neither an agent tag nor its collapsed final wakes another agent', async () => {
  await rootFixture.db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`, [WS, DM, WORKER]);
  const text = '@worker Google sign-in is merged.';
  const posted = await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: DM, text }, RUBY);
  await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text }, RUBY);
  expect((await rootFixture.db.query(`SELECT source_message_id FROM agent_commands WHERE agent_id=$1 AND reason='agent_tag'`, [WORKER])).rows)
    .toEqual([]);
  expect(posted.woken).toEqual([]);
});


it('dedupe keeps a lightly reworded summary in the session', async () => {
  const text = 'Google sign-in (#2676) is merged. The checks passed and the account linking flow is ready for review.';
  await rootFixture.daemon.postCornerMessage({ ...authority(rootFixture.order), cornerId: DM, text }, RUBY);
  const final = text.replace('and the account', 'and account');
  const result = await rootFixture.daemon.execute('postRoomMessage', { ...authority(rootFixture.order), text: final }, RUBY);
  await rootFixture.db.backgroundWork.drain();
  expect((await rootFixture.db.query(`SELECT presentation,text FROM messages WHERE id=$1`, [result.id])).rows[0])
    .toMatchObject({presentation:'message',text:final});
});

it.each(['agent_tag','corner_review_dispatch'])('a failed diagnostic for %s leaves the item queued for its own answer',async reason=>{
  const opened=await open();const queued=(await createAgentCommand(rootFixture.db,{roomId:opened.cornerId,agentId:WORKER,sourceMessageId:null,reason}))!;
  const turn=(await commands(opened.cornerId,WORKER)).find(command=>command.id===queued.id)!;await claim(turn);
  await rootFixture.daemon.execute('postAgentTurnReceipt',{...authority(turn),status:'failed',reason:'checkout preparation failed'},WORKER);
  expect((await commands(opened.cornerId,WORKER)).map(command=>command.id)).toContain(queued.id);
  await rootFixture.daemon.execute('postRoomMessage',{...authority(turn),text:'I could not prepare the checkout.'},WORKER);
  expect((await rootFixture.db.query('SELECT state FROM agent_commands WHERE id=$1',[queued.id])).rows).toEqual([{state:'complete'}]);
});

it('a human-issued order stays queued after setup diagnostics and its answer returns to the person',async()=>{
  const opened=await open(),queued=(await createAgentCommand(rootFixture.db,{roomId:opened.cornerId,agentId:WORKER,sourceMessageId:null,reason:'order',privatePayload:{kind:'order',authorId:HUMAN,fromRoomId:ROOM,text:'Review this'}}))!;
  const turn=(await commands(opened.cornerId,WORKER)).find(command=>command.id===queued.id)!;await claim(turn);
  await rootFixture.daemon.execute('postAgentTurnReceipt',{...authority(turn),status:'failed',reason:'spawn failed'},WORKER);
  expect((await rootFixture.db.query('SELECT state FROM agent_commands WHERE id=$1',[queued.id])).rows).toEqual([{state:'pending'}]);
  const text='Worker stopped while answering this: spawn failed';
  await rootFixture.daemon.execute('postRoomMessage',{...authority(turn),text},WORKER);
  expect((await rootFixture.phone.readRoom(opened.cornerId,HUMAN))!.messages.some(message=>message.text===text)).toBe(true);
});
