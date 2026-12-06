import { beforeEach, describe, expect, it } from 'vitest';
import { threadWorkState } from '@beeline/api-contract/phone';
import { backfillCornerOwed, type SqlDatabase } from './database.js';
import { addressedToPersonSql, cornerOwedBackfillSql, cornerOwedSchemaSql } from './corner-owed.js';
import { cornerWaitingSql } from './corner-waiting.js';
import { PhoneService } from './phone-service.js';
import { seedCornerOpening, PgliteDatabase, migratedDatabase, insertCornerFacts } from './test-support.js';
import { refreshCornerAttention } from './corner-attention.js';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
const CORNER = '33333333-3333-4333-8333-333333333333';
const OWNER = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const AGENT = 'c'.repeat(64);
const LATE = 'd'.repeat(64);
const ORIGIN = 'https://server.usebeeline.app';

type Facts = {
  /** The chat list's corner: state, and whether it pulls the dropdown open. */
  list: { state: string; attention: boolean };
  /** The Corners page row. */
  page: { state: string };
  /** The corner header's `cornerOwed`. */
  header: boolean | undefined;
};

describe('corner_owed', () => {
  let database: PgliteDatabase;
  let phone: PhoneService;
  let clock = 0;

  /** One message in the corner, a second after the previous one. */
  const post = async (
    id: string,
    author: string,
    text: string,
    extra: {
      presentation?: string;
      cardType?: string;
      card?: object;
      replyTo?: string;
      attachments?: object[];
      at?: string;
    } = {},
  ) => {
    clock += 1;
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text,presentation,card_type,card,
         reply_to_message_id,attachments,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,${extra.at ?? `now()+$10::interval`})`,
      [
        id,
        CORNER,
        author,
        text,
        extra.presentation ?? 'message',
        extra.cardType ?? null,
        extra.card ? JSON.stringify(extra.card) : null,
        extra.replyTo ?? null,
        JSON.stringify(extra.attachments ?? []),
        ...(extra.at ? [] : [`${clock} seconds`]),
      ],
    );
  };

  const facts = async (viewer = OWNER): Promise<Facts> => {
    // The attention worker commits the corner machine before clients reread it.
    await refreshCornerAttention(database, CORNER);
    const chats = await phone.readChats(WORKSPACE, viewer);
    const listed = chats?.chats
      .find((chat) => chat.room.id === ROOM)
      ?.openCorners?.find((corner) => corner.id === CORNER);
    const page = (await phone.readCorners(ROOM, viewer))?.corners.find(
      (item) => item.corner.id === CORNER,
    );
    const header = (await phone.readRoom(CORNER, viewer))?.cornerOwed;
    return {
      list: { state: listed?.state ?? 'missing', attention: listed?.attention === true },
      page: { state: page?.state ?? 'missing' },
      header,
    };
  };
  const idle: Facts = {
    list: { state: 'idle', attention: false },
    page: { state: 'idle' },
    header: false,
  };
  const owedToViewer: Facts = {
    list: { state: 'idle', attention: false },
    page: { state: 'idle' },
    header: true,
  };
  const owedToViewerSeen: Facts = {
    list: { state: 'idle', attention: false },
    page: { state: 'idle' },
    header: true,
  };
  const owedToSomeoneElse: Facts = {
    list: { state: 'idle', attention: false },
    page: { state: 'idle' },
    header: true,
  };
  const blockingToViewer: Facts = {
    list: { state: 'waiting', attention: true }, page: { state: 'waiting' }, header: true,
  };

  /**
   * The triggers' incremental rows equal the rows recomputed from scratch
   * by the rule the backfill reads (the old per-read scan's rule).
   */
  const expectTableMatchesMessages = async () => {
    const owed = `SELECT corner_id::text,person_id,message_id FROM %s
      WHERE expires_at IS NULL OR expires_at>now() ORDER BY 1,2,3`;
    await database.query(`DROP TABLE IF EXISTS corner_owed_expected`);
    await database.query(`CREATE TEMP TABLE corner_owed_expected (LIKE corner_owed INCLUDING INDEXES)`);
    await database.query(
      cornerOwedBackfillSql().replace(
        'INSERT INTO corner_owed(',
        'INSERT INTO corner_owed_expected(',
      ),
    );
    const actual = await database.query(owed.replace('%s', 'corner_owed'));
    const expected = await database.query(owed.replace('%s', 'corner_owed_expected'));
    expect(actual.rows).toEqual(expected.rows);
  };

  const step = async (expected: Facts, viewer = OWNER) => {
    expect(await facts(viewer)).toEqual(expected);
    await expectTableMatchesMessages();
  };

  beforeEach(async () => {
    clock = 0;
    database = await migratedDatabase();
    phone = new PhoneService(database, ORIGIN);
    for (const [id, kind, name, handle] of [
      [OWNER, 'human', 'Owner', 'owner'],
      [OTHER, 'human', 'Other', 'other'],
      [AGENT, 'agent', 'Bee', 'bee'],
      [LATE, 'human', 'Late', 'late'],
    ])
      await database.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,$2,$3,$4)`, [
        id,
        kind,
        name,
        handle,
      ]);
    await database.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)`, [AGENT, OWNER]);
    await database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Owed')`, [WORKSPACE]);
    await database.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Room')`, [
      ROOM,
      WORKSPACE,
    ]);
    await database.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,name) VALUES($1,$2,$3,'Corner')`,
      [CORNER, WORKSPACE, ROOM],
    );
    for (const id of [OWNER, OTHER, AGENT])
      await database.query(
        `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
         VALUES($1,NULL,$2,$3),($1,$4,$2,$3)`,
        [WORKSPACE, id, id === OWNER ? 'owner' : 'member', ROOM],
      );
    await insertCornerFacts(database, { cornerId: CORNER, ownerAgentId: AGENT, commissionedBy: OWNER });
  });

  const permission = async (purpose: string) => {
    await database.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$2,'member'),($1,$3,$2,'member')`, [WORKSPACE, LATE, ROOM]);
    await database.query(`INSERT INTO permission_authority(permission_id,room_id,principal_id,request_id,scope,status)
      VALUES('request',$1,$2,'request-turn','{}'::jsonb,'pending')`, [CORNER, OTHER]);
    await post('permission-card', AGENT, 'Approve this request', { presentation: 'card', cardType: 'permission',
      card: { permissionId: 'request', purpose, status: 'pending', agent: { pubkey: AGENT } } });
  };
  const permissionPeople = async () => (await database.query<{ person_id: string }>(
    `SELECT person_id FROM corner_owed WHERE message_id='permission-card' ORDER BY person_id`,
  )).rows.map(row => row.person_id);

  it.each(['grant-decision', 'connector-offer-decision', 'squire-approval-decision'])(
    'ignores a stored reply to a hidden %s when projecting owed messages', async (cardType) => {
      await post('decision', OWNER, 'Approved', { presentation: 'system', cardType });
      await post('reply', AGENT, 'Finished the work.', { replyTo: 'decision' });
      const owed = () => database.query('SELECT person_id FROM corner_owed WHERE message_id=$1', ['reply']);
      expect((await owed()).rows).toEqual([]);

      // A reply indexed by the old rule can still be present during an upgrade.
      await database.query(`INSERT INTO corner_owed(corner_id,person_id,message_id,created_at,answerable)
        VALUES($1,$2,'reply',now(),true)`, [CORNER, OWNER]);
      await post('tagged-reply', AGENT, '@owner please check.', { replyTo: 'decision' });
      await database.query(cornerOwedSchemaSql());
      expect((await owed()).rows).toEqual([]);
      expect((await database.query('SELECT person_id FROM corner_owed WHERE message_id=$1', ['tagged-reply'])).rows)
        .toEqual([{ person_id: OWNER }]);
    },
  );

  it('attributes spending blockers to the agent owner, and refreshes historical principal rows', async () => {
    await permission('squire-spending');
    await database.query(`UPDATE memberships SET role='admin' WHERE workspace_id=$1 AND identity_id=$2 AND room_id IS NULL`, [WORKSPACE, OTHER]);
    expect(await permissionPeople()).toEqual([OWNER]);
    const waiting = (await database.query<{ person_id: string }>(
      `SELECT waiting.person_id FROM rooms c CROSS JOIN LATERAL (${cornerWaitingSql('c')}) waiting WHERE c.id=$1`, [CORNER],
    )).rows;
    expect(waiting).toEqual([{ person_id: OWNER }]);
    await refreshCornerAttention(database, CORNER);
    expect((await phone.readCorners(ROOM, OWNER))?.corners[0]?.blocker?.personId).toBe(OWNER);
    const forOther = (await phone.readChats(WORKSPACE, OTHER))?.chats.find(row => row.room.id === ROOM)?.openCorners?.[0];
    expect(forOther && threadWorkState(forOther, OTHER)).toBe('in-progress');
    await database.query(`DELETE FROM corner_owed WHERE message_id='permission-card'`);
    await database.query(`INSERT INTO corner_owed(corner_id,person_id,message_id,created_at,answerable,blocking)
      VALUES($1,$2,'permission-card',now(),false,true)`, [CORNER, OTHER]);
    await database.query(cornerOwedSchemaSql());
    expect(await permissionPeople()).toEqual([OWNER]);
    await database.query(`UPDATE agents SET owner_id=$1 WHERE agent_id=$2`, [LATE, AGENT]);
    expect(await permissionPeople()).toEqual([LATE]);
    await database.query(`UPDATE permission_authority SET status='authorized' WHERE permission_id='request'`);
    expect(await permissionPeople()).toEqual([]);
  });

  it('keeps ordinary permission blockers aligned with current requester and Workspace managers', async () => {
    await permission('write');
    expect(await permissionPeople()).toEqual([OWNER, OTHER]);
    await database.query(`UPDATE memberships SET role='admin' WHERE workspace_id=$1 AND identity_id=$2 AND room_id IS NULL`, [WORKSPACE, LATE]);
    expect(await permissionPeople()).toEqual([OWNER, OTHER, LATE]);
    await refreshCornerAttention(database, CORNER);
    for (const viewer of [OWNER, OTHER, LATE]) {
      expect((await phone.readCorners(ROOM, viewer))?.corners[0]?.blocker?.personId).toBe(viewer);
    }
    await database.query(`UPDATE memberships SET role='member' WHERE workspace_id=$1 AND identity_id=$2 AND room_id IS NULL`, [WORKSPACE, LATE]);
    expect(await permissionPeople()).toEqual([OWNER, OTHER]);
    await database.query(`UPDATE memberships SET removed_at=now() WHERE workspace_id=$1 AND identity_id=$2 AND room_id IS NULL`, [WORKSPACE, OTHER]);
    expect(await permissionPeople()).toEqual([OWNER]);
    await database.query(`UPDATE permission_authority SET principal_id=$1 WHERE permission_id='request'`, [LATE]);
    expect(await permissionPeople()).toEqual([OWNER, LATE]);
    await database.query(`UPDATE permission_authority SET status='denied' WHERE permission_id='request'`);
    expect(await permissionPeople()).toEqual([]);
  });

  it.each(['approved', 'denied', 'expired'])('removes a %s Squire card from owed items without a separate decision message', async status => {
    await post('squire-ask', AGENT, 'Approval', { presentation: 'card', cardType: 'squire-approval', card: {
      agent: { pubkey: AGENT }, owner: { pubkey: OWNER }, approvalId: 'shared-approval', expiresAt: Date.now() + 60_000,
    } });
    expect((await database.query(`SELECT person_id FROM corner_owed WHERE message_id='squire-ask'`)).rows)
      .toEqual([{ person_id: OWNER }]);
    await database.query(`UPDATE messages SET card=card||jsonb_build_object('status',$1::text) WHERE id='squire-ask'`, [status]);
    expect((await database.query(`SELECT 1 FROM corner_owed WHERE message_id='squire-ask'`)).rowCount).toBe(0);
    await expectTableMatchesMessages();
  });

  it('correlates cross-Room Squire decisions by Workspace, agent and approval ID', async () => {
    await post('squire-ask', AGENT, 'Approval', { presentation: 'card', cardType: 'squire-approval', card: {
      agent: { pubkey: AGENT }, owner: { pubkey: OWNER }, approvalId: 'shared-approval', expiresAt: Date.now() + 60_000,
    } });
    const decision = async (id: string, room: string, agent: string) => database.query(
      `INSERT INTO messages(id,room_id,author_id,text,presentation,card_type,card)
       VALUES($1,$2,$3,'Approved','card','squire-approval-decision',$4::jsonb)`,
      [id, room, AGENT, JSON.stringify({ approvalId: 'shared-approval', agentId: agent, status: 'approved' })]);
    const owed = async () => (await database.query(`SELECT 1 FROM corner_owed WHERE message_id='squire-ask'`)).rowCount;
    await decision('another-agent', CORNER, 'e'.repeat(64));
    expect(await owed()).toBe(1);
    const elsewhere = '44444444-4444-4444-8444-444444444444', otherRoom = '55555555-5555-4555-8555-555555555555';
    await database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Elsewhere')`, [elsewhere]);
    await database.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Elsewhere')`, [otherRoom, elsewhere]);
    await decision('another-workspace', otherRoom, AGENT);
    expect(await owed()).toBe(1);
    await decision('same-workspace', ROOM, AGENT);
    expect(await owed()).toBe(0);
    await expectTableMatchesMessages();
  });

  it('refreshes existing deliverables when the opening order records their commissioner', async () => {
    await database.query(`DELETE FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`, [CORNER]);
    await post('deliverable', AGENT, 'Here it is.', {
      attachments: [{ name: 'finish.png', url: '/files/finish.png', mimeType: 'image/png' }],
    });
    await step(idle);
    await seedCornerOpening(database, { cornerId: CORNER, agentId: AGENT, commissionedBy: OWNER });
    await step(owedToViewer);
  });

  it.each(['opening order', 'first human tag'])('does not rebuild owed history after the %s establishes the owner', async source => {
    if (source === 'first human tag') {
      await database.query(`DELETE FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`, [CORNER]);
      await phone.execute('sendRoomMessage', { roomId: CORNER, text: '@bee first assignment' }, OTHER);
    }
    await post('existing-tag', AGENT, '@owner matte or gloss?');
    await database.query(`CREATE FUNCTION reject_owed_history_rebuild() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'tag rebuilt existing owed history'; END $$;
      CREATE TRIGGER reject_owed_history_rebuild BEFORE DELETE ON corner_owed
      FOR EACH ROW WHEN (OLD.message_id='existing-tag') EXECUTE FUNCTION reject_owed_history_rebuild()`);
    await phone.execute('sendRoomMessage', { roomId: CORNER, text: '@bee continue' }, OTHER);
    expect((await database.query(`SELECT message_id FROM corner_owed WHERE person_id=$1`, [OWNER])).rows)
      .toContainEqual({ message_id: 'existing-tag' });
  });

  it('refreshes existing deliverables when the first human tag establishes the owner', async () => {
    await database.query(`DELETE FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`, [CORNER]);
    await database.query(`UPDATE rooms SET created_by=$2 WHERE id=$1`, [CORNER, OWNER]);
    await post('deliverable', AGENT, 'Here it is.', {
      attachments: [{ name: 'finish.png', url: '/files/finish.png', mimeType: 'image/png' }],
    });
    await step(idle);
    await phone.execute('sendRoomMessage', { roomId: CORNER, text: '@bee continue' }, OTHER);
    expect((await facts()).header).toBe(true);
    await expectTableMatchesMessages();
  });

  it('keeps push commissioner probes on the opening-order index', async () => {
    await database.transaction(async db => {
      await db.query(`SET LOCAL enable_seqscan=off`);
      const plan = await db.query(`EXPLAIN (FORMAT JSON)
        SELECT ${addressedToPersonSql('m', 'person.id', 'person.handle', 'person.kind')}
        FROM messages m JOIN identities person ON person.id=$1 WHERE m.id='push-message'`, [OWNER]);
      expect(JSON.stringify(plan.rows)).toContain('agent_commands_corner_opening');
      expect(JSON.stringify(plan.rows)).toContain('corner_facts_pkey');
    });
  });

  it('reads a tag owed until the person posts, and attention only until they open the corner', async () => {
    await post('done', AGENT, 'Done for now.');
    await step(idle);
    await post('tag', AGENT, '@owner matte or gloss?');
    await step(owedToViewer);
    await database.query(
      `INSERT INTO room_read_marks(room_id,identity_id,message_created_at,message_id)
       SELECT room_id,$2,created_at,id FROM messages WHERE id=$1`,
      ['tag', OWNER],
    );
    await step(owedToViewerSeen);
    // Someone else's post answers nothing owed to the viewer.
    await post('other-says', OTHER, 'I like matte.');
    await step(owedToViewerSeen);
    await post('answer', OWNER, 'Matte.');
    await step(idle);
  });

  it('reads a reply owed to the person replied to', async () => {
    await post('ask', OWNER, 'Which finish?');
    await post('reply', AGENT, 'Matte, I think.', { replyTo: 'ask' });
    await step(owedToViewer);
    await post('thanks', OWNER, 'Thanks.');
    await step(idle);
  });

  it('retains what is owed to another member without making an ordinary tag a blocker', async () => {
    await post('tag-other', AGENT, '@other matte or gloss?');
    await step(owedToSomeoneElse);
    await step(
      {
        list: { state: 'idle', attention: false },
        page: { state: 'idle' },
        header: true,
      },
      OTHER,
    );
    await post('other-answers', OTHER, 'Gloss.');
    await step(idle);
  });

  it('keeps a question card waiting until its native answer or close', async () => {
    const question = (status: string) => ({
      mode: 'question',
      status,
      requester: { pubkey: OWNER },
    });
    await post('question', AGENT, 'Matte or gloss?', {
      presentation: 'card',
      cardType: 'choice',
      card: question('open'),
    });
    await step(blockingToViewer);
    await post('chatter', OWNER, 'Let me think.');
    await step(blockingToViewer);
    expect((await database.query(`SELECT card->>'status' status FROM messages WHERE id='question'`)).rows)
      .toEqual([{status:'open'}]);
    await database.query(
      `UPDATE messages SET card=jsonb_set(card,'{status}','"answered"') WHERE id='question'`,
    );
    await step(idle);

    await post('question-2', AGENT, 'Hinged or loose?', {
      presentation: 'card',
      cardType: 'choice',
      card: question('open'),
    });
    await step(blockingToViewer);
    await database.query(
      `UPDATE messages SET card=jsonb_set(card,'{status}','"closed"') WHERE id='question-2'`,
    );
    await step(idle);
  });

  it('keeps a grant waiting until its native decision', async () => {
    const grantId = '99999999-9999-4999-8999-999999999999';
    await database.query(
      `INSERT INTO agent_grants(id,agent_id,workspace_id,kind,target,reason,requested_by,room_id,status)
       VALUES($1,$2,$3,'host','example.com','fetch docs',$2,$4,'pending')`,
      [grantId, AGENT, WORKSPACE, CORNER],
    );
    await post('grant', AGENT, 'Allow Bee to reach example.com', {
      presentation: 'card',
      cardType: 'grant-request',
      card: { grants: [{ grantId, kind: 'host', target: 'example.com' }] },
      at: `now()-interval '3 days'`,
    });
    await step(blockingToViewer);
    await post('chatter', OWNER, 'Looking.');
    await step(blockingToViewer);
    expect((await database.query(`SELECT status FROM agent_grants WHERE id=$1`,[grantId])).rows)
      .toEqual([{status:'pending'}]);
    await database.query(`UPDATE agent_grants SET status='approved' WHERE id=$1`, [grantId]);
    await step(idle);
  });

  it('owes a repo-less corner\'s deliverable to its commissioner for a day, until they post', async () => {
    const files = [{ name: 'finish.png', url: '/files/finish.png', mimeType: 'image/png' }];
    await post('deliverable', AGENT, 'Here it is.', { attachments: files });
    await step(owedToViewer);
    await post('got-it', OWNER, 'Got it.');
    await step(idle);
    await post('old-deliverable', AGENT, 'An old one.', {
      attachments: files,
      at: `now()-interval '25 hours'`,
    });
    await step(idle);
  });

  it('matches commissioner completion only to its named corner', async () => {
    const otherCorner = '44444444-4444-4444-8444-444444444444';
    await database.query(`INSERT INTO rooms(id,workspace_id,parent_id,name)
      VALUES($1,$2,$3,'Other corner')`, [otherCorner, WORKSPACE, ROOM]);
    await insertCornerFacts(database, { cornerId: otherCorner, ownerAgentId: AGENT, commissionedBy: OTHER });
    await database.query(`INSERT INTO messages(id,room_id,author_id,text,presentation,card_type,card)
      VALUES
      ('own-complete',$1,$2,'Done','card','daemon-fact',$3::jsonb),
      ('other-complete',$1,$2,'Done','card','daemon-fact',$4::jsonb),
      ('invalid-complete',$1,$2,'Done','card','daemon-fact',$5::jsonb)`, [
      ROOM, AGENT,
      JSON.stringify({ type: 'corner-complete', cornerId: CORNER }),
      JSON.stringify({ type: 'corner-complete', cornerId: otherCorner }),
      JSON.stringify({ type: 'corner-complete', cornerId: 'invalid' }),
    ]);
    await post('own-deliverable', AGENT, 'File', { attachments: [{ name: 'file' }] });
    await post('plain', AGENT, 'No file');
    await database.query(`INSERT INTO messages(id,room_id,author_id,text,attachments)
      VALUES('other-deliverable',$1,$2,'File','[{"name":"file"}]'::jsonb)`, [otherCorner, AGENT]);
    const ids = ['own-complete', 'other-complete', 'invalid-complete',
      'own-deliverable', 'plain', 'other-deliverable'];
    const rows = await database.query<{ id: string; addressed: boolean; direct: boolean }>(
      `SELECT m.id,${addressedToPersonSql('m', 'person.id', 'person.handle', 'person.kind')} addressed,
        ${addressedToPersonSql('m', 'person.id', 'person.handle', 'person.kind', false)} direct
       FROM messages m CROSS JOIN identities person
       WHERE person.id=$1 AND m.id=ANY($2) ORDER BY m.id`, [OWNER, ids]);
    expect(rows.rows.filter((row) => row.addressed).map((row) => row.id))
      .toEqual(['own-complete', 'own-deliverable']);
    expect(rows.rows.every((row) => !row.direct)).toBe(true);
  });

  it.each(['corner-checks-blocked', 'corner-review-deadlock', 'corner-merge-yes'])(
    'keeps a historical %s line readable without asking a person to act',
    async (cardType) => {
      await post('line', AGENT, 'Checks still fail.', {
        presentation: 'system',
        cardType,
        card: { approverIds: [OWNER] },
        at: `now()-interval '3 days'`,
      });
      await step(idle);
      await post('answer', OWNER, 'On it.');
      await step(idle);
    },
  );

  it('release migration clears historical automatic attention and preserves a real failed wake', async () => {
    await post('legacy-attention', AGENT, 'Checks still fail.', {
      presentation: 'system', cardType: 'corner-checks-blocked',
    });
    await database.query(`INSERT INTO corner_owed(corner_id,person_id,message_id,created_at,expires_at,answerable)
      SELECT room_id,$1,id,created_at,NULL,true FROM messages WHERE id='legacy-attention'`, [OWNER]);
    await post('failed-wake', AGENT, 'Agent could not be reached.', {
      presentation: 'system', cardType: 'corner-agent-unreachable',
      card: { agentId: AGENT, recipientIds: [OWNER], status: 'open' },
    });
    await database.query(cornerOwedSchemaSql());
    expect((await database.query<{ message_id: string }>(`SELECT message_id FROM corner_owed`)).rows)
      .toEqual([{ message_id: 'failed-wake' }]);
  });

  it('expires a tag after a day, including one moved back in time', async () => {
    await post('old-tag', AGENT, '@owner big or small?', { at: `now()-interval '25 hours'` });
    await step(idle);
    await post('fresh-tag', AGENT, '@owner round or square?');
    await step(owedToViewer);
    await database.query(
      `UPDATE messages SET created_at=now()-interval '25 hours' WHERE id='fresh-tag'`,
    );
    await step(idle);
  });

  it('drops a deleted tag, and owes again what a deleted answer had answered', async () => {
    await post('tag', AGENT, '@owner matte or gloss?');
    await post('answer', OWNER, 'Matte.');
    await step(idle);
    await database.query(`UPDATE messages SET deleted_at=now() WHERE id='answer'`);
    await step(owedToViewer);
    await database.query(`UPDATE messages SET deleted_at=now() WHERE id='tag'`);
    await step(idle);
  });

  it('retains a forwarded question when membership refreshes its source corner', async () => {
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text,presentation,card_type,card)
       VALUES('forwarded-question',$1,$2,'Choose a value','card','choice',$3::jsonb)`,
      [
        ROOM, AGENT,
        JSON.stringify({
          sourceRoomId: CORNER, mode: 'question', status: 'open', mentionIds: [OWNER],
        }),
      ],
    );
    const question = () =>
      database.query(
        `SELECT message_id FROM corner_owed WHERE corner_id=$1 AND person_id=$2`,
        [CORNER, OWNER],
      );
    expect((await question()).rows).toEqual([{ message_id: 'forwarded-question' }]);
    await database.query('SELECT corner_owed_refresh($1,$2)', [CORNER, OWNER]);
    expect((await question()).rows).toEqual([{ message_id: 'forwarded-question' }]);
    await expectTableMatchesMessages();
  });

  it('owes a later joiner what was already addressed to them, and nothing once they leave', async () => {
    await post('tag-late', AGENT, '@late can you check?');
    await step(idle);
    await database.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`,
      [WORKSPACE, ROOM, LATE],
    );
    await step(owedToSomeoneElse);
    await database.query(
      `UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`,
      [ROOM, LATE],
    );
    await step(idle);
  });

  it('follows an edit that adds or removes a tag', async () => {
    await post('edited', AGENT, 'Matte or gloss?');
    await step(idle);
    await database.query(`UPDATE messages SET text='@owner matte or gloss?' WHERE id='edited'`);
    await step(owedToViewer);
    await database.query(`UPDATE messages SET text='Never mind.' WHERE id='edited'`);
    await step(idle);
  });

  it('backfills what is already owed when the release adds the table', async () => {
    await post('tag', AGENT, '@owner matte or gloss?');
    await post('tag-other', AGENT, '@other gloss?');
    await database.query(`DELETE FROM corner_owed`);
    expect(await facts()).toEqual(idle);
    await backfillCornerOwed(database);
    await step(owedToViewer);
  });
});
