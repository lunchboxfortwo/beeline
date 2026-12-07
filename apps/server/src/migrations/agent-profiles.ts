import type { SqlDatabase } from '../database.js';
import { workflowBackfillOnce } from '../workflow-cleanup.js';
import { githubProviderKey } from '../providers/index.js';

import { clearAgentMembershipProfiles } from '../membership-join.js';

/** Store message identity references by id and resolve profile fields on each read. */
export const AGENT_PROFILE_SCHEMA = `
CREATE OR REPLACE FUNCTION beeline_message_profiles(value jsonb, place uuid, reading boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE STRICT AS $profile$
DECLARE result jsonb; person identities%ROWTYPE; profile_id text;
BEGIN
  CASE jsonb_typeof(value)
    WHEN 'array' THEN
      SELECT COALESCE(jsonb_agg(beeline_message_profiles(item,place,reading) ORDER BY position),'[]')
        INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS parts(item,position);
      RETURN result;
    WHEN 'object' THEN
      SELECT COALESCE(jsonb_object_agg(key,beeline_message_profiles(item,place,reading)),'{}')
        INTO result FROM jsonb_each(value) AS parts(key,item);
    ELSE RETURN value;
  END CASE;

  profile_id := COALESCE(value->>'pubkey',value->>'identityId',value->>'id');
  IF profile_id IS NOT NULL
      AND (value->>'kind'='agent' OR value ?| ARRAY['handle','avatar','_agentProfile']) THEN
    SELECT * INTO person FROM identities WHERE id=profile_id AND kind='agent';
    IF FOUND THEN
      result := result - ARRAY['name','handle','avatar','face','face_id','_agentProfile'];
      IF reading THEN
        result := result || jsonb_strip_nulls(jsonb_build_object('name',person.name,
          'handle',beeline_room_handle(person.id,place),'avatar',person.avatar,'face',person.face_id));
      ELSE
        result := result || '{"_agentProfile":true}'::jsonb;
      END IF;
    END IF;
  END IF;

  IF value->>'agentId' IS NOT NULL AND (value->>'walletNotice'='true' OR value ?| ARRAY['agentName','agentHandle','agentAvatar','_agentFields']) THEN
    SELECT * INTO person FROM identities WHERE id=value->>'agentId' AND kind='agent';
    IF FOUND THEN
      result := result - ARRAY['agentName','agentHandle','agentAvatar','_agentFields'];
      IF reading THEN
        result := result || jsonb_strip_nulls(jsonb_build_object('agentName',person.name,
          'agentHandle',beeline_room_handle(person.id,place),'agentAvatar',person.avatar));
      ELSE
        result := result || '{"_agentFields":true}'::jsonb;
      END IF;
    END IF;
  END IF;
  RETURN result;
END;
$profile$;

CREATE OR REPLACE FUNCTION beeline_store_message_profiles()
RETURNS trigger LANGUAGE plpgsql AS $profile$
BEGIN
  NEW.card := beeline_message_profiles(NEW.card,NEW.room_id,false);
  RETURN NEW;
END;
$profile$;
CREATE OR REPLACE TRIGGER beeline_message_profiles BEFORE INSERT OR UPDATE OF card ON messages
FOR EACH ROW WHEN (NEW.card IS NOT NULL) EXECUTE FUNCTION beeline_store_message_profiles();

CREATE OR REPLACE FUNCTION beeline_wallet_notice_actor(value text, card jsonb, place uuid)
RETURNS text LANGUAGE sql STABLE STRICT AS $profile$
  SELECT CASE WHEN card->>'walletNotice'='true' THEN COALESCE((
    SELECT replace(value,'An agent',COALESCE('@'||beeline_room_handle(person.id,place),person.name))
    FROM identities person WHERE person.id=card->>'agentId' AND person.kind='agent'
  ),value) ELSE value END;
$profile$;

CREATE OR REPLACE FUNCTION beeline_replace_agent_mention(value text, old_handle text, new_handle text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $mention$
  SELECT CASE WHEN old_handle ~ '^[a-zA-Z0-9_-]+$' AND new_handle ~ '^[a-zA-Z0-9_-]+$'
    THEN regexp_replace(value,'(?<![[:alnum:]_@+.-])@'||old_handle||'(?![[:alnum:]_-])','@'||new_handle,'gi')
    ELSE value END;
$mention$;

CREATE OR REPLACE FUNCTION beeline_replace_agent_mention(value jsonb, old_handle text, new_handle text)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $mention$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN to_jsonb(beeline_replace_agent_mention(value #>> '{}',old_handle,new_handle))
    WHEN 'array' THEN (SELECT COALESCE(jsonb_agg(beeline_replace_agent_mention(item,old_handle,new_handle)
      ORDER BY position),'[]') FROM jsonb_array_elements(value) WITH ORDINALITY AS parts(item,position))
    WHEN 'object' THEN (SELECT COALESCE(jsonb_object_agg(key,beeline_replace_agent_mention(item,old_handle,new_handle)),'{}')
      FROM jsonb_each(value) AS parts(key,item))
    ELSE value END;
$mention$;

-- Render labels only for identities that are visible at the source address.
CREATE OR REPLACE FUNCTION beeline_render_agent_labels(value text, place uuid)
RETURNS text LANGUAGE plpgsql STABLE STRICT AS $label$
DECLARE label text[]; address text; display_name text;
BEGIN
  IF position('[[beeline-agent:' IN value)=0 THEN RETURN value; END IF;
  FOR label IN SELECT regexp_matches(value,'\\[\\[beeline-agent:([a-f0-9]{64}):(name|handle|roster)\\]\\]','g')
  LOOP
    SELECT person.name,beeline_room_handle(person.id,place) INTO display_name,address
    FROM identities person JOIN room_access member ON member.identity_id=person.id
    WHERE person.id=label[1] AND person.kind='agent' AND member.room_id=place AND member.removed_at IS NULL;
    value := replace(value,'[[beeline-agent:'||label[1]||':'||label[2]||']]',
      CASE label[2] WHEN 'name' THEN COALESCE(display_name,'Agent')
        WHEN 'handle' THEN COALESCE('@'||address,display_name,'Agent')
        ELSE COALESCE('@'||address||' — '||display_name,display_name,'Agent') END);
  END LOOP;
  RETURN value;
END;
$label$;

CREATE OR REPLACE FUNCTION beeline_render_agent_labels(value jsonb, place uuid)
RETURNS jsonb LANGUAGE sql STABLE STRICT AS $label$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN to_jsonb(beeline_render_agent_labels(value #>> '{}',place))
    WHEN 'array' THEN (SELECT COALESCE(jsonb_agg(beeline_render_agent_labels(item,place)
      ORDER BY position),'[]') FROM jsonb_array_elements(value) WITH ORDINALITY AS parts(item,position))
    WHEN 'object' THEN (SELECT COALESCE(jsonb_object_agg(key,beeline_render_agent_labels(item,place)),'{}')
      FROM jsonb_each(value) AS parts(key,item))
    ELSE value END;
$label$;

CREATE OR REPLACE FUNCTION beeline_rewrite_agent_mentions(place uuid, who text, old_handle text, new_handle text)
RETURNS void LANGUAGE plpgsql AS $mention$
DECLARE previous_setting text;
BEGIN
  IF old_handle IS NULL OR old_handle=new_handle OR old_handle !~ '^[a-zA-Z0-9_-]+$' THEN RETURN; END IF;

  previous_setting := current_setting('beeline.profile_rewrite',true);
  PERFORM set_config('beeline.profile_rewrite','on',true);

  -- Include deleted and archived rows. Compare the transformed values so that
  -- a longer tag or an email address produces no write or live event.
  WITH changes AS MATERIALIZED (
    SELECT message.id,beeline_replace_agent_mention(message.text,old_handle,new_handle) text,
      beeline_replace_agent_mention(message.card,old_handle,new_handle) card,
      beeline_replace_agent_mention(message.system_event,old_handle,new_handle) system_event,
      beeline_replace_agent_mention(message.system_transcript,old_handle,new_handle) system_transcript,
      beeline_replace_agent_mention(message.legacy_event,old_handle,new_handle) legacy_event,
      beeline_replace_agent_mention(message.activity,old_handle,new_handle) activity
    FROM rooms room JOIN messages message ON message.room_id=room.id
    WHERE room.workspace_id=place
      AND position('@'||lower(old_handle) IN lower(concat(message.text,message.card,message.system_event,
        message.system_transcript,message.legacy_event,message.activity)))>0
  )
  UPDATE messages message SET text=changes.text,card=changes.card,system_event=changes.system_event,
    system_transcript=changes.system_transcript,legacy_event=changes.legacy_event,activity=changes.activity
  FROM changes WHERE message.id=changes.id
    AND (message.text,message.card,message.system_event,message.system_transcript,message.legacy_event,message.activity)
        IS DISTINCT FROM (changes.text,changes.card,changes.system_event,changes.system_transcript,changes.legacy_event,changes.activity);

  WITH changes AS MATERIALIZED (
    SELECT command.id,beeline_replace_agent_mention(command.message,old_handle,new_handle) message,
      beeline_replace_agent_mention(command.private_payload,old_handle,new_handle) private_payload
    FROM rooms room JOIN agent_commands command ON command.room_id=room.id
    WHERE room.workspace_id=place
      AND position('@'||lower(old_handle) IN lower(concat(command.message,command.private_payload)))>0
  )
  UPDATE agent_commands command SET message=changes.message,private_payload=changes.private_payload
  FROM changes WHERE command.id=changes.id AND
    (command.message,command.private_payload) IS DISTINCT FROM (changes.message,changes.private_payload);

  UPDATE rooms_mcp_event_deliveries delivery
    SET body=beeline_replace_agent_mention(delivery.body,old_handle,new_handle)
  FROM rooms room WHERE room.id=delivery.room_id AND room.workspace_id=place
    AND delivery.body IS DISTINCT FROM beeline_replace_agent_mention(delivery.body,old_handle,new_handle);
  UPDATE work_questions question
    SET question=beeline_replace_agent_mention(question.question,old_handle,new_handle),
      brief=beeline_replace_agent_mention(question.brief,old_handle,new_handle)
  FROM rooms room WHERE room.id=question.room_id AND room.workspace_id=place
    AND (question.question,question.brief) IS DISTINCT FROM
      (beeline_replace_agent_mention(question.question,old_handle,new_handle),
       beeline_replace_agent_mention(question.brief,old_handle,new_handle));
  UPDATE room_choices choice
    SET prompt=beeline_replace_agent_mention(choice.prompt,old_handle,new_handle),
      constraint_text=beeline_replace_agent_mention(choice.constraint_text,old_handle,new_handle),
      options=beeline_replace_agent_mention(choice.options,old_handle,new_handle)
  WHERE choice.workspace_id=place AND (choice.prompt,choice.constraint_text,choice.options) IS DISTINCT FROM
    (beeline_replace_agent_mention(choice.prompt,old_handle,new_handle),
     beeline_replace_agent_mention(choice.constraint_text,old_handle,new_handle),
     beeline_replace_agent_mention(choice.options,old_handle,new_handle));
  UPDATE workspace_join_notifications notification
    SET text=beeline_replace_agent_mention(notification.text,old_handle,new_handle)
  WHERE notification.workspace_id=place AND notification.text IS DISTINCT FROM
    beeline_replace_agent_mention(notification.text,old_handle,new_handle);
  UPDATE agent_turn_traces trace SET trace=beeline_replace_agent_mention(trace.trace,old_handle,new_handle)
  FROM rooms room WHERE room.id=trace.room_id AND room.workspace_id=place
    AND trace.trace IS DISTINCT FROM beeline_replace_agent_mention(trace.trace,old_handle,new_handle);

  UPDATE agent_schedules schedule SET message=beeline_replace_agent_mention(schedule.message,old_handle,new_handle)
  WHERE schedule.workspace_id=place AND schedule.message IS DISTINCT FROM
    beeline_replace_agent_mention(schedule.message,old_handle,new_handle);
  UPDATE agents SET soul=beeline_replace_agent_mention(soul,old_handle,new_handle)
  WHERE agent_id=who AND soul IS DISTINCT FROM beeline_replace_agent_mention(soul,old_handle,new_handle);

  -- Agent reservations share allocation locks with person handles. An unused
  -- counter must not preserve the previous agent address.
  DELETE FROM identity_handle_counters counter WHERE counter.name=old_handle
    AND NOT EXISTS(SELECT 1 FROM workspace_handles address WHERE address.handle=old_handle)
    AND NOT EXISTS(SELECT 1 FROM identities person WHERE person.person_handle=old_handle);
  PERFORM set_config('beeline.profile_rewrite',COALESCE(previous_setting,''),true);
END;
$mention$;

CREATE OR REPLACE FUNCTION beeline_rename_agent_handle(who text, desired text, place uuid)
RETURNS TABLE (changed boolean, denial text) LANGUAGE plpgsql AS $rename$
DECLARE places uuid[]; locked uuid[]; address record; modified boolean := false;
BEGIN
  IF desired IN ('channel','system','review','play-review','scheduler') THEN RETURN QUERY SELECT false, '@'||desired||' is reserved by Beeline.'; RETURN; END IF;
  -- Arrivals take a Workspace lock before locking the agent.
  SELECT array_agg(id) INTO locked FROM (
    SELECT id FROM workspaces WHERE id=place OR id IN (
      SELECT workspace_id FROM workspace_handles WHERE identity_id=who
    ) ORDER BY id FOR UPDATE
  ) workspaces_to_lock;
  PERFORM agent_id FROM agents WHERE agent_id=who FOR UPDATE;
  PERFORM id FROM identities WHERE id=who FOR UPDATE;
  SELECT array_agg(workspace_id) INTO places FROM (
    SELECT workspace_id FROM workspace_handles WHERE identity_id=who
    UNION SELECT place WHERE place IS NOT NULL
  ) active;
  IF places IS NULL THEN RETURN QUERY SELECT false, 'Agent has no current Workspace.'::text; RETURN; END IF;
  IF NOT places <@ COALESCE(locked,'{}') THEN RETURN QUERY SELECT false, 'Agent Workspaces changed. Try again.'::text; RETURN; END IF;
  INSERT INTO identity_handle_counters(name,n)
    VALUES(regexp_replace(desired,'_[0-9]+$',''),
      CASE WHEN desired ~ '_[0-9]+$' THEN substring(desired FROM '([0-9]+)$')::numeric ELSE 1 END)
    ON CONFLICT(name) DO UPDATE SET n=greatest(identity_handle_counters.n,excluded.n);
  IF EXISTS(SELECT 1 FROM workspace_handles competing
      WHERE competing.workspace_id=ANY(places) AND competing.handle=desired AND competing.identity_id<>who
    UNION ALL SELECT 1 FROM identities WHERE kind='human' AND lower(person_handle)=desired)
  THEN RETURN QUERY SELECT false, '@'||desired||' is already taken in this Workspace.'; RETURN; END IF;
  FOR address IN
    SELECT reservation.workspace_id,reservation.handle FROM workspace_handles reservation
    WHERE reservation.identity_id=who AND reservation.handle<>desired ORDER BY reservation.workspace_id
  LOOP
    UPDATE workspace_handles SET handle=desired WHERE workspace_id=address.workspace_id AND identity_id=who;
    PERFORM beeline_rewrite_agent_mentions(address.workspace_id,who,address.handle,desired);
    modified := true;
  END LOOP;
  IF place IS NOT NULL THEN
    INSERT INTO workspace_handles(workspace_id,identity_id,handle) VALUES(place,who,desired)
      ON CONFLICT(workspace_id,identity_id) DO NOTHING;
  END IF;
  RETURN QUERY SELECT modified,NULL::text;
END;
$rename$;

CREATE OR REPLACE FUNCTION beeline_rename_paired_agent(who text, place uuid, desired text, label text)
RETURNS void LANGUAGE plpgsql AS $rename$
DECLARE previous text; current_address text;
BEGIN
  DELETE FROM workspace_handles WHERE workspace_id=place AND identity_id=who RETURNING handle INTO previous;
  current_address := beeline_allocate_workspace_handle(who,place,desired);
  IF previous<>current_address THEN PERFORM beeline_rewrite_agent_mentions(place,who,previous,current_address); END IF;
  UPDATE identities SET name=label,updated_at=now() WHERE id=who;
END;
$rename$;

CREATE OR REPLACE FUNCTION beeline_legacy_agent_mentions(place uuid)
RETURNS void LANGUAGE plpgsql AS $legacy$
DECLARE address record; staged jsonb := '[]'; temporary text;
BEGIN
  -- Claim and rewrite within one transaction per Workspace, including retries.
  INSERT INTO workflow_backfills(name) VALUES('current-agent-profile-mentions-v1:'||place::text)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;
  FOR address IN
    SELECT reservation.identity_id,to_jsonb(person)->>'handle' previous,reservation.handle current
    FROM workspace_handles reservation JOIN identities person ON person.id=reservation.identity_id AND person.kind='agent'
    WHERE reservation.workspace_id=place AND lower(to_jsonb(person)->>'handle')<>lower(reservation.handle)
    ORDER BY reservation.identity_id
  LOOP
    -- A new address can also be another agent's old address. Keep the
    -- intermediate token private until every original tag has been consumed.
    IF EXISTS(SELECT 1 FROM workspace_handles other
      JOIN identities person ON person.id=other.identity_id AND person.kind='agent'
      WHERE other.workspace_id=place AND lower(to_jsonb(person)->>'handle')=lower(address.current)
        AND lower(other.handle)<>lower(address.current)) THEN
      temporary := 'beeline_profile_'||replace(gen_random_uuid()::text,'-','');
      PERFORM beeline_rewrite_agent_mentions(place,address.identity_id,address.previous,temporary);
      staged := staged || jsonb_build_object('identity_id',address.identity_id,'previous',temporary,'current',address.current);
    ELSE
      PERFORM beeline_rewrite_agent_mentions(place,address.identity_id,address.previous,address.current);
    END IF;
  END LOOP;
  FOR address IN SELECT * FROM jsonb_to_recordset(staged)
    AS row(identity_id text,previous text,current text)
  LOOP
    PERFORM beeline_rewrite_agent_mentions(place,address.identity_id,address.previous,address.current);
  END LOOP;
END;
$legacy$;
CREATE OR REPLACE FUNCTION beeline_copy_current_agent_profiles()
RETURNS void LANGUAGE plpgsql AS $backfill$
BEGIN
  UPDATE identities person SET person_handle=to_jsonb(person)->>'handle'
      WHERE person.kind='human' AND person.person_handle IS NULL AND to_jsonb(person)->>'handle' IS NOT NULL;
  UPDATE identity_external_links link SET provider_login=person.person_handle
      FROM identities person WHERE link.identity_id=person.id AND link.provider='${githubProviderKey}'
        AND link.provider_login IS NULL AND person.kind='human' AND person.person_handle IS NOT NULL;
  PERFORM beeline_allocate_workspace_handle(candidate.id,candidate.workspace_id,candidate.seed)
      FROM (
        SELECT DISTINCT person.id,member.workspace_id,
          COALESCE(to_jsonb(person)->>'workspace_handle_base', to_jsonb(person)->>'handle') seed
        FROM memberships member JOIN identities person ON person.id=member.identity_id
        WHERE person.kind='agent' AND member.removed_at IS NULL AND NOT EXISTS(
          SELECT 1 FROM workspace_handles address
          WHERE address.workspace_id=member.workspace_id AND address.identity_id=person.id)
        ORDER BY member.workspace_id,person.id
      ) candidate;
  UPDATE agents SET soul=soul-ARRAY['name','handle','avatar','face','face_id']
      WHERE soul ?| ARRAY['name','handle','avatar','face','face_id'];
  UPDATE agents agent SET soul=jsonb_set(agent.soul,'{instructions}',to_jsonb(regexp_replace(
      agent.soul->>'instructions','You are [^,]+, the free starter agent of this Beeline Workspace[.] Beeline gave you',
      'You are the free starter agent of this Beeline Workspace. Beeline gave you')))
      FROM free_agents starter WHERE agent.agent_id=starter.agent_id AND
        agent.soul->>'instructions' ~ 'You are [^,]+, the free starter agent of this Beeline Workspace[.] Beeline gave you';
  UPDATE corner_person_state state SET identity_profile=NULL
      FROM identities person WHERE person.id=state.identity_id AND person.kind='agent' AND state.identity_profile IS NOT NULL;
  UPDATE messages SET
      text=replace(text,' · '||(card->>'agentName'),' · An agent'),
      system_event=jsonb_set(system_event,'{consequence}',to_jsonb(
        'An agent'||substr(system_event->>'consequence',length(card->>'agentName')+1)))
      WHERE card->>'walletNotice'='true' AND card->>'agentId' IS NOT NULL AND card->>'agentName'<>''
        AND strpos(system_event->>'consequence',card->>'agentName')=1;
  UPDATE messages SET card=beeline_message_profiles(card,room_id,false)
      WHERE card IS NOT NULL AND card IS DISTINCT FROM beeline_message_profiles(card,room_id,false);
  UPDATE rooms_mcp_event_deliveries delivery
      SET body=(delivery.body::jsonb #- '{data,author,handle}' #- '{data,author,name}' #- '{data,author,avatar}'
        #- '{data,replyRule}')::text
      WHERE delivery.message_id IS NOT NULL AND (delivery.body::jsonb->'data') ?| ARRAY['author','replyRule'];
  UPDATE rooms_mcp_event_deliveries delivery SET body=jsonb_set(delivery.body::jsonb,
      '{data,next}',to_jsonb('From:'||substring(delivery.body::jsonb#>>'{data,next}'
        FROM strpos(delivery.body::jsonb#>>'{data,next}',chr(10)))))::text
      WHERE delivery.command_id IS NOT NULL AND delivery.body::jsonb#>>'{data,next}' LIKE 'From: %';
  BEGIN
      IF to_regclass('beeline_identity_handles') IS NOT NULL THEN
        DELETE FROM beeline_identity_handles legacy USING identities person
        WHERE legacy.pubkey=person.id AND person.kind='agent';
      END IF;
    END;
END;
$backfill$;
`;

export function migrateAgentProfiles(database: SqlDatabase) {
  return workflowBackfillOnce(database, 'current-agent-profiles-v1', async db => {
    // Whole-row JSON allows the same migration to replay after the old columns
    // have been physically dropped. Only human usernames are copied forward.
    await db.query('SELECT beeline_copy_current_agent_profiles()');
    await clearAgentMembershipProfiles(db);
    const places = await db.query<{ workspace_id: string }>(`
      SELECT DISTINCT address.workspace_id
      FROM workspace_handles address JOIN identities person ON person.id=address.identity_id AND person.kind='agent'
      WHERE lower(to_jsonb(person)->>'handle')<>lower(address.handle)
      ORDER BY address.workspace_id`);
    for (const { workspace_id } of places.rows)
      await db.query('SELECT beeline_legacy_agent_mentions($1)', [workspace_id]);
  });
}
